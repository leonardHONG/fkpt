import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import { SupervisorService } from "../server/supervisor-service.mjs";
import {
  analyzeDiffCodeSmells,
  classifyCommandRisk,
  classifyFileChangeRisk,
  parseUnifiedDiffStats,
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
    const svc = new SupervisorService({ client, defaultMode: "balanced" });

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
    const svc = new SupervisorService({ client, defaultMode: "balanced" });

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
    const svc = new SupervisorService({ client, defaultMode: "balanced" });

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
    const svc = new SupervisorService({ client, defaultMode: "balanced" });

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

    const svc = new SupervisorService({ client, defaultMode: "balanced" });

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
    const svc = new SupervisorService({ client, defaultMode: "balanced" });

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

    const svc = new SupervisorService({ client, defaultMode: "balanced" });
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

    const svc = new SupervisorService({ client, defaultMode: "balanced" });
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
    assert.equal(snap.workspaceDefaults.defaultCwd, "/repo-new");
    assert.ok(snap.workspaceDefaults.recentCwds.includes("/repo-new"));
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

    const svc = new SupervisorService({ client, defaultMode: "balanced" });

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
  });
});
