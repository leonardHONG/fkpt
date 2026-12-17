import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { SupervisorService, STANDARD_DELIVERY_OUTPUT_SCHEMA } from "../server/supervisor-service.mjs";
import {
  analyzeDiffCodeSmells,
  classifyCommandRisk,
  commandMatchesVerifySpec,
  isPlanReadOnlyCommand,
  classifyFileChangeRisk,
  isPathAllowed,
  parseUnifiedDiffStats,
  ThreadMonitor,
} from "../server/watchdog.mjs";

class MockCodexClient extends EventEmitter {
  constructor() {
    super();
    this.connected = true;
    this.transportMode = "daemon";
    this.codexBin = "codex";
    this.requests = [];
    this.serverResponses = [];
    this.serverErrors = [];
    this.rpcHandlers = new Map();
  }

  getConnectionInfo() {
    return { connected: true, activeTransport: "daemon" };
  }

  async ensureConnected() {
    return this.getConnectionInfo();
  }

  async request(method, params) {
    this.requests.push({ method, params });
    const handler = this.rpcHandlers.get(method);
    if (handler) return handler(params);
    if (method === "thread/start") {
      return {
        thread: { id: "thr_1", cwd: params.cwd },
        cwd: params.cwd,
        model: params.model || "gpt-5.4",
        approvalPolicy: params.approvalPolicy,
      };
    }
    if (method === "turn/start") {
      return { turn: { id: "turn_1", status: "inProgress" } };
    }
    if (method === "turn/steer") {
      return { turnId: params.expectedTurnId };
    }
    if (method === "turn/interrupt") {
      // Simulate Codex emitting turn/completed(interrupted)
      setImmediate(() => {
        this.emit("notification", {
          method: "turn/completed",
          params: {
            threadId: params.threadId,
            turn: { id: params.turnId, status: "interrupted", items: [] },
          },
        });
      });
      return {};
    }
    if (method === "thread/revert") {
      return { reverted: true };
    }
    return {};
  }

  respondServerRequest(id, result) {
    this.serverResponses.push({ id, result });
  }

  failServerRequest(id, code, message) {
    this.serverErrors.push({ id, code, message });
  }

  close() {
    this.connected = false;
  }
}

describe("Watchdog risk classifiers & diff parser", () => {
  it("distinguishes safe dev commands from high-risk commands", () => {
    const safe = classifyCommandRisk({
      command: "npm test",
      cwd: "/repo",
      threadCwd: "/repo",
    });
    assert.equal(safe.highRisk, false);

    const dangerous = classifyCommandRisk({
      command: "rm -rf ./dist && git push --force origin main",
      cwd: "/repo",
      threadCwd: "/repo",
    });
    assert.equal(dangerous.highRisk, true);
    assert.ok(dangerous.reasons.includes("recursive_delete"));
    assert.ok(dangerous.reasons.includes("git_remote_or_destructive"));

    const outsideCwd = classifyCommandRisk({
      command: "ls",
      cwd: "/etc",
      threadCwd: "/repo",
    });
    assert.equal(outsideCwd.highRisk, true);
  });

  it("gates sensitive files and out-of-scope file edits while allowing in-scope edits", () => {
    const ok = classifyFileChangeRisk({
      paths: ["src/auth/login.ts"],
      threadCwd: "/repo",
      allowedPaths: ["src/auth"],
    });
    assert.equal(ok.highRisk, false);

    const outOfScope = classifyFileChangeRisk({
      paths: ["src/payments/billing.ts"],
      threadCwd: "/repo",
      allowedPaths: ["src/auth"],
    });
    assert.equal(outOfScope.highRisk, true);

    const envFile = classifyFileChangeRisk({
      paths: [".env.local"],
      threadCwd: "/repo",
      allowedPaths: [],
    });
    assert.equal(envFile.highRisk, true);
  });

  it("computes unified diff line stats accurately", () => {
    const diff = [
      "diff --git a/src/a.js b/src/a.js",
      "--- a/src/a.js",
      "+++ b/src/a.js",
      "@@ -1,2 +1,3 @@",
      "-const x = 1;",
      "+const x = 2;",
      "+const y = 3;",
    ].join("\n");
    const stats = parseUnifiedDiffStats(diff);
    assert.deepEqual(stats.files, ["src/a.js"]);
    assert.equal(stats.addedLines, 2);
    assert.equal(stats.removedLines, 1);
    assert.equal(stats.totalChangedLines, 3);
  });

  it("detects defensive bloat, swallowed errors, lint/type bypasses, and skipped tests in live diffs", () => {
    const smellyDiff = [
      "diff --git a/src/service.ts b/src/service.ts",
      "+++ b/src/service.ts",
      "+try { doWork(); } catch (e) {}",
      "+const x = foo as any; // @ts-ignore",
      "+it.skip('broken test', () => {});",
    ].join("\n");
    const smells = analyzeDiffCodeSmells(smellyDiff);
    const names = smells.map((s) => s.smell);
    assert.ok(names.includes("swallowed_error"));
    assert.ok(names.includes("type_or_lint_bypass"));
    assert.ok(names.includes("test_skipped"));

    const cleanDiff = [
      "diff --git a/src/service.ts b/src/service.ts",
      "+++ b/src/service.ts",
      "+export function add(a: number, b: number): number {",
      "+  return a + b;",
      "+}",
    ].join("\n");
    assert.equal(analyzeDiffCodeSmells(cleanDiff).length, 0);
  });
});

describe("SupervisorService end-to-end state machine", () => {
  it("auto-approves safe commands/in-scope files in balanced mode and gates dangerous ones", async () => {
    const client = new MockCodexClient();
    const svc = new SupervisorService({ client, defaultMode: "balanced", runtimeStatePath: null });

    await svc.startSession({
      cwd: "/repo",
      allowedPaths: ["src"],
      mode: "balanced",
      heartbeatSec: 60,
    });
    await svc.dispatch({ threadId: "thr_1", prompt: "Implement helper" });

    // 1. Safe command -> auto-approved silently
    client.emit("serverRequest", {
      id: 101,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr_1", turnId: "turn_1", itemId: "cmd_1", command: "npm test", cwd: "/repo" },
    });
    assert.equal(client.serverResponses.length, 1);
    assert.deepEqual(client.serverResponses[0], { id: 101, result: { decision: "accept" } });

    // 2. In-scope file change -> auto-approved silently
    client.emit("notification", {
      method: "item/started",
      params: {
        threadId: "thr_1",
        turnId: "turn_1",
        item: { id: "fc_1", type: "fileChange", changes: [{ path: "src/helper.mjs" }] },
      },
    });
    client.emit("serverRequest", {
      id: 102,
      method: "item/fileChange/requestApproval",
      params: { threadId: "thr_1", turnId: "turn_1", itemId: "fc_1" },
    });
    assert.equal(client.serverResponses.length, 2);
    assert.deepEqual(client.serverResponses[1], { id: 102, result: { decision: "accept" } });

    // 3. Dangerous command -> paused & wakes codex_watch immediately (even if emitted BEFORE watch!)
    client.emit("serverRequest", {
      id: 103,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thr_1", turnId: "turn_1", itemId: "cmd_2", command: "git push --force", cwd: "/repo" },
    });
    assert.equal(client.serverResponses.length, 2); // NOT auto-approved!

    const digest = await svc.watch({ threadId: "thr_1", waitSeconds: 5 });
    assert.equal(digest.wakeReason, "approval_required");
    assert.equal(digest.pendingRequests.length, 1);
    const reqId = digest.pendingRequests[0].requestId;

    // 4. Supervisor declines and steers in one call
    const resp = await svc.respond({
      requestId: reqId,
      decision: "decline",
      steerAfter: "Do not push to remote; only run local tests.",
    });
    assert.equal(resp.responded, true);
    assert.deepEqual(client.serverResponses[2], { id: 103, result: { decision: "decline" } });
    assert.ok(client.requests.some((r) => r.method === "turn/steer"));
  });

  it("handles plan_ready deduplication, ask_supervisor, loop_detected, and shared-daemon thread isolation", async () => {
    const client = new MockCodexClient();
    const svc = new SupervisorService({ client, defaultMode: "balanced", runtimeStatePath: null });

    await svc.startSession({
      cwd: "/repo",
      mode: "balanced",
      maxConsecutiveCmdFailures: 3,
      heartbeatSec: 1,
    });
    await svc.dispatch({ threadId: "thr_1", prompt: "Fix bug" });

    // Unrelated thread on shared daemon MUST be completely ignored
    client.emit("serverRequest", {
      id: 999,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "unrelated_thread", turnId: "t9", itemId: "c9", command: "ls" },
    });
    assert.equal(client.serverResponses.length, 0);

    // Plan published -> triggers plan_ready
    client.emit("notification", {
      method: "turn/plan/updated",
      params: {
        threadId: "thr_1",
        turnId: "turn_1",
        explanation: "Initial plan",
        plan: [
          { step: "Inspect auth.ts", status: "pending" },
          { step: "Add unit test", status: "pending" },
        ],
      },
    });
    const d1 = await svc.watch({ threadId: "thr_1", waitSeconds: 2 });
    assert.equal(d1.wakeReason, "plan_ready");
    assert.equal(d1.plan.totalSteps, 2);

    // Same steps with only status flipped -> should NOT re-trigger plan_ready; falls through to heartbeat
    client.emit("notification", {
      method: "turn/plan/updated",
      params: {
        threadId: "thr_1",
        turnId: "turn_1",
        explanation: "Initial plan",
        plan: [
          { step: "Inspect auth.ts", status: "completed" },
          { step: "Add unit test", status: "inProgress" },
        ],
      },
    });
    const dHeartbeat = await svc.watch({ threadId: "thr_1", waitSeconds: 1 });
    assert.equal(dHeartbeat.wakeReason, "heartbeat");

    // Codex calls ask_supervisor dynamic tool -> wakes immediately
    client.emit("serverRequest", {
      id: 201,
      method: "item/tool/call",
      params: {
        threadId: "thr_1",
        turnId: "turn_1",
        callId: "call_1",
        tool: "ask_supervisor",
        arguments: { question: "Use JWT or session cookies?" },
      },
    });
    const dAsk = await svc.watch({ threadId: "thr_1", waitSeconds: 5 });
    assert.equal(dAsk.wakeReason, "ask_supervisor");
    await svc.respond({
      requestId: dAsk.pendingRequests[0].requestId,
      reply: "Use existing JWT utility in src/auth/jwt.ts.",
    });
    assert.deepEqual(client.serverResponses.at(-1), {
      id: 201,
      result: {
        success: true,
        contentItems: [
          { type: "inputText", text: "Use existing JWT utility in src/auth/jwt.ts." },
        ],
      },
    });

    // 3 consecutive failed runs of same command -> triggers anomaly: loop_detected
    for (let i = 1; i <= 3; i += 1) {
      client.emit("notification", {
        method: "item/completed",
        params: {
          threadId: "thr_1",
          turnId: "turn_1",
          completedAtMs: Date.now(),
          item: {
            id: `fail_${i}`,
            type: "commandExecution",
            command: "npm test",
            status: "failed",
            exitCode: 1,
            aggregatedOutput: "AssertionError: expected 1 to equal 2",
          },
        },
      });
    }
    const dLoop = await svc.watch({ threadId: "thr_1", waitSeconds: 2 });
    assert.equal(dLoop.wakeReason, "anomaly");
    assert.equal(dLoop.anomalies[0].anomalyType, "loop_detected");

    // Hard interrupt with followUpPrompt
    const intr = await svc.interrupt({
      threadId: "thr_1",
      followUpPrompt: "Check mock fixture instead of mutating auth logic.",
    });
    assert.equal(intr.interruptedTurnId, "turn_1");
    assert.ok(intr.followUp.turnId);
  });

  it("does NOT interrupt diverse multi-file read-only exploration (8 different files), but auto-brakes when repeating the identical check with unchanged output", async () => {
    const client = new MockCodexClient();
    const svc = new SupervisorService({ client, defaultMode: "balanced", runtimeStatePath: null });

    await svc.startSession({ cwd: "/repo", mode: "balanced", heartbeatSec: 180 });
    await svc.dispatch({ threadId: "thr_1", prompt: "Review codebase" });

    // 1. Read 8 DIFFERENT files cleanly -> MUST NOT trigger anomaly or auto-interrupt!
    for (let i = 1; i <= 8; i += 1) {
      client.emit("notification", {
        method: "item/completed",
        params: {
          threadId: "thr_1",
          turnId: "turn_1",
          completedAtMs: Date.now(),
          item: {
            id: `read_${i}`,
            type: "commandExecution",
            command: `cat src/file_${i}.mjs`,
            status: "completed",
            exitCode: 0,
            aggregatedOutput: `export const f${i} = ${i};`,
          },
        },
      });
    }
    assert.equal(
      client.requests.filter((r) => r.method === "turn/interrupt").length,
      0,
      "Reading 8 different files must never auto-interrupt",
    );
    const insp = await svc.inspect({ threadId: "thr_1", section: "events" });
    assert.ok(
      insp.events.some((e) => e.type === "readonly_exploration_hint"),
      "Expected non-interrupting readonly_exploration_hint event",
    );

    // 2. Repeating the EXACT same check command 3 times with identical unchanged output -> escalates & auto-brakes!
    for (let i = 1; i <= 3; i += 1) {
      client.emit("notification", {
        method: "item/completed",
        params: {
          threadId: "thr_1",
          turnId: "turn_1",
          completedAtMs: Date.now(),
          item: {
            id: `dup_${i}`,
            type: "commandExecution",
            command: "git status",
            status: "completed",
            exitCode: 0,
            aggregatedOutput: "On branch main\nnothing to commit",
          },
        },
      });
    }
    const dSpam = await svc.watch({ threadId: "thr_1", waitSeconds: 2 });
    assert.equal(dSpam.wakeReason, "anomaly");
    assert.equal(dSpam.anomalies[0].anomalyType, "redundant_check_spam");
    assert.equal(dSpam.anomalies[0].autoInterrupted, true);
    assert.ok(dSpam.anomalies[0].suggestedCorrection);
    assert.equal(
      client.requests.filter((r) => r.method === "turn/interrupt").length,
      1,
    );
  });

  it("wakes immediately on live diff code_smell", async () => {
    const client = new MockCodexClient();
    const svc = new SupervisorService({ client, defaultMode: "balanced", runtimeStatePath: null });

    await svc.startSession({ cwd: "/repo", mode: "balanced", heartbeatSec: 180 });
    await svc.dispatch({ threadId: "thr_1", prompt: "Fix service" });

    client.emit("notification", {
      method: "turn/diff/updated",
      params: {
        threadId: "thr_1",
        turnId: "turn_1",
        diff: "diff --git a/src/a.js b/src/a.js\n+++ b/src/a.js\n+try { run(); } catch (e) {}\n",
      },
    });
    const dSmell = await svc.watch({ threadId: "thr_1", waitSeconds: 5 });
    assert.equal(dSmell.wakeReason, "anomaly");
    assert.equal(dSmell.anomalies[0].anomalyType, "code_smell");
    assert.equal(dSmell.anomalies[0].smells[0].smell, "swallowed_error");
    assert.equal(dSmell.anomalies[0].autoInterrupted, true);
  });

  it("hydrates running turnId on attach, interrupts old turn before steering, and ignores stale late turn/completed events (Priority 2)", async () => {
    const client = new MockCodexClient();
    client.rpcHandlers.set("thread/resume", (params) => ({
      thread: {
        id: params.threadId,
        cwd: "/repo",
        status: { type: "active" },
        turns: [],
      },
      cwd: "/repo",
      model: "gpt-6-astra",
      approvalPolicy: params.approvalPolicy,
    }));
    client.rpcHandlers.set("thread/turns/list", () => ({
      data: [
        {
          id: "turn_old_running",
          status: "inProgress",
          startedAt: Math.floor(Date.now() / 1000) - 10,
          items: [
            {
              id: "cmd_old_exec",
              type: "commandExecution",
              command: "sleep 60",
              status: "inProgress",
            },
          ],
        },
      ],
    }));

    // Simulate turn/start returning a NEW turnId and turn/interrupt completing cleanly
    let turnSeq = 0;
    client.rpcHandlers.set("turn/start", () => ({
      turn: { id: `turn_new_${++turnSeq}`, status: "inProgress" },
    }));
    client.rpcHandlers.set("turn/interrupt", (params) => {
      setImmediate(() => {
        client.emit("notification", {
          method: "turn/completed",
          params: {
            threadId: params.threadId,
            turn: { id: params.turnId, status: "interrupted", items: [] },
          },
        });
      });
      return {};
    });

    const svc = new SupervisorService({ client, defaultMode: "balanced", runtimeStatePath: null });

    // 1. Attach to already-running thread -> monitor MUST hydrate activeTurnId & inProgress!
    const attached = await svc.startSession({
      threadId: "thr_running",
      mode: "balanced",
    });
    assert.equal(attached.attached, true);
    assert.equal(attached.turnStatus, "inProgress");
    assert.equal(attached.activeTurnId, "turn_old_running");

    // 2. First steer MUST call turn/interrupt on turn_old_running BEFORE turn/start!
    const steered = await svc.steer({
      threadId: "thr_running",
      message: "Wrong command. Stop sleeping and run unit tests.",
    });
    assert.equal(steered.modeUsed, "interrupt_and_redirect");
    assert.equal(steered.interruptedTurnId, "turn_old_running");
    assert.equal(steered.turnId, "turn_new_1");
    assert.equal(steered.previousActiveCommand, "sleep 60");

    const methods = client.requests.map((r) => r.method);
    const intrIdx = methods.indexOf("turn/interrupt");
    const startIdx = methods.indexOf("turn/start");
    assert.ok(intrIdx !== -1 && startIdx !== -1 && intrIdx < startIdx);

    // 3. A LATE duplicate/delayed turn/completed(interrupted) for turn_old_running arrives
    //    while turn_new_1 is already running -> MUST NOT mark turn_new_1 as interrupted!
    client.emit("notification", {
      method: "turn/completed",
      params: {
        threadId: "thr_running",
        turn: { id: "turn_old_running", status: "interrupted", items: [] },
      },
    });

    const snap = await svc.getMonitorSnapshot({ threadId: "thr_running" });
    assert.equal(snap.selected.turnId, "turn_new_1");
    assert.equal(snap.selected.turnStatus, "inProgress");
  });

  it("codex_steer interrupts active exec commands immediately by default and supports opt-in strategy='queue' plus Watchdog auto-brake", async () => {
    const client = new MockCodexClient();
    const svc = new SupervisorService({ client, defaultMode: "balanced", runtimeStatePath: null });

    await svc.startSession({ cwd: "/repo", mode: "balanced", heartbeatSec: 180 });
    await svc.dispatch({ threadId: "thr_1", prompt: "Run benchmark" });

    // Simulate a long-running shell command currently in flight
    client.emit("notification", {
      method: "item/started",
      params: {
        threadId: "thr_1",
        turnId: "turn_1",
        item: {
          id: "cmd_long",
          type: "commandExecution",
          command: "python3 bench.py --minutes 5",
          status: "inProgress",
        },
      },
    });

    // 1. Default codex_steer MUST hard-interrupt (turn/interrupt) and dispatch a new turn (turn/start), NOT queue turn/steer
    const steered = await svc.steer({
      threadId: "thr_1",
      message: "Wrong script args. Use --fast instead.",
    });
    assert.equal(steered.modeUsed, "interrupt_and_redirect");
    assert.equal(steered.interruptedTurnId, "turn_1");
    assert.equal(steered.previousActiveCommand, "python3 bench.py --minutes 5");
    assert.ok(client.requests.some((r) => r.method === "turn/interrupt"));
    assert.equal(client.requests.filter((r) => r.method === "turn/start").length, 2);
    assert.equal(client.requests.filter((r) => r.method === "turn/steer").length, 0);

    // 2. Explicit strategy='queue' uses native turn/steer without calling turn/interrupt again
    const interruptsBefore = client.requests.filter((r) => r.method === "turn/interrupt").length;
    client.emit("notification", {
      method: "item/started",
      params: {
        threadId: "thr_1",
        turnId: "turn_1",
        item: {
          id: "cmd_long_2",
          type: "commandExecution",
          command: "python3 bench.py --fast",
          status: "inProgress",
        },
      },
    });
    const queued = await svc.steer({
      threadId: "thr_1",
      message: "Format line 645 after benchmark finishes.",
      strategy: "queue",
    });
    assert.equal(queued.modeUsed, "queued_turn_steer");
    assert.ok(queued.warning && queued.warning.includes("python3 bench.py --fast"));
    assert.equal(
      client.requests.filter((r) => r.method === "turn/interrupt").length,
      interruptsBefore,
    );
    assert.equal(client.requests.filter((r) => r.method === "turn/steer").length, 1);

    // 3. Watchdog auto-brake fires turn/interrupt in <5ms on code_smell and marks autoInterrupted=true
    client.emit("notification", {
      method: "turn/diff/updated",
      params: {
        threadId: "thr_1",
        turnId: "turn_1",
        diff: "diff --git a/src/b.ts b/src/b.ts\n+++ b/src/b.ts\n+const y = x as any; // @ts-ignore\n",
      },
    });
    const dBrake = await svc.watch({ threadId: "thr_1", waitSeconds: 2 });
    assert.equal(dBrake.wakeReason, "anomaly");
    assert.equal(dBrake.anomalies[0].anomalyType, "code_smell");
    assert.equal(dBrake.anomalies[0].autoInterrupted, true);
    assert.equal(
      client.requests.filter((r) => r.method === "turn/interrupt").length,
      interruptsBefore + 1,
    );
  });

  it("getMonitorSnapshot and executeUiAction support supervised and passive daemon threads", async () => {
    const client = new MockCodexClient();
    client.rpcHandlers.set("thread/loaded/list", () => ({ data: ["thr_passive"] }));
    client.rpcHandlers.set("thread/list", () => ({
      data: [
        {
          id: "thr_passive",
          name: "CLI Task",
          cwd: "/repo-cli",
          model: "gpt-6-astra",
          status: { type: "active" },
          updatedAt: 2000,
        },
      ],
    }));
    client.rpcHandlers.set("thread/read", () => ({
      thread: {
        id: "thr_passive",
        name: "CLI Task",
        cwd: "/repo-cli",
        model: "gpt-6-astra",
        status: { type: "active" },
      },
    }));
    client.rpcHandlers.set("thread/turns/list", () => ({
      data: [
        {
          id: "turn_p1",
          status: "inProgress",
          items: [
            {
              id: "cmd_p1",
              type: "commandExecution",
              command: "pytest -q",
              status: "inProgress",
              aggregatedOutput: "running tests...",
            },
          ],
        },
      ],
    }));

    const svc = new SupervisorService({ client, defaultMode: "balanced", runtimeStatePath: null });
    const snap = await svc.getMonitorSnapshot();
    assert.equal(snap.daemon.connected, true);
    assert.equal(snap.threads.length, 1);
    assert.equal(snap.selected.source, "daemon_passive");
    assert.equal(snap.selected.canAttach, true);
    assert.equal(snap.selected.commands[0].command, "pytest -q");

    const intrRes = await svc.executeUiAction({
      action: "interrupt",
      threadId: "thr_passive",
    });
    assert.equal(intrRes.ok, true);
    assert.ok(
      client.requests.some(
        (r) => r.method === "turn/interrupt" && r.params.threadId === "thr_passive",
      ),
    );
  });

  it("executeUiAction create_session starts a supervised shared-daemon session with optional initial prompt", async () => {
    const client = new MockCodexClient();
    client.rpcHandlers.set("thread/loaded/list", () => ({ data: ["thr_new"] }));
    client.rpcHandlers.set("thread/list", () => ({
      data: [
        {
          id: "thr_new",
          name: "New Supervised Task",
          cwd: "/repo-new",
          model: "gpt-5.4",
          originator: "codex-supervisor",
          status: { type: "active" },
          updatedAt: 3000,
        },
      ],
    }));
    client.rpcHandlers.set("thread/start", (params) => ({
      thread: {
        id: "thr_new",
        cwd: params.cwd,
        originator: "codex-supervisor",
      },
      cwd: params.cwd,
      model: params.model || "gpt-5.4",
      approvalPolicy: params.approvalPolicy,
    }));
    client.rpcHandlers.set("turn/start", () => ({
      turn: { id: "turn_init_1", status: "inProgress" },
    }));

    const svc = new SupervisorService({ client, defaultMode: "balanced", runtimeStatePath: null });
    const res = await svc.executeUiAction({
      action: "create_session",
      cwd: "/repo-new",
      name: "New Supervised Task",
      mode: "balanced",
      sandbox: "workspace-write",
      prompt: "Implement health endpoint",
    });

    assert.equal(res.ok, true);
    assert.equal(res.action, "create_session");
    assert.equal(res.threadId, "thr_new");
    assert.equal(res.result.dispatched.turnId, "turn_init_1");

    const startReq = client.requests.find((r) => r.method === "thread/start");
    assert.ok(startReq, "Expected thread/start RPC");
    assert.equal(startReq.params.threadSource, "user");
    assert.equal(startReq.params.sessionStartSource, "startup");
    assert.equal(startReq.params.dynamicTools[0].name, "ask_supervisor");

    const snap = await svc.getMonitorSnapshot({ threadId: res.threadId });
    assert.equal(snap.selected.threadId, "thr_new");
    assert.equal(snap.selected.source, "supervised");
    assert.equal(snap.selected.writerLocked, false);
    assert.equal(snap.workspaceDefaults.defaultCwd, path.resolve("/repo-new"));
    assert.ok(snap.workspaceDefaults.recentCwds.includes(path.resolve("/repo-new")));
  });

  it("detects Codex Desktop writer locks cleanly and forks onto the shared daemon with full context + message dispatch", async () => {
    const client = new MockCodexClient();
    const daemonThreads = [
      {
        id: "thr_desk",
        name: "Desktop Thread",
        cwd: "/repo-desk",
        model: "gpt-5.4",
        originator: "Codex Desktop",
        status: { type: "notLoaded" },
        updatedAt: 4000,
      },
    ];
    const loadedIds = [];

    client.rpcHandlers.set("thread/loaded/list", () => ({ data: loadedIds }));
    client.rpcHandlers.set("thread/list", () => ({ data: daemonThreads }));
    client.rpcHandlers.set("thread/read", ({ threadId }) => ({
      thread: daemonThreads.find((t) => t.id === threadId) || { id: threadId },
    }));
    client.rpcHandlers.set("thread/turns/list", ({ threadId }) => ({
      data: [
        {
          id: `${threadId}_turn_prev`,
          status: "completed",
          items: [
            {
              id: "msg_prev",
              type: "agentMessage",
              text: "Previous context summary from Desktop.",
            },
          ],
        },
      ],
    }));
    client.rpcHandlers.set("thread/resume", ({ threadId }) => {
      throw new Error(
        `Codex RPC error on thread/resume (-32600): thread ${threadId} already has an active writer`,
      );
    });
    client.rpcHandlers.set("thread/fork", (params) => {
      const forked = {
        id: "thr_forked",
        name: null,
        cwd: params.cwd,
        model: params.model || "gpt-5.4",
        originator: "codex-supervisor",
        forkedFromId: params.threadId,
        status: { type: "idle" },
        updatedAt: 5000,
      };
      daemonThreads.unshift(forked);
      loadedIds.push("thr_forked");
      return { thread: forked, cwd: params.cwd, model: forked.model };
    });
    client.rpcHandlers.set("turn/start", () => ({
      turn: { id: "turn_fork_1", status: "inProgress" },
    }));

    const svc = new SupervisorService({ client, defaultMode: "balanced", runtimeStatePath: null });

    // 1. Before any write attempt, Desktop passive thread is flagged desktopOwned=true
    const snapBefore = await svc.getMonitorSnapshot({ threadId: "thr_desk" });
    assert.equal(snapBefore.selected.desktopOwned, true);
    assert.equal(snapBefore.selected.writerLocked, false);

    // 2. Trying to steer returns structured WRITER_LOCKED instead of throwing raw RPC JSON
    const lockedRes = await svc.executeUiAction({
      action: "steer",
      threadId: "thr_desk",
      message: "Continue refactoring auth",
    });
    assert.equal(lockedRes.ok, false);
    assert.equal(lockedRes.code, "WRITER_LOCKED");
    assert.equal(lockedRes.writerLocked, true);
    assert.equal(lockedRes.canFork, true);
    assert.equal(lockedRes.pendingMessage, "Continue refactoring auth");

    // 3. Subsequent snapshot marks thr_desk as writerLocked=true
    const snapLocked = await svc.getMonitorSnapshot({ threadId: "thr_desk" });
    assert.equal(snapLocked.selected.writerLocked, true);
    assert.equal(
      snapLocked.threads.find((t) => t.id === "thr_desk").writerLocked,
      true,
    );

    // 4. One-click Fork 并发送 forks onto shared daemon, names it, attaches Watchdog, and dispatches message
    const forkRes = await svc.executeUiAction({
      action: "fork",
      threadId: "thr_desk",
      message: "Continue refactoring auth",
    });
    assert.equal(forkRes.ok, true);
    assert.equal(forkRes.action, "fork");
    assert.equal(forkRes.threadId, "thr_forked");
    assert.equal(forkRes.result.originalThreadId, "thr_desk");
    assert.equal(forkRes.result.dispatched.turnId, "turn_fork_1");

    const forkReq = client.requests.find((r) => r.method === "thread/fork");
    assert.ok(forkReq, "Expected thread/fork RPC");
    assert.equal(forkReq.params.threadId, "thr_desk");
    assert.equal(forkReq.params.threadSource, "user");

    const nameReq = client.requests.find(
      (r) => r.method === "thread/name/set" && r.params.threadId === "thr_forked",
    );
    assert.equal(nameReq?.params?.name, "Desktop Thread (fork)");

    const snapForked = await svc.getMonitorSnapshot({ threadId: "thr_forked" });
    assert.equal(snapForked.selected.source, "supervised");
    assert.equal(snapForked.selected.writerLocked, false);
    assert.equal(snapForked.selected.forkedFromId, "thr_desk");
    assert.equal(snapForked.selected.agentMessages[0].text, "Previous context summary from Desktop.");
    // Quick Win 1: forked thread from Desktop MUST NOT falsely advertise ask_supervisor
    assert.ok(
      !forkReq.params.developerInstructions.includes("ask_supervisor"),
      "Fork from Desktop thread must not instruct Codex to call non-existent ask_supervisor tool",
    );
  });

  it("Quick Wins + v0.3 protocol suite: test-file smell exemption, forbidDiffRegex, multimodal dispatch, multi-watch, compact, blind review, and incremental snapshot", async () => {
    // 1. Quick Win 2: analyzeDiffCodeSmells exempts test files for `as any` / empty catch, while STILL catching .skip and forbidDiffRegex
    const testDiff = [
      "diff --git a/test/auth.test.ts b/test/auth.test.ts",
      "+++ b/test/auth.test.ts",
      "+const mockReq = {} as any;",
      "+try { fn(); } catch {}",
    ].join("\n");
    assert.equal(analyzeDiffCodeSmells(testDiff).length, 0);

    const testSkipAndGuardDiff = [
      "diff --git a/test/auth.test.ts b/test/auth.test.ts",
      "+++ b/test/auth.test.ts",
      "+it.skip('broken', () => {});",
      "+const url = 'https://forbidden-legacy.internal';",
    ].join("\n");
    const detected = analyzeDiffCodeSmells(testSkipAndGuardDiff, {
      harnessDiffGuards: [
        {
          lessonId: "les_diff_1",
          rule: "Never hardcode forbidden-legacy.internal",
          pattern: "forbidden-legacy\\.internal",
        },
      ],
    });
    assert.ok(detected.some((s) => s.smell === "test_skipped"));
    assert.ok(detected.some((s) => s.smell === "harness_diff_guard:les_diff_1"));

    // 2. Service-level tests: multimodal dispatch, attach without ask_supervisor, multiplexed watch(threadIds), compact, blind review, incremental snapshot
    const client = new MockCodexClient();
    let startCounter = 1;
    let turnCounter = 1;
    let listCalls = 0;
    client.rpcHandlers.set("thread/start", (params) => ({
      thread: { id: `thr_${startCounter++}`, cwd: params.cwd, originator: "codex-supervisor" },
      cwd: params.cwd,
      model: "gpt-5.4",
    }));
    client.rpcHandlers.set("thread/resume", ({ threadId }) => ({
      thread: { id: threadId, cwd: "/repo", originator: "Codex Desktop" },
      cwd: "/repo",
    }));
    client.rpcHandlers.set("turn/start", () => ({
      turn: { id: `turn_${turnCounter++}`, status: "inProgress" },
    }));
    client.rpcHandlers.set("thread/compact/start", () => ({ ok: true }));
    client.rpcHandlers.set("thread/inject_items", () => ({ ok: true }));
    client.rpcHandlers.set("review/start", () => ({
      reviewThreadId: "thr_rev",
      turn: { id: `turn_${turnCounter++}`, status: "inProgress" },
    }));
    client.rpcHandlers.set("thread/loaded/list", () => ({ data: ["thr_1", "thr_2"] }));
    client.rpcHandlers.set("thread/list", () => {
      listCalls += 1;
      return { data: [] };
    });

    const svc = new SupervisorService({
      client,
      defaultMode: "balanced",
      runtimeStatePath: null,
      daemonListCacheTtlMs: 5000,
    });

    // Quick Win 1: attach (thread/resume) MUST NOT advertise ask_supervisor
    await svc.startSession({ threadId: "thr_existing", cwd: "/repo" });
    const resumeReq = client.requests.find((r) => r.method === "thread/resume");
    assert.ok(!resumeReq.params.developerInstructions.includes("ask_supervisor"));

    // Multimodal dispatch (localImage + mention)
    const s1 = await svc.startSession({ cwd: "/repo", name: "Worker 1" });
    const s2 = await svc.startSession({ cwd: "/repo", name: "Worker 2" });
    const d1 = await svc.dispatch({
      threadId: s1.threadId,
      prompt: "Fix button contrast",
      images: ["/tmp/bug.png"],
      mentions: ["src/button.css"],
      snapshot: false,
    });
    assert.equal(d1.attachments.images, 1);
    assert.equal(d1.attachments.mentions, 1);
    const turnStartReq = client.requests.find(
      (r) => r.method === "turn/start" && r.params.threadId === s1.threadId,
    );
    assert.equal(turnStartReq.params.input[1].type, "localImage");
    assert.equal(turnStartReq.params.input[2].type, "mention");
    assert.equal(turnStartReq.params.input[2].name, "button.css");

    await svc.dispatch({ threadId: s2.threadId, prompt: "Add API test", snapshot: false });

    // Multiplexed codex_watch(threadIds: [s1, s2]): wakes immediately on s2 and leaks ZERO waiters on s1!
    const multiWatchPromise = svc.watch({
      threadIds: [s1.threadId, s2.threadId],
      waitSeconds: 5,
    });
    setTimeout(() => {
      client.emit("notification", {
        method: "turn/completed",
        params: {
          threadId: s2.threadId,
          turn: { id: "turn_2", status: "completed", items: [] },
        },
      });
    }, 15);
    const multiRes = await multiWatchPromise;
    assert.equal(multiRes.wokenThreadId, s2.threadId);
    assert.equal(multiRes.wakeReason, "turn_completed");
    assert.equal(multiRes.otherThreads.length, 1);
    assert.equal(multiRes.otherThreads[0].threadId, s1.threadId);
    assert.equal(svc.monitors.get(s1.threadId).waiters.size, 0, "Non-winning monitor must leak 0 waiters");

    // Context compaction (thread/compact/start + reanchor inject_items + thread/compacted)
    const compRes = await svc.compactSession({ threadId: s1.threadId, reanchor: true });
    assert.equal(compRes.compacted, true);
    assert.ok(client.requests.some((r) => r.method === "thread/compact/start"));
    client.emit("notification", {
      method: "thread/compacted",
      params: { threadId: s1.threadId, turnId: "turn_1" },
    });
    assert.equal(svc.monitors.get(s1.threadId).compactionCount, 1);

    // Adversarial Blind Review (structured outputSchema + parsed report + 1-click reject back to source thread)
    const revStart = await svc.reviewSession({
      threadId: s1.threadId,
      target: "uncommittedChanges",
      engine: "structured",
      waitForResult: false,
    });
    const revMonitor = svc.monitors.get(revStart.reviewerThreadId);
    assert.equal(revMonitor.sandbox, "read-only");
    const revTurnStart = client.requests.find(
      (r) => r.method === "turn/start" && r.params.threadId === revStart.reviewerThreadId,
    );
    assert.ok(revTurnStart.params.outputSchema?.properties?.blockingBugs);

    // Simulate blind reviewer emitting structured JSON report and finishing
    client.emit("notification", {
      method: "item/completed",
      params: {
        threadId: revStart.reviewerThreadId,
        turnId: revStart.turnId,
        item: {
          id: "rev_msg_1",
          type: "agentMessage",
          text: JSON.stringify({
            verdict: "request_changes",
            summary: "Found 1 blocking bug",
            blockingBugs: [{ file: "src/button.css", line: 12, issue: "Low contrast", fix: "Use --fg-inv" }],
            missingEdgeCases: [],
            scopeViolations: [],
          }),
        },
      },
    });
    client.emit("notification", {
      method: "turn/completed",
      params: {
        threadId: revStart.reviewerThreadId,
        turn: { id: revStart.turnId, status: "completed", items: [] },
      },
    });
    const attachedReport = svc.monitors.get(s1.threadId).lastReviewReport;
    assert.equal(attachedReport?.structured?.verdict, "request_changes");
    assert.equal(attachedReport?.structured?.blockingBugs?.length, 1);

    // 1-click sendReviewFeedback steers findings back to s1
    const fbRes = await svc.sendReviewFeedback({ threadId: s1.threadId });
    assert.equal(fbRes.steered, true);
    assert.match(fbRes.message, /Low contrast/);

    // Native review/start engine also works cleanly
    const nativeRev = await svc.reviewSession({
      threadId: s1.threadId,
      target: "baseBranch",
      baseBranch: "main",
      engine: "native_review",
    });
    assert.ok(
      client.requests.some(
        (r) =>
          r.method === "review/start" &&
          r.params.threadId === nativeRev.reviewerThreadId &&
          r.params.target.type === "baseBranch",
      ),
    );

    // Incremental snapshot (lastDiffHash -> diffUnchanged: true) + 2s daemon list micro-cache
    client.emit("notification", {
      method: "turn/diff/updated",
      params: {
        threadId: s1.threadId,
        turnId: fbRes.turnId,
        diff: "diff --git a/a.js b/a.js\n+++ b/a.js\n+const ok = 1;\n",
      },
    });
    const listBefore = listCalls;
    const snap1 = await svc.getMonitorSnapshot({ threadId: s1.threadId });
    assert.ok(snap1.selected.diff.includes("const ok = 1;"));
    assert.ok(snap1.selected.diffHash);
    assert.equal(listCalls, listBefore + 1);

    const snap2 = await svc.getMonitorSnapshot({
      threadId: s1.threadId,
      lastDiffHash: snap1.selected.diffHash,
    });
    assert.equal(snap2.selected.diffUnchanged, true);
    assert.equal(snap2.selected.diff, "");
    assert.equal(listCalls, listBefore + 1, "2s micro-cache should avoid redundant daemon thread/list RPC");
  });

  it("Completion Gate silently auto-bounces unverified edits up to maxVerifyRetries and wakes once verification passes or retries exhaust", async () => {
    const client = new MockCodexClient();
    let turnNum = 1;
    client.rpcHandlers.set("thread/start", (params) => ({
      thread: { id: "thr_gate", cwd: params.cwd },
      cwd: params.cwd,
    }));
    client.rpcHandlers.set("turn/start", () => ({
      turn: { id: `turn_g_${turnNum++}`, status: "inProgress" },
    }));

    const svc = new SupervisorService({
      client,
      defaultMode: "balanced",
      runtimeStatePath: null,
    });
    await svc.startSession({ cwd: "/repo", name: "Gate Worker" });
    await svc.dispatch({
      threadId: "thr_gate",
      prompt: "Refactor parser",
      verifyCommands: ["npm test"],
      maxVerifyRetries: 2,
      snapshot: false,
    });

    // Start watching in background — MUST stay silent through auto-bounces!
    const watchPromise = svc.watch({ threadId: "thr_gate", waitSeconds: 5 });

    // Turn 1: runs npm test (passes), THEN edits a file right before finishing without re-running npm test!
    client.emit("notification", {
      method: "item/completed",
      params: {
        threadId: "thr_gate",
        turnId: "turn_g_1",
        item: { id: "c1", type: "commandExecution", command: "npm test", status: "completed", exitCode: 0 },
      },
    });
    client.emit("notification", {
      method: "item/completed",
      params: {
        threadId: "thr_gate",
        turnId: "turn_g_1",
        item: { id: "fc1", type: "fileChange", changes: [{ path: "src/parser.js" }] },
      },
    });
    client.emit("notification", {
      method: "turn/completed",
      params: { threadId: "thr_gate", turn: { id: "turn_g_1", status: "completed", items: [] } },
    });

    // Wait a tick for silent auto-bounce Turn 2 to dispatch
    await new Promise((r) => setTimeout(r, 25));
    const bounces1 = client.requests.filter((r) => r.method === "turn/start");
    assert.equal(bounces1.length, 2, "Expected silent Completion Gate auto-bounce #1");
    assert.match(bounces1[1].params.input[0].text, /Completion Gate 1\/2/);

    // Turn 2: forgets again -> silent auto-bounce #2
    client.emit("notification", {
      method: "turn/completed",
      params: { threadId: "thr_gate", turn: { id: "turn_g_2", status: "completed", items: [] } },
    });
    await new Promise((r) => setTimeout(r, 25));
    const bounces2 = client.requests.filter((r) => r.method === "turn/start");
    assert.equal(bounces2.length, 3, "Expected silent Completion Gate auto-bounce #2");
    assert.match(bounces2[2].params.input[0].text, /Completion Gate 2\/2/);

    // Turn 3: finally runs wrapped `/bin/zsh -lc "npm test"` with exitCode=0 -> Completion Gate passes and wakes Antigravity!
    client.emit("notification", {
      method: "item/completed",
      params: {
        threadId: "thr_gate",
        turnId: "turn_g_3",
        item: {
          id: "c2",
          type: "commandExecution",
          command: '/bin/zsh -lc "npm test"',
          status: "completed",
          exitCode: 0,
        },
      },
    });
    client.emit("notification", {
      method: "turn/completed",
      params: { threadId: "thr_gate", turn: { id: "turn_g_3", status: "completed", items: [] } },
    });

    const digest = await watchPromise;
    assert.equal(digest.wakeReason, "turn_completed");
    assert.equal(digest.completionGate.passed, true);
    assert.equal(digest.completionGate.retryCount, 2);

    // Also verify retry exhaustion wakes supervisor instead of looping forever
    await svc.dispatch({
      threadId: "thr_gate",
      prompt: "Another edit",
      verifyCommands: ["npm run lint"],
      maxVerifyRetries: 1,
      snapshot: false,
    });
    const wExhaust = svc.watch({ threadId: "thr_gate", waitSeconds: 5 });
    client.emit("notification", {
      method: "turn/completed",
      params: { threadId: "thr_gate", turn: { id: "turn_g_4", status: "completed", items: [] } },
    });
    await new Promise((r) => setTimeout(r, 25));
    client.emit("notification", {
      method: "turn/completed",
      params: { threadId: "thr_gate", turn: { id: "turn_g_5", status: "completed", items: [] } },
    });
    const exhaustDigest = await wExhaust;
    assert.equal(exhaustDigest.wakeReason, "turn_failed");
    assert.equal(exhaustDigest.completionGate.passed, false);
    assert.equal(exhaustDigest.completionGate.retriesExhausted, true);
    assert.deepEqual(exhaustDigest.completionGate.missingCommands, ["npm run lint"]);
  });

  it("Phase Gate (submit_plan), Typed Delivery Contract (structuredDelivery), and Clean Handoff (codex_handoff) work end-to-end", async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "codex-handoff-"));
    execFileSync("git", ["init", "-q"], { cwd: tmpRepo });
    execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: tmpRepo });
    execFileSync("git", ["config", "user.name", "Test Bot"], { cwd: tmpRepo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmpRepo });
    fs.writeFileSync(path.join(tmpRepo, ".gitignore"), ".env\n.codex-supervisor/\n", "utf8");
    fs.writeFileSync(path.join(tmpRepo, "app.js"), "export const auth = 'v1';\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tmpRepo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: tmpRepo });
    fs.writeFileSync(path.join(tmpRepo, ".env"), "API_KEY=keep\n", "utf8");

    try {
      const client = new MockCodexClient();
      let tidSeq = 1;
      let turnSeq = 1;
      client.rpcHandlers.set("thread/start", (params) => ({
        thread: { id: `thr_p_${tidSeq++}`, cwd: params.cwd },
        cwd: params.cwd,
      }));
      client.rpcHandlers.set("turn/start", () => ({
        turn: { id: `turn_p_${turnSeq++}`, status: "inProgress" },
      }));

      const svc = new SupervisorService({
        client,
        defaultMode: "balanced",
        globalHarnessPath: path.join(tmpRepo, ".codex-supervisor", "global-test-harness.json"),
        runtimeStatePath: null,
      });

      // 1. Start with Phase Gate + Typed Delivery + Completion Gate
      const sess = await svc.startSession({
        cwd: tmpRepo,
        name: "Auth Refactor",
        requirePlanApproval: true,
        structuredDelivery: true,
        verifyCommands: ["npm test"],
      });
      const startReq = client.requests.find((r) => r.method === "thread/start");
      const dynNames = (startReq.params.dynamicTools || []).map((t) => t.name);
      assert.ok(dynNames.includes("ask_supervisor"));
      assert.ok(dynNames.includes("submit_plan"));
      assert.match(startReq.params.developerInstructions, /MANDATORY PHASE GATE/);

      // 2. Dispatch -> captures sessionBaseSnapshot & injects STANDARD_DELIVERY_OUTPUT_SCHEMA
      await svc.dispatch({
        threadId: sess.threadId,
        prompt: "Migrate auth to JWT refresh flow",
      });
      const firstTurnStart = client.requests.find((r) => r.method === "turn/start");
      assert.ok(firstTurnStart.params.outputSchema?.properties?.publicApiChanges);

      // 3. Codex calls synchronous `submit_plan` -> freezes before any file edits and wakes supervisor!
      client.emit("serverRequest", {
        id: 901,
        method: "item/tool/call",
        params: {
          threadId: sess.threadId,
          turnId: "turn_p_1",
          callId: "call_plan_1",
          tool: "submit_plan",
          arguments: {
            summary: "Add JWT refresh middleware",
            steps: ["Create refresh helper", "Wire middleware", "Run tests"],
            filesToModify: ["app.js"],
            risks: ["Token clock skew"],
          },
        },
      });
      const dPlan = await svc.watch({ threadId: sess.threadId, waitSeconds: 2 });
      assert.equal(dPlan.wakeReason, "plan_approval");
      assert.equal(dPlan.pendingRequests[0].kind, "plan_approval");
      assert.equal(svc.monitors.get(sess.threadId).plan.awaitingApproval, true);

      // Reject first blueprint, then approve revised blueprint
      await svc.respond({
        requestId: dPlan.pendingRequests[0].requestId,
        decision: "decline",
        reply: "Reuse existing token util instead of writing a new helper",
      });
      assert.equal(client.serverResponses[0].result.success, false);
      assert.match(client.serverResponses[0].result.contentItems[0].text, /Reuse existing token util/);

      client.emit("serverRequest", {
        id: 902,
        method: "item/tool/call",
        params: {
          threadId: sess.threadId,
          turnId: "turn_p_1",
          callId: "call_plan_2",
          tool: "submit_plan",
          arguments: {
            summary: "Reuse token util",
            steps: ["Update app.js"],
            filesToModify: ["app.js"],
          },
        },
      });
      const dPlan2 = await svc.watch({ threadId: sess.threadId, waitSeconds: 2 });
      await svc.respond({
        requestId: dPlan2.pendingRequests[0].requestId,
        decision: "accept",
        reply: "Looks good, go ahead.",
      });
      assert.equal(client.serverResponses[1].result.success, true);
      assert.equal(svc.monitors.get(sess.threadId).plan.awaitingApproval, false);

      // 4. Simulate Codex corrupting workspace & creating junk file, PLUS a sibling window creating an unrelated file!
      fs.writeFileSync(path.join(tmpRepo, "app.js"), "BROKEN CODE\n", "utf8");
      fs.writeFileSync(path.join(tmpRepo, "junk-temp.js"), "junk\n", "utf8");
      fs.writeFileSync(path.join(tmpRepo, "sibling-window.js"), "export const sibling = true;\n", "utf8");
      client.emit("notification", {
        method: "item/completed",
        params: {
          threadId: sess.threadId,
          turnId: "turn_p_1",
          item: {
            id: "fc_p_1",
            type: "fileChange",
            status: "completed",
            changes: [{ path: "app.js" }, { path: "junk-temp.js" }],
          },
        },
      });
      const oldMon = svc.monitors.get(sess.threadId);
      oldMon.recordFailureSignal("loop_detected", { command: "npm test", message: "Looped 3x" });
      oldMon.recordFailureSignal("supervisor_steered", { message: "Do not rewrite token parser" });
      oldMon.recordFailureSignal("code_smell", { message: "Added as any" });

      // Simulate old turn stopped
      client.emit("notification", {
        method: "turn/completed",
        params: { threadId: sess.threadId, turn: { id: "turn_p_1", status: "interrupted", items: [] } },
      });

      const handoff = await svc.handoffSession({
        threadId: sess.threadId,
        restoreFiles: true,
        lessonsLearned: ["Use existing verifyToken helper", "Do not modify token parser"],
        recordToHarness: true,
      });

      assert.equal(handoff.oldThreadId, sess.threadId);
      assert.equal(handoff.newThreadId, "thr_p_2");
      assert.equal(handoff.filesRestored.restored, true);
      assert.equal(handoff.filesRestored.mode, "scoped");
      assert.equal(handoff.recordedLessonsCount, 2);
      assert.equal(svc.monitors.has(sess.threadId), false, "Old polluted thread must be detached");
      assert.equal(svc.monitors.has("thr_p_2"), true, "New clean thread must be supervised");

      // Workspace atomically restored for Codex's touched files, junk removed, .env & sibling window file untouched!
      assert.equal(fs.readFileSync(path.join(tmpRepo, "app.js"), "utf8"), "export const auth = 'v1';\n");
      assert.equal(fs.existsSync(path.join(tmpRepo, "junk-temp.js")), false);
      assert.equal(fs.readFileSync(path.join(tmpRepo, ".env"), "utf8"), "API_KEY=keep\n");
      assert.equal(
        fs.readFileSync(path.join(tmpRepo, "sibling-window.js"), "utf8"),
        "export const sibling = true;\n",
      );

      // New worker inherited requirePlanApproval + verifyCommands + structuredDelivery + pitfall brief
      const newMon = svc.monitors.get("thr_p_2");
      assert.equal(newMon.requirePlanApproval, true);
      assert.equal(newMon.structuredDelivery, true);
      assert.deepEqual(newMon.verifyCommands, ["npm test"]);
      const handoffTurnReq = client.requests.find(
        (r) => r.method === "turn/start" && r.params.threadId === "thr_p_2",
      );
      assert.match(handoffTurnReq.params.input[0].text, /Use existing verifyToken helper/);

      // 5. New clean worker passes verification and emits Typed Delivery JSON -> parsed automatically!
      client.emit("notification", {
        method: "item/completed",
        params: {
          threadId: "thr_p_2",
          turnId: handoff.dispatched.turnId,
          item: { id: "cmd_ok", type: "commandExecution", command: "npm test", status: "completed", exitCode: 0 },
        },
      });
      client.emit("notification", {
        method: "item/completed",
        params: {
          threadId: "thr_p_2",
          turnId: handoff.dispatched.turnId,
          item: {
            id: "msg_deliv",
            type: "agentMessage",
            text: JSON.stringify({
              summary: "Migrated auth to JWT refresh flow cleanly.",
              changedFiles: ["app.js"],
              publicApiChanges: ["export function refreshJwt()"],
              verificationCommandsRun: [{ command: "npm test", passed: true, notes: "all green" }],
              risks: [],
            }),
          },
        },
      });
      client.emit("notification", {
        method: "turn/completed",
        params: {
          threadId: "thr_p_2",
          turn: { id: handoff.dispatched.turnId, status: "completed", items: [] },
        },
      });

      const finalDigest = await svc.watch({ threadId: "thr_p_2", waitSeconds: 2 });
      assert.equal(finalDigest.wakeReason, "turn_completed");
      assert.equal(finalDigest.completionGate.passed, true);
      assert.equal(finalDigest.structuredDelivery.changedFiles[0], "app.js");
      assert.equal(
        finalDigest.structuredDelivery.publicApiChanges[0],
        "export function refreshJwt()",
      );
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });
});

describe("P0 & P1 architecture regression suite", () => {
  it("P0-1: revert(restoreFiles=true) fails BEFORE thread/revert when exact turn snapshot is missing", async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "codex-p0-1-"));
    execFileSync("git", ["init", "-q"], { cwd: tmpRepo });
    execFileSync("git", ["config", "user.name", "Test Bot"], { cwd: tmpRepo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmpRepo });
    fs.writeFileSync(path.join(tmpRepo, "index.js"), "export const v = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tmpRepo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: tmpRepo });

    try {
      const client = new MockCodexClient();
      let seq = 1;
      client.rpcHandlers.set("turn/start", () => ({
        turn: { id: `turn_${seq++}`, status: "inProgress" },
      }));
      const svc = new SupervisorService({ client, runtimeStatePath: null });
      const sess = await svc.startSession({ cwd: tmpRepo });

      await svc.dispatch({ threadId: sess.threadId, prompt: "first" });
      client.emit("notification", {
        method: "turn/completed",
        params: { threadId: sess.threadId, turn: { id: "turn_1", status: "completed", items: [] } },
      });

      // Dispatch turn_2 with snapshot disabled so turn_1 exists in Map, but turn_2 does NOT
      await svc.dispatch({ threadId: sess.threadId, prompt: "second", snapshot: false });
      client.emit("notification", {
        method: "turn/completed",
        params: { threadId: sess.threadId, turn: { id: "turn_2", status: "completed", items: [] } },
      });

      const mon = svc.monitors.get(sess.threadId);
      assert.equal(mon.turnSnapshots.has("turn_1"), true);
      assert.equal(mon.turnSnapshots.has("turn_2"), false);

      await assert.rejects(
        () => svc.revert({ threadId: sess.threadId, beforeTurnId: "turn_2", restoreFiles: true }),
        /exact pre-turn git snapshot is missing or expired/,
      );
      // Must NEVER have invoked thread/revert!
      assert.equal(
        client.requests.some((r) => r.method === "thread/revert"),
        false,
        "thread/revert must NOT be called when exact snapshot verification fails",
      );
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it("P1-3: Phase Gate blocks file & mutating command approvals before plan approval and requires explicit plan decision", async () => {
    const client = new MockCodexClient();
    const svc = new SupervisorService({ client, defaultMode: "autonomous", runtimeStatePath: null });
    const sess = await svc.startSession({
      cwd: "/repo",
      requirePlanApproval: true,
    });
    await svc.dispatch({ threadId: sess.threadId, prompt: "refactor auth" });

    // Before plan is approved, even autonomous mode must NOT auto-approve file changes or mutating commands
    client.emit("serverRequest", {
      id: 301,
      method: "item/fileChange/requestApproval",
      params: { threadId: sess.threadId, turnId: "turn_1", itemId: "fc_1", reason: "edit src/auth.js" },
    });
    assert.equal(client.serverResponses.length, 0, "fileChange must be held while plan is unapproved");

    client.emit("serverRequest", {
      id: 302,
      method: "item/commandExecution/requestApproval",
      params: { threadId: sess.threadId, turnId: "turn_1", itemId: "cmd_1", command: "npm install foo", cwd: "/repo" },
    });
    assert.equal(client.serverResponses.length, 0, "mutating command must be held while plan is unapproved");

    const monitor = svc.monitors.get(sess.threadId);
    for (const pending of monitor.pendingRequests.values()) {
      await assert.rejects(svc.respond({ requestId: pending.requestId, decision: "accept" }), /Plan approval required/);
      assert.ok(monitor.pendingRequests.has(pending.requestId));
    }

    // Read-only inspection command is still allowed so Codex can explore before submitting a plan
    client.emit("serverRequest", {
      id: 303,
      method: "item/commandExecution/requestApproval",
      params: { threadId: sess.threadId, turnId: "turn_1", itemId: "cmd_ro", command: "git status", cwd: "/repo" },
    });
    assert.equal(client.serverResponses.length, 1);
    assert.equal(client.serverResponses[0].id, 303);

    // Submit plan -> omitting decision must throw and NOT consume the pending request
    client.emit("serverRequest", {
      id: 304,
      method: "item/tool/call",
      params: {
        threadId: sess.threadId,
        turnId: "turn_1",
        callId: "call_plan",
        tool: "submit_plan",
        arguments: { summary: "Plan", steps: ["Step 1"] },
      },
    });
    const planPending = [...svc.monitors.get(sess.threadId).pendingRequests.values()].find(
      (p) => p.rpcId === 304,
    );
    assert.ok(planPending?.requestId);
    const planReqId = planPending.requestId;
    await assert.rejects(
      () => svc.respond({ requestId: planReqId, reply: "hmm" }),
      /requires an explicit decision/,
    );
    assert.equal(svc.monitors.get(sess.threadId).pendingRequests.has(planReqId), true);

    await svc.respond({ requestId: planReqId, decision: "accept", reply: "Approved" });
    assert.equal(svc.monitors.get(sess.threadId).planApprovedForTurnId, "turn_1");
    assert.equal(svc.monitors.get(sess.threadId).plan.awaitingApproval, false);
    assert.equal(svc.monitors.get(sess.threadId).isPlanGateBlocking(), false);
  });

  it("P1-4: Completion Gate overwrites prior pass on subsequent failure, rejects substring spoofing, and alerts on bounce failure", async () => {
    const client = new MockCodexClient();
    const svc = new SupervisorService({ client, runtimeStatePath: null });
    const sess = await svc.startSession({
      cwd: "/repo",
      verifyCommands: ["npm test"],
      maxCompletionGateRetries: 2,
    });
    await svc.dispatch({ threadId: sess.threadId, prompt: "fix bug" });

    // Spoofed echo containing "npm test" must NOT satisfy verification
    client.emit("notification", {
      method: "item/completed",
      params: {
        threadId: sess.threadId,
        turnId: "turn_1",
        item: { id: "c1", type: "commandExecution", command: 'echo "npm test"', cwd: "/repo", status: "completed", exitCode: 0 },
      },
    });
    const mon = svc.monitors.get(sess.threadId);
    assert.equal(mon.getCompletionGateStatus().passed, false);

    // Real npm test passes first...
    client.emit("notification", {
      method: "item/completed",
      params: {
        threadId: sess.threadId,
        turnId: "turn_1",
        item: { id: "c2", type: "commandExecution", command: "npm test", cwd: "/repo", status: "completed", exitCode: 0 },
      },
    });
    assert.equal(mon.getCompletionGateStatus().passed, true);

    // ...then a subsequent edit breaks it and npm test exits 1 -> passed MUST flip back to false!
    client.emit("notification", {
      method: "item/completed",
      params: {
        threadId: sess.threadId,
        turnId: "turn_1",
        item: { id: "c3", type: "commandExecution", command: "npm test", cwd: "/repo", status: "completed", exitCode: 1 },
      },
    });
    const gate = mon.getCompletionGateStatus();
    assert.equal(gate.passed, false);
    assert.deepEqual(gate.missingCommands, ["npm test"]);

    // If bounce dispatch fails, supervisor must wake with anomaly (verification_failed), NOT turn_completed!
    client.rpcHandlers.set("turn/start", () => {
      throw new Error("RPC backend offline");
    });
    const watchP = svc.watch({ threadId: sess.threadId, waitSeconds: 2 });
    client.emit("notification", {
      method: "turn/completed",
      params: { threadId: sess.threadId, turn: { id: "turn_1", status: "completed", items: [] } },
    });
    const digest = await watchP;
    assert.equal(digest.wakeReason, "anomaly");
    assert.equal(digest.anomalies.some((a) => a.anomalyType === "verification_failed"), true);
  });

  it("P1-5: auto-interrupt resets in-flight state on RPC failure and interrupt refuses follow-up on timeout", async () => {
    const client = new MockCodexClient();
    client.rpcHandlers.set("turn/interrupt", () => {
      // Simulate turn/interrupt returning {} without ever emitting turn/completed
      return {};
    });
    const svc = new SupervisorService({ client, runtimeStatePath: null });
    const sess = await svc.startSession({ cwd: "/repo" });
    await svc.dispatch({ threadId: sess.threadId, prompt: "hang forever" });

    // Force short wait timeout via direct waitForTurnEnd patch
    const mon = svc.monitors.get(sess.threadId);
    mon.waitForTurnEnd = async () => false;

    await assert.rejects(
      () => svc.interrupt({ threadId: sess.threadId, followUpPrompt: "next task" }),
      /stop confirmation timed out/,
    );
    // Must not have started a concurrent second turn
    assert.equal(client.requests.filter((r) => r.method === "turn/start").length, 1);

    // Auto-interrupt failure must clear autoInterruptInFlightTurnId and record failure
    client.rpcHandlers.set("turn/interrupt", () => {
      throw new Error("socket write failed");
    });
    mon.autoInterruptInFlightTurnId = "turn_1";
    await svc._fireAutoInterrupt(sess.threadId, "turn_1");
    assert.equal(mon.events.at(-1).type, "watchdog_auto_interrupt_failed");
    assert.equal(mon.autoInterruptInFlightTurnId, null);
    assert.equal(mon.autoInterruptedTurnId, null);
  });

  it("P1-6: respond preserves pending request on send error and disconnect invalidates stale pending requests", async () => {
    const client = new MockCodexClient();
    const svc = new SupervisorService({ client, defaultMode: "strict", runtimeStatePath: null });
    const sess = await svc.startSession({ cwd: "/repo" });
    await svc.dispatch({ threadId: sess.threadId, prompt: "work" });

    client.emit("serverRequest", {
      id: 601,
      method: "item/commandExecution/requestApproval",
      params: { threadId: sess.threadId, turnId: "turn_1", itemId: "cmd_601", command: "rm -rf build", cwd: "/repo" },
    });
    const req601 = [...svc.monitors.get(sess.threadId).pendingRequests.values()].find(
      (p) => p.rpcId === 601,
    );
    assert.ok(req601?.requestId);
    assert.equal(svc.requestIndex.get(req601.requestId), sess.threadId);

    // Simulate transport send error -> pending request MUST stay intact for retry
    const origRespond = client.respondServerRequest.bind(client);
    client.respondServerRequest = () => {
      throw new Error("broken pipe");
    };
    await assert.rejects(
      () => svc.respond({ requestId: req601.requestId, decision: "accept" }),
      /broken pipe/,
    );
    assert.equal(svc.requestIndex.get(req601.requestId), sess.threadId);
    assert.equal(svc.monitors.get(sess.threadId).pendingRequests.has(req601.requestId), true);
    await assert.rejects(() => svc._cancelPendingRequest(svc.monitors.get(sess.threadId), req601.requestId, req601), /broken pipe/);
    assert.ok(svc.requestIndex.has(req601.requestId));
    client.respondServerRequest = origRespond;

    // Simulate client disconnect -> stale pending request invalidated and removed from requestIndex
    client.emit("disconnected", { code: 1, signal: null });
    assert.equal(svc.requestIndex.has(req601.requestId), false);
    assert.equal(svc.monitors.get(sess.threadId).pendingRequests.size, 0);
  });

  it("P1-7: multiplexed watch wakes thread B on matching anomaly even when thread A has non-matching pending request", async () => {
    const client = new MockCodexClient();
    let seq = 1;
    client.rpcHandlers.set("thread/start", (params) => ({
      thread: { id: `thr_mux_${seq++}`, cwd: params.cwd },
      cwd: params.cwd,
    }));
    const svc = new SupervisorService({ client, runtimeStatePath: null });
    const sA = await svc.startSession({ cwd: "/repo-a" });
    const sB = await svc.startSession({ cwd: "/repo-b" });

    // A has ask_supervisor pending (NOT in wakeOn: ["anomaly"])
    client.emit("serverRequest", {
      id: 701,
      method: "item/tool/call",
      params: {
        threadId: sA.threadId,
        turnId: "turn_a",
        callId: "c_a",
        tool: "ask_supervisor",
        arguments: { question: "hi?" },
      },
    });
    // B already has an anomaly (IS in wakeOn: ["anomaly"])
    svc.monitors.get(sB.threadId)._emitAnomaly({
      type: "loop_detected",
      severity: "high",
      message: "Looping on B",
    });

    const digest = await svc.watch({
      threadIds: [sA.threadId, sB.threadId],
      wakeOn: ["anomaly"],
      waitSeconds: 2,
    });
    assert.equal(digest.threadId, sB.threadId);
    assert.equal(digest.wakeReason, "anomaly");
  });

  it("P1-8: empty command is high-risk, quoted Git paths parse cleanly, and symlink escape is blocked", () => {
    const emptyRisk = classifyCommandRisk({ command: "   ", cwd: "/repo", threadCwd: "/repo" });
    assert.equal(emptyRisk.highRisk, true);
    assert.ok(emptyRisk.reasons.includes("empty_or_unknown_command"));

    const diffText = [
      'diff --git "a/src/my file.js" "b/src/my file.js"',
      '--- "a/src/my file.js"',
      '+++ "b/src/my file.js"',
      "@@ -1 +1,2 @@",
      " const a = 1;",
      "+const b = 2;",
    ].join("\n");
    const stats = parseUnifiedDiffStats(diffText);
    assert.deepEqual(stats.files, ["src/my file.js"]);
    assert.equal(stats.addedLines, 1);

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-symlink-"));
    const repoDir = path.join(root, "repo");
    const outsideDir = path.join(root, "outside");
    fs.mkdirSync(repoDir);
    fs.mkdirSync(outsideDir);
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "top-secret", "utf8");
    const linkDir = path.join(repoDir, "escape");
    fs.symlinkSync(outsideDir, linkDir, process.platform === "win32" ? "junction" : "dir");
    try {
      assert.equal(isPathAllowed(path.join(linkDir, "secret.txt"), repoDir), false);
      assert.equal(isPathAllowed(path.join(linkDir, "new-file.txt"), repoDir), false);
      assert.equal(isPathAllowed(path.join(repoDir, "safe.js"), repoDir), true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("P1-10 & P1-11 & 120s heartbeat: idempotent re-attach, fork completion gate wiring, bounded command index, and 120s default heartbeat", async (t) => {
    const prev = process.env.CODEX_SUPERVISOR_HEARTBEAT_SEC;
    delete process.env.CODEX_SUPERVISOR_HEARTBEAT_SEC;
    t.after(() => { if (prev !== undefined) process.env.CODEX_SUPERVISOR_HEARTBEAT_SEC = prev; });
    const client = new MockCodexClient();
    client.rpcHandlers.set("thread/resume", (params) => ({
      thread: { id: params.threadId, cwd: "/repo" },
      cwd: "/repo",
    }));
    client.rpcHandlers.set("thread/fork", () => ({
      thread: { id: "thr_forked", cwd: "/repo" },
      cwd: "/repo",
    }));
    const svc = new SupervisorService({ client, runtimeStatePath: null });
    assert.equal(svc.defaultHeartbeatSec, 120);

    const policy = { mode: "strict", sandbox: "read-only", approvalPolicy: "never", stallSec: 77, autoCompact: true,
      allowedPaths: ["src"], verifyCommands: ["npm test"], maxVerifyRetries: 0, structuredDelivery: true, model: "custom", effort: "high" };
    const s1 = await svc.startSession({ cwd: "/repo", ...policy });
    const mon1 = svc.monitors.get(s1.threadId);
    assert.equal(mon1.heartbeatSec, 120);
    mon1.turnSnapshots.set("turn_keep", { treeSha: "abc123" });

    // P1-10: Re-attaching the same threadId must reuse existing monitor without dropping snapshots
    await svc.startSession({ threadId: s1.threadId });
    for (const [key, value] of Object.entries(policy)) assert.deepEqual(mon1[key], value, key);
    const resume = client.requests.find(r => r.method === "thread/resume").params;
    assert.equal(resume.approvalPolicy, "never");
    assert.equal(resume.sandbox, policy.sandbox);
    assert.equal(resume.config.model_reasoning_effort, policy.effort);
    assert.equal(resume.model, policy.model);
    assert.strictEqual(svc.monitors.get(s1.threadId), mon1);
    assert.equal(mon1.turnSnapshots.get("turn_keep").treeSha, "abc123");

    // P1-10: forkSession wires onCompletionGateReject via shared factory
    const forked = await svc.forkSession({ threadId: s1.threadId });
    const forkMon = svc.monitors.get(forked.threadId);
    assert.equal(typeof forkMon.onCompletionGateReject, "function");

    // P1-11: Pushing 50 commands evicts old entries from both commands[] and commandsById
    for (let i = 1; i <= 50; i++) {
      mon1.handleNotification("item/started", {
        threadId: s1.threadId,
        turnId: "turn_1",
        item: { id: `cmd_${i}`, type: "commandExecution", command: `echo ${i}` },
      });
    }
    assert.equal(mon1.commands.length, 40);
    assert.equal(mon1.commandsById.size, 40);
    assert.equal(mon1.commandsById.has("cmd_1"), false);
    assert.equal(mon1.commandsById.has("cmd_50"), true);

    // P1-11: External serverRequest/resolved cleans global requestIndex
    client.emit("serverRequest", {
      id: 1101,
      method: "item/commandExecution/requestApproval",
      params: { threadId: s1.threadId, turnId: "turn_1", itemId: "cmd_ext", command: "rm -rf dist", cwd: "/repo" },
    });
    const req1101 = [...mon1.pendingRequests.values()].find((p) => p.rpcId === 1101);
    assert.ok(req1101?.requestId);
    assert.equal(svc.requestIndex.has(req1101.requestId), true);
    client.emit("notification", {
      method: "serverRequest/resolved",
      params: { threadId: s1.threadId, requestId: 1101 },
    });
    assert.equal(svc.requestIndex.has(req1101.requestId), false);
  });

  it("modelCatalog & set_model_config propagate model and reasoning effort end-to-end", async () => {
    const client = new MockCodexClient();
    client.rpcHandlers.set("model/list", () => ({
      data: [
        {
          id: "gpt-6.2-sol",
          displayName: "GPT-6.2-Sol",
          hidden: false,
          isDefault: true,
          defaultReasoningEffort: "low",
          supportedReasoningEfforts: [
            { reasoningEffort: "low" },
            { reasoningEffort: "high" },
            { reasoningEffort: "xhigh" },
          ],
        },
        {
          id: "gpt-6.2-astra",
          displayName: "GPT-6.2-Astra",
          hidden: false,
          isDefault: false,
          defaultReasoningEffort: "high",
          supportedReasoningEfforts: [
            { reasoningEffort: "medium" },
            { reasoningEffort: "high" },
            { reasoningEffort: "xhigh" },
            { reasoningEffort: "ultra" },
          ],
        },
      ],
    }));
    client.rpcHandlers.set("config/read", () => ({
      config: { model: "gpt-6.2-astra", model_reasoning_effort: "xhigh" },
    }));

    const svc = new SupervisorService({ client, runtimeStatePath: null });
    const created = await svc.executeUiAction({
      action: "create_session",
      cwd: "/repo",
      model: "gpt-6.2-sol",
      effort: "low",
      prompt: "initial task",
    });
    assert.equal(created.ok, true);
    const firstTurn = client.requests.find((r) => r.method === "turn/start");
    assert.equal(firstTurn.params.model, "gpt-6.2-sol");
    assert.equal(firstTurn.params.effort, "low");

    const snap1 = await svc.getMonitorSnapshot({ threadId: created.threadId });
    assert.equal(snap1.modelCatalog.defaultModel, "gpt-6.2-astra");
    assert.equal(snap1.modelCatalog.defaultEffort, "xhigh");
    assert.equal(snap1.modelCatalog.models.length, 2);
    assert.equal(snap1.selected.model, "gpt-6.2-sol");
    assert.equal(snap1.selected.effort, "low");

    // Switch model + reasoning effort via UI action -> persisted on monitor & used on next steer/dispatch
    const updated = await svc.executeUiAction({
      action: "set_model_config",
      threadId: created.threadId,
      model: "gpt-6.2-astra",
      effort: "ultra",
    });
    assert.equal(updated.ok, true);
    assert.equal(updated.result.model, "gpt-6.2-astra");
    assert.equal(updated.result.effort, "ultra");

    // Mark first turn complete and send next turn via steer
    client.emit("notification", {
      method: "turn/completed",
      params: { threadId: created.threadId, turn: { id: "turn_1", status: "completed", items: [] } },
    });
    await svc.executeUiAction({
      action: "steer",
      threadId: created.threadId,
      message: "deep architecture review",
    });
    const turnReqs = client.requests.filter((r) => r.method === "turn/start");
    const secondTurn = turnReqs[turnReqs.length - 1];
    assert.equal(secondTurn.params.model, "gpt-6.2-astra");
    assert.equal(secondTurn.params.effort, "ultra");
  });

  it("accountQuota fetches balance & reset countdown, strips PII, updates on push notifications, and supports refresh_quota", async () => {
    const client = new MockCodexClient();
    let readCount = 0;
    client.rpcHandlers.set("account/rateLimits/read", () => {
      readCount += 1;
      return {
        ordinaryUsageAllowed: true,
        accountId: "secret-account-id",
        rateLimits: {
          limitId: "codex",
          planType: "pro",
          spendControlReached: false,
          primary: {
            usedPercent: readCount === 1 ? 15 : 22,
            windowDurationMins: 10080,
            resetsAt: 1796891059,
          },
          secondary: {
            usedPercent: 30,
            windowDurationMins: 300,
            resetsAt: 1796300000,
          },
          credits: {
            hasCredits: true,
            unlimited: false,
            balance: readCount === 1 ? "62179.88" : "62150.10",
          },
        },
        rateLimitResetCredits: {
          availableCount: 2,
        },
      };
    });

    const svc = new SupervisorService({ client, runtimeStatePath: null });
    const snap = await svc.getMonitorSnapshot({});
    assert.equal(snap.accountQuota.available, true);
    assert.equal(snap.accountQuota.planType, "pro");
    assert.equal(snap.accountQuota.primary.usedPercent, 15);
    assert.equal(snap.accountQuota.primary.remainingPercent, 85);
    assert.equal(snap.accountQuota.secondary.remainingPercent, 70);
    assert.equal(snap.accountQuota.credits.balanceNumber, 62179.88);
    assert.equal(snap.accountQuota.resetCreditsCount, 2);
    assert.equal("accountId" in snap.accountQuota, false, "Must never expose accountId");

    // Explicit refresh_quota action forces a fresh RPC read bypassing the 30s cache
    const refreshed = await svc.executeUiAction({ action: "refresh_quota" });
    assert.equal(refreshed.ok, true);
    assert.equal(readCount, 2);
    assert.equal(refreshed.result.accountQuota.primary.usedPercent, 22);
    assert.equal(refreshed.result.accountQuota.credits.balanceNumber, 62150.1);

    // Live push notification `account/rateLimits/updated` updates cache without extra RPC
    client.emit("notification", {
      method: "account/rateLimits/updated",
      params: {
        ordinaryUsageAllowed: true,
        rateLimits: {
          limitId: "codex",
          planType: "pro",
          primary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1796891059 },
          credits: { hasCredits: true, unlimited: false, balance: "62100.00" },
        },
      },
    });
    const snapPush = await svc.getMonitorSnapshot({});
    assert.equal(readCount, 2, "Should serve live pushed cache without redundant RPC");
    assert.equal(snapPush.accountQuota.primary.remainingPercent, 60);
    assert.equal(snapPush.accountQuota.credits.balanceNumber, 62100);
  });
});

it("upgrades the corresponding synthetic message in place on repeated item completion", () => {
  const monitor = new ThreadMonitor({ threadId: "t" });
  monitor.recordUserMessage("first", "turn");
  monitor.recordUserMessage("next", "turn");
  const original = monitor.conversationMessages[0];
  const item = { id: "real", type: "userMessage", content: [{ type: "text", text: "first" }] };
  for (let i = 0; i < 2; i++) monitor.handleNotification("item/completed", { turnId: "turn", item });
  assert.equal(monitor.conversationMessages.length, 2);
  assert.equal(monitor.conversationMessages[0], original);
  assert.equal(original.id, "real");
});

it("uses only the reverted turns and counts header-like hunk body lines", () => {
  const mon = new ThreadMonitor({ threadId: "t", cwd: "/repo" });
  for (const turn of ["early", "target", "later"]) {
    mon.resetTurnTelemetry(turn);
    mon.recordTouchedFiles([turn], turn);
  }
  mon.diffStats.files = ["foreign"];
  assert.deepEqual(mon.getTouchedFilesForTurn("target"), [path.resolve("/repo/target"), path.resolve("/repo/later")]);
  assert.deepEqual(mon.getTouchedFilesForTurn("unknown"), []);
  const stats = parseUnifiedDiffStats("--- a/file\n+++ b/file\n@@ -1 +1 @@\n--- old\n+++ notes.txt");
  assert.deepEqual(stats, { files: ["file"], addedLines: 1, removedLines: 1, totalChangedLines: 2 });
});

it("reports unavailable baselines, exhausted verification, quota errors and running worktree actions", async () => {
  const client = new MockCodexClient();
  const svc = new SupervisorService({ client, runtimeStatePath: null });
  const { threadId } = await svc.startSession({ cwd: "/repo", verifyCommands: ["npm test"], maxVerifyRetries: 0 });
  const mon = svc.monitors.get(threadId);
  mon.worktreeInfo = { worktreePath: "/missing" };
  mon.resetTurnTelemetry("turn");
  for (const action of ["merge", "remove"]) await assert.rejects(svc.manageWorktree({ threadId, action, force: true }), /running turn/);
  mon.handleNotification("turn/completed", { turn: { id: "turn", status: "completed" } });
  assert.equal(mon.turnStatus, "failed");
  assert.equal(mon.unackedTriggers.at(-1).reason, "turn_failed");
  await assert.rejects(svc.handoffSession({ threadId }), /snapshot/);
  assert.ok(svc.monitors.has(threadId));
  assert.equal(svc._normalizeAccountQuota({ rateLimits: { primary: {} } }), null);
  assert.equal(svc._normalizeAccountQuota({ rateLimitsByLimitId: { other: { secondary: { usedPercent: 13 } } } }).extraLimits[0].secondary.remainingPercent, 87);
  client.rpcHandlers.set("account/rateLimits/read", () => { throw new Error("offline"); });
  svc._accountQuotaCache.data = { available: true };
  await assert.rejects(svc._getAccountQuota({ force: true }), /offline/);
  for (const op of [">", ">>", "|", "&&", ";", "$(", String.fromCharCode(96)]) assert.equal(isPlanReadOnlyCommand("ls " + op + " file"), false);
  assert.equal(commandMatchesVerifySpec("npm test || true", "npm test"), false);
  const checkSchema = schema => {
    if (schema.properties) {
      assert.deepEqual(schema.required.toSorted(), Object.keys(schema.properties).sort());
      Object.values(schema.properties).forEach(checkSchema);
    }
    if (schema.items) checkSchema(schema.items);
  };
  checkSchema(STANDARD_DELIVERY_OUTPUT_SCHEMA);
});

it("dispatch cwd overrides constrain both revert and handoff to the shared repo write set", async t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "rollback-identity-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["-c", "user.name=Tester", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-qm", "init"], { cwd: repo });
  const client = new MockCodexClient();
  const svc = new SupervisorService({ client, runtimeStatePath: null });
  const { threadId } = await svc.startSession({ cwd: repo, worktree: true });
  const { turnId } = await svc.dispatch({ threadId, cwd: repo, prompt: "create note" });
  const mon = svc.monitors.get(threadId);
  fs.writeFileSync(path.join(repo, "note"), "mine");
  mon.handleNotification("item/completed", { turnId, item: { id: "f", type: "fileChange", changes: [{ path: "note" }] } });
  mon.handleNotification("turn/completed", { turn: { id: turnId, status: "completed" } });
  fs.writeFileSync(path.join(repo, "note"), "other");
  fs.writeFileSync(path.join(repo, "sibling"), "keep");
  await assert.rejects(svc.handoffSession({ threadId }), /Conflicting workspace paths: note/);
  const rejected = await svc.revert({ threadId, restoreFiles: true });
  assert.deepEqual(rejected.conflicts, ["note"]);
  assert.equal(client.requests.some(r => r.method === "thread/revert"), false);
  fs.writeFileSync(path.join(repo, "note"), "mine");
  const restored = await svc.revert({ threadId, restoreFiles: true });
  assert.equal(restored.filesRestored.mode, "scoped");
  assert.ok(fs.existsSync(path.join(repo, "sibling")));
  assert.equal(fs.existsSync(path.join(repo, "note")), false);
});
