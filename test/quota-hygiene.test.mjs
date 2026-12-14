import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import { buildCandidateLessonsFromSignals } from "../server/harness.mjs";
import { TOOL_DEFINITIONS } from "../server/index.mjs";
import {
  SupervisorService,
  compareSemver,
  detectDaemonVersionDrift,
  normalizeServiceTier,
} from "../server/supervisor-service.mjs";
import {
  ThreadMonitor,
  classifyShortPollCommand,
  evaluateContextPressure,
  parseThresholdSetting,
} from "../server/watchdog.mjs";

async function waitUntil(predicate, { timeoutMs = 1500, intervalMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  assert.ok(predicate(), "Timed out waiting for expected state transition");
}

class MockCodexClient extends EventEmitter {
  constructor() {
    super();
    this.connected = true;
    this.transportMode = "daemon";
    this.codexBin = "codex";
    this.requests = [];
    this.rpcHandlers = new Map();
  }

  getConnectionInfo() {
    return {
      connected: this.connected,
      requestedTransport: "daemon",
      activeTransport: "daemon",
      daemonVersion: "0.177.1",
      cliVersion: "0.177.1",
    };
  }

  async ensureConnected() {
    this.connected = true;
    return this.getConnectionInfo();
  }

  async request(method, params) {
    this.requests.push({ method, params });
    const handler = this.rpcHandlers.get(method);
    if (handler) return handler(params);
    return { ok: true };
  }

  respondServerRequest() {}
}

describe("Quota & session hygiene helpers", () => {
  it("evaluates dual-threshold context pressure, supports 0=disabled, and ignores stale post-compaction usage", () => {
    // 500K-window model at 38% (190K tokens) still triggers via absolute 180K token cap
    const byTokens = evaluateContextPressure(
      { lastTotalTokens: 190000, modelContextWindow: 500000, fillPercent: 38 },
      { autoCompactPercent: 70, autoCompactMaxTokens: 180000 },
    );
    assert.equal(byTokens.triggered, true);
    assert.equal(byTokens.reason, "tokens");

    // 128K-window model at 72% (92K tokens) triggers via percentage threshold
    const byPct = evaluateContextPressure(
      { lastTotalTokens: 92000, modelContextWindow: 128000, fillPercent: 71.9 },
      { autoCompactPercent: 70, autoCompactMaxTokens: 180000 },
    );
    assert.equal(byPct.triggered, true);
    assert.equal(byPct.reason, "percent");

    // Passing 0 disables the respective threshold instead of clamping up to min
    assert.equal(
      parseThresholdSetting(0, 70, { min: 10, max: 95, allowZero: true }),
      0,
    );
    const pctDisabled = evaluateContextPressure(
      { lastTotalTokens: 15000, modelContextWindow: 100000, fillPercent: 15 },
      { autoCompactPercent: 0, autoCompactMaxTokens: 180000 },
    );
    assert.equal(pctDisabled.triggered, false);

    // Post-compaction stale tokenUsage must NOT trigger oscillation
    const stale = evaluateContextPressure(
      {
        lastTotalTokens: 200000,
        modelContextWindow: 200000,
        fillPercent: 100,
        staleAfterCompaction: true,
      },
      { autoCompactPercent: 70, autoCompactMaxTokens: 180000 },
    );
    assert.equal(stale.triggered, false);
  });

  it("classifies short shell sleep-polling commands without false positives on blocking wrappers or coarse waits", () => {
    assert.equal(classifyShortPollCommand("sleep 20").isShortPoll, true);
    assert.equal(
      classifyShortPollCommand('/bin/zsh -lc "sleep 25 && tail -n 20 run.log"').isShortPoll,
      true,
    );
    assert.equal(
      classifyShortPollCommand("CUDA_VISIBLE_DEVICES=0 sleep 15; nvidia-smi").isShortPoll,
      true,
    );

    assert.equal(classifyShortPollCommand("sleep 120").isShortPoll, false);
    assert.equal(classifyShortPollCommand("sleep 2m && tail -n 40 run.log").isShortPoll, false);
    assert.equal(
      classifyShortPollCommand("while kill -0 $PID 2>/dev/null; do sleep 30; done").isShortPoll,
      false,
    );
    assert.equal(classifyShortPollCommand("npm test").isShortPoll, false);
    assert.equal(classifyShortPollCommand("sleep 5 && pytest", 90000).isShortPoll, false);
  });

  it("validates serviceTier enum strictly and detects daemon version drift with semver normalization", () => {
    assert.equal(normalizeServiceTier("  DEFAULT "), "default");
    assert.equal(normalizeServiceTier("flex"), "flex");
    assert.equal(normalizeServiceTier("priority"), "priority");
    assert.equal(normalizeServiceTier(""), null);
    assert.equal(normalizeServiceTier(null), null);
    assert.throws(() => normalizeServiceTier("fast"), /Invalid serviceTier/);
    assert.throws(() => normalizeServiceTier("priority2"), /Invalid serviceTier/);

    const drifted = detectDaemonVersionDrift({
      status: "running",
      cliVersion: "0.177.1",
      appServerVersion: "0.173.0-alpha.4.1",
    });
    assert.equal(drifted?.drifted, true);
    assert.equal(drifted?.recommendedCommand, "codex app-server daemon update");

    // Leading 'v' prefix and newer daemon (e.g. 0.177.3 > 0.177.1) must NOT warn
    assert.equal(compareSemver("0.173.0-alpha.4.1", "0.177.1"), -1);
    assert.equal(compareSemver("0.177.3", "0.177.1"), 1);
    assert.equal(compareSemver("v0.177.1", "0.177.1"), 0);
    assert.equal(
      detectDaemonVersionDrift({
        status: "running",
        cliVersion: "0.177.1",
        appServerVersion: "0.177.3",
      }),
      null,
    );
    assert.equal(
      detectDaemonVersionDrift({
        status: "running",
        cliVersion: "v0.177.1",
        appServerVersion: "0.177.1",
      }),
      null,
    );
    assert.equal(
      detectDaemonVersionDrift({
        status: "unavailable",
        cliVersion: "0.177.1",
        appServerVersion: "0.173.0",
      }),
      null,
    );
  });
});

describe("SupervisorService quota hygiene & lifecycle archival", () => {
  it("defaults autonomous sessions to serviceTier='default', validates re-attach, and supports per-turn override & null opt-out", async () => {
    const client = new MockCodexClient();
    let tid = 1;
    let turn = 1;
    client.rpcHandlers.set("thread/start", (p) => ({
      thread: { id: `thr_tier_${tid++}`, cwd: p.cwd },
      cwd: p.cwd,
    }));
    client.rpcHandlers.set("thread/resume", (p) => ({
      thread: { id: p.threadId, cwd: p.cwd || "/repo" },
      cwd: p.cwd || "/repo",
    }));
    client.rpcHandlers.set("turn/start", () => ({
      turn: { id: `turn_tier_${turn++}`, status: "inProgress" },
    }));

    const svc = new SupervisorService({ client, runtimeStatePath: null });

    // Autonomous defaults to standard 1x ("default") and preserves baseline effort across per-turn spikes
    const autoSess = await svc.startSession({
      cwd: "/repo",
      mode: "autonomous",
      effort: "medium",
      useHarness: false,
    });
    assert.equal(autoSess.serviceTier, "default");
    assert.equal(
      client.requests.find((r) => r.method === "thread/start").params.serviceTier,
      "default",
    );

    // Normal dispatch inherits thread serviceTier and baseline effort
    await svc.dispatch({ threadId: autoSess.threadId, prompt: "Step 1", snapshot: false });
    const t1 = client.requests.filter((r) => r.method === "turn/start")[0];
    assert.equal(t1.params.serviceTier, "default");
    assert.equal(t1.params.serviceTierForTurn, undefined);
    assert.equal(t1.params.effort, "medium");

    // Per-turn override uses serviceTierForTurn + temporary effort='max' without mutating session baseline
    await svc.dispatch({
      threadId: autoSess.threadId,
      prompt: "Urgent hard bug",
      effort: "max",
      serviceTier: "priority",
      snapshot: false,
    });
    const t2 = client.requests.filter((r) => r.method === "turn/start")[1];
    assert.equal(t2.params.serviceTierForTurn, "priority");
    assert.equal(t2.params.serviceTier, undefined);
    assert.equal(t2.params.effort, "max");
    assert.equal(svc.monitors.get(autoSess.threadId).serviceTier, "default");
    assert.equal(svc.monitors.get(autoSess.threadId).effort, "medium");

    // Next turn without effort reverts to baseline 'medium' (explicitly sent so daemon doesn't stay stuck on 'max')
    // Explicit `serviceTier: null` on dispatch opts out for this turn (neither tier field sent)
    await svc.dispatch({
      threadId: autoSess.threadId,
      prompt: "Inherit daemon default for this turn",
      serviceTier: null,
      snapshot: false,
    });
    const t3 = client.requests.filter((r) => r.method === "turn/start")[2];
    assert.equal(t3.params.serviceTierForTurn, undefined);
    assert.equal(t3.params.serviceTier, undefined);
    assert.equal(t3.params.effort, "medium");
    assert.equal(svc.monitors.get(autoSess.threadId).serviceTier, "default");

    // Balanced starts with null; re-attaching it in autonomous upgrades serviceTier to 'default'
    const balSess = await svc.startSession({
      cwd: "/repo",
      mode: "balanced",
      useHarness: false,
    });
    assert.equal(balSess.serviceTier, null);
    const upgraded = await svc.startSession({
      threadId: balSess.threadId,
      mode: "autonomous",
      useHarness: false,
    });
    assert.equal(upgraded.serviceTier, "default");

    // Explicit null on autonomous start opts out cleanly
    const optOut = await svc.startSession({
      cwd: "/repo",
      mode: "autonomous",
      serviceTier: null,
      useHarness: false,
    });
    assert.equal(optOut.serviceTier, null);
  });

  it("triggers token-capped autoCompact, prevents compaction oscillation & concurrency races, and sets suggestRotate after N compactions", async () => {
    const client = new MockCodexClient();
    let resolveCompact;
    let compactCalls = 0;
    client.rpcHandlers.set("thread/start", (p) => ({
      thread: { id: "thr_compact", cwd: p.cwd },
      cwd: p.cwd,
    }));
    client.rpcHandlers.set("turn/start", () => ({
      turn: { id: "turn_c1", status: "inProgress" },
    }));
    client.rpcHandlers.set("thread/compact/start", () => {
      compactCalls += 1;
      if (compactCalls === 1) {
        return new Promise((resolve) => {
          resolveCompact = () => resolve({ ok: true });
        });
      }
      return { ok: true };
    });

    const svc = new SupervisorService({ client, runtimeStatePath: null });
    const sess = await svc.startSession({
      cwd: "/repo",
      autoCompact: true,
      autoCompactPercent: 0, // disabled percentage, token cap only
      autoCompactMaxTokens: 180000,
      rotateAfterCompactions: 3,
      useHarness: false,
    });
    const mon = svc.monitors.get(sess.threadId);
    assert.equal(mon.autoCompactPercent, 0);

    await svc.dispatch({ threadId: sess.threadId, prompt: "Long task", snapshot: false });

    // 185K out of 475K is only 38.9% fill, yet must fire context_pressure via token cap
    client.emit("notification", {
      method: "thread/tokenUsage/updated",
      params: {
        threadId: sess.threadId,
        tokenUsage: {
          modelContextWindow: 475000,
          last: { totalTokens: 185000 },
          total: { totalTokens: 1850000 },
        },
      },
    });
    const dCtx = await svc.watch({ threadId: sess.threadId, waitSeconds: 2 });
    assert.equal(dCtx.wakeReason, "anomaly");
    assert.equal(dCtx.anomalies[0].anomalyType, "context_pressure");
    assert.equal(dCtx.anomalies[0].triggerReason, "tokens");

    // Turn completion triggers autoCompact; concurrent manual compact returns alreadyInProgress
    client.emit("notification", {
      method: "turn/completed",
      params: {
        threadId: sess.threadId,
        turn: { id: "turn_c1", status: "completed", items: [] },
      },
    });
    await waitUntil(() => compactCalls === 1);
    const dupRes = await svc.compactSession({ threadId: sess.threadId });
    assert.equal(dupRes.alreadyInProgress, true);
    assert.equal(compactCalls, 1);

    // Finish first compaction -> tokenUsage marked stale so immediate turn_completed does NOT double-compact!
    resolveCompact();
    await waitUntil(() => !mon.compactionInFlight);
    assert.equal(mon.tokenUsage.staleAfterCompaction, true);
    assert.equal(mon.shouldCompactContext().triggered, false);

    // 3 compactions -> emits milestone_rotate_recommended event & suggestRotate=true without interrupting
    for (let i = 1; i <= 3; i++) {
      client.emit("notification", {
        method: "thread/compacted",
        params: { threadId: sess.threadId, turnId: `turn_c${i}` },
      });
    }
    assert.equal(mon.compactionCount, 3);
    assert.equal(mon.getBriefSummary().suggestRotate, true);
    assert.ok(mon.events.some((e) => e.type === "milestone_rotate_recommended"));
    assert.equal(
      client.requests.filter((r) => r.method === "turn/interrupt").length,
      0,
    );
  });

  it("resyncs short_poll_spam across rolling windows and caps failureSignals to prevent false suggestHandoff", () => {
    let now = 1_000_000;
    const mon = new ThreadMonitor({
      threadId: "thr_poll_clock",
      cwd: "/repo",
      mode: "autonomous",
      shortPollThresholdMs: 60000,
      shortPollWindowMs: 300000,
      maxShortPollsInWindow: 6,
      nowFn: () => now,
    });
    mon.resetTurnTelemetry("turn_1");

    // 6 polls over 100s -> alert #1
    for (let i = 0; i < 6; i++) {
      now += 15000;
      mon.handleNotification("item/completed", {
        turnId: "turn_1",
        item: { id: `s_${i}`, type: "sleep", durationMs: 25000 },
      });
    }
    assert.equal(mon.events.filter((e) => e.type === "anomaly_short_poll_spam").length, 1);

    // Advance 250s so oldest 2 drop out of 300s window, then send 6 more polls -> MUST trigger alert #2
    now += 250000;
    for (let i = 6; i < 12; i++) {
      now += 5000;
      mon.handleNotification("item/completed", {
        turnId: "turn_1",
        item:
          i % 2 === 0
            ? { id: `w_${i}`, type: "dynamicToolCall", tool: "wait", arguments: { yield_time_ms: 1000 } }
            : { id: `c_${i}`, type: "commandExecution", command: "sleep 20 && tail -n 20 job.log", exitCode: 0, durationMs: 20100 },
      });
    }
    assert.equal(mon.events.filter((e) => e.type === "anomaly_short_poll_spam").length, 2);

    // failureSignals records short_poll_spam at most once per turn so suggestHandoff stays false
    const pollSignals = mon.failureSignals.filter((s) => s.kind === "short_poll_spam");
    assert.equal(pollSignals.length, 1);
    const digest = mon.buildDigest("heartbeat", []);
    assert.equal(digest.suggestHandoff, false);

    // Harness candidate distillation handles short_poll_spam cleanly
    const candidates = buildCandidateLessonsFromSignals(mon.failureSignals);
    assert.ok(candidates.some((c) => c.category === "command" && /sleep\(<60s\)/.test(c.suggestedRule)));
  });

  it("handles blind review sync/async/timeout archival without leaks and reflects real handoff archive outcomes", async () => {
    const client = new MockCodexClient();
    let tid = 1;
    let turn = 1;
    client.rpcHandlers.set("thread/start", (p) => ({
      thread: { id: `thr_arch_${tid++}`, cwd: p.cwd },
      cwd: p.cwd,
    }));
    client.rpcHandlers.set("turn/start", () => ({
      turn: { id: `turn_arch_${turn++}`, status: "inProgress" },
    }));

    const svc = new SupervisorService({ client, runtimeStatePath: null });
    const src = await svc.startSession({ cwd: "/repo", name: "Main", useHarness: false });

    // 1. Async blind review with source thread auto-archives after attaching report
    const revAsync = await svc.reviewSession({ threadId: src.threadId, waitForResult: false });
    assert.equal(revAsync.autoArchive, true);
    client.emit("notification", {
      method: "item/completed",
      params: {
        threadId: revAsync.reviewerThreadId,
        turnId: revAsync.turnId,
        item: {
          id: "rm1",
          type: "agentMessage",
          text: JSON.stringify({
            verdict: "approve",
            summary: "Clean diff",
            blockingBugs: [],
            missingEdgeCases: [],
            scopeViolations: [],
          }),
        },
      },
    });
    client.emit("notification", {
      method: "turn/completed",
      params: {
        threadId: revAsync.reviewerThreadId,
        turn: { id: revAsync.turnId, status: "completed", items: [] },
      },
    });
    await waitUntil(() => !svc.monitors.has(revAsync.reviewerThreadId));
    assert.equal(svc.monitors.get(src.threadId).lastReviewReport?.structured?.verdict, "approve");
    assert.ok(
      client.requests.some(
        (r) => r.method === "thread/archive" && r.params.threadId === revAsync.reviewerThreadId,
      ),
    );

    // 2. Standalone async blind review (no sourceThreadId) truthfully reports autoArchive=false
    const revStandalone = await svc.reviewSession({ cwd: "/repo", waitForResult: false });
    assert.equal(revStandalone.autoArchive, false);

    // 3. waitForResult=true timeout leaves report=null, does NOT claim 'Review finished', and arms deferred auto-archive!
    const origWatch = ThreadMonitor.prototype.watch;
    ThreadMonitor.prototype.watch = async function fakeTimeoutWatch() {
      return this.buildDigest("heartbeat", []);
    };
    let timedOutRev;
    try {
      timedOutRev = await svc.reviewSession({
        threadId: src.threadId,
        waitForResult: true,
        waitSeconds: 5,
      });
    } finally {
      ThreadMonitor.prototype.watch = origWatch;
    }
    assert.equal(timedOutRev.status, "inProgress");
    assert.equal(timedOutRev.report, null);
    assert.equal(timedOutRev.archived, false);
    assert.doesNotMatch(timedOutRev.nextStep, /Review finished/);
    // When the timed-out review eventually completes, deferred autoArchiveOnComplete cleans it up!
    client.emit("notification", {
      method: "turn/completed",
      params: {
        threadId: timedOutRev.reviewerThreadId,
        turn: { id: timedOutRev.turnId, status: "completed", items: [] },
      },
    });
    await waitUntil(() => !svc.monitors.has(timedOutRev.reviewerThreadId));
    assert.ok(
      client.requests.some(
        (r) => r.method === "thread/archive" && r.params.threadId === timedOutRev.reviewerThreadId,
      ),
    );

    // 4. Handoff propagates archive failure cleanly (does NOT report archivedOld=true or drop monitor)
    client.rpcHandlers.set("thread/archive", () => {
      throw new Error("daemon archive failed");
    });
    await assert.rejects(
      () =>
        svc.handoffSession({
          threadId: src.threadId,
          restoreFiles: false,
          prompt: "Retry",
        }),
      /daemon archive failed/,
    );
    assert.equal(svc.monitors.has(src.threadId), true, "Failed archive must not drop monitor");

    // 5. Once archive succeeds, handoff archives old thread by default and returns archivedOld=true
    client.rpcHandlers.delete("thread/archive");
    const handoff = await svc.handoffSession({
      threadId: src.threadId,
      restoreFiles: false,
      prompt: "Fresh retry",
    });
    assert.equal(handoff.archivedOld, true);
    assert.equal(svc.monitors.has(src.threadId), false);
    assert.ok(
      client.requests.some(
        (r) => r.method === "thread/archive" && r.params.threadId === src.threadId,
      ),
    );
  });

  it("fixes PR #1 edge cases: reanchor=false compact, idempotent serviceTier=null re-attach, compaction dedup, fork serviceTier, review cleanup, and schemas", async () => {
    // 1. MCP tool schemas allow explicit null for serviceTier on start/dispatch/handoff/review
    for (const toolName of [
      "codex_session_start",
      "codex_dispatch",
      "codex_handoff",
      "codex_review",
    ]) {
      const tool = TOOL_DEFINITIONS.find((t) => t.name === toolName);
      assert.ok(tool, `missing tool ${toolName}`);
      const prop = tool.inputSchema.properties.serviceTier;
      assert.ok(prop, `${toolName} must expose serviceTier`);
      assert.ok(Array.isArray(prop.type) && prop.type.includes("null"), `${toolName}.serviceTier must allow null`);
      assert.ok(prop.enum.includes(null), `${toolName}.serviceTier enum must include null`);
    }

    const client = new MockCodexClient();
    let tid = 1;
    let turn = 1;
    client.rpcHandlers.set("thread/start", (p) => ({
      thread: { id: `thr_fix_${tid++}`, cwd: p.cwd },
      cwd: p.cwd,
    }));
    client.rpcHandlers.set("thread/resume", (p) => ({
      thread: { id: p.threadId, cwd: p.cwd || "/repo" },
      cwd: p.cwd || "/repo",
    }));
    client.rpcHandlers.set("thread/fork", (p) => ({
      thread: { id: `thr_fork_${tid++}`, cwd: p.cwd },
      cwd: p.cwd,
    }));
    client.rpcHandlers.set("thread/read", (p) => ({
      thread: { id: p.threadId, cwd: "/repo", name: "Source" },
    }));
    client.rpcHandlers.set("thread/turns/list", () => ({ data: [] }));
    client.rpcHandlers.set("turn/start", () => ({
      turn: { id: `turn_fix_${turn++}`, status: "inProgress" },
    }));

    const svc = new SupervisorService({ client, runtimeStatePath: null });
    // Seed cached daemon default effort to test non-sticky fallback when monitor.effort starts null
    svc._modelCatalogCache = { data: { defaultEffort: "medium", models: [] }, expiresAt: Date.now() + 60_000 };

    // 2. Explicit serviceTier: null opt-out on autonomous MUST survive idempotent re-attach!
    const optOut = await svc.startSession({
      cwd: "/repo",
      mode: "autonomous",
      serviceTier: null,
      useHarness: false,
    });
    assert.equal(optOut.serviceTier, null);
    const reattached = await svc.startSession({
      threadId: optOut.threadId,
      useHarness: false,
    });
    assert.equal(reattached.serviceTier, null);

    // 3. Per-turn effort spike on a thread with monitor.effort===null captures cached daemon defaultEffort
    await svc.dispatch({ threadId: optOut.threadId, prompt: "Hard bug", effort: "max", snapshot: false });
    await svc.dispatch({ threadId: optOut.threadId, prompt: "Follow-up", snapshot: false });
    const turns = client.requests.filter((r) => r.method === "turn/start");
    assert.equal(turns[0].params.effort, "max");
    assert.equal(turns[1].params.effort, "medium");

    // 4. compactSession(reanchor: false) still clears contextPressureAlerted and marks staleAfterCompaction
    const mon = svc.monitors.get(optOut.threadId);
    mon.contextPressureAlerted = true;
    mon.tokenUsage = { lastTotalTokens: 200000, modelContextWindow: 250000, fillPercent: 80 };
    await svc.compactSession({ threadId: optOut.threadId, reanchor: false });
    assert.equal(mon.contextPressureAlerted, false);
    assert.equal(mon.tokenUsage.staleAfterCompaction, true);
    assert.ok(mon.events.some((e) => e.type === "context_compact_requested"));

    // 5. Paired item/completed(contextCompaction) + thread/compacted for the same compaction count ONCE, not twice
    let now = 500_000;
    const dedupMon = new ThreadMonitor({
      threadId: "thr_dedup_compact",
      cwd: "/repo",
      rotateAfterCompactions: 3,
      nowFn: () => now,
    });
    dedupMon.resetTurnTelemetry("t_1");
    dedupMon.handleNotification("item/completed", {
      turnId: "t_1",
      item: { id: "cmp_1", type: "contextCompaction" },
    });
    now += 50;
    dedupMon.handleNotification("thread/compacted", { turnId: "t_1" });
    assert.equal(dedupMon.compactionCount, 1);
    now += 10_000;
    dedupMon.handleNotification("item/completed", {
      turnId: "t_2",
      item: { id: "cmp_2", type: "contextCompaction" },
    });
    now += 50;
    dedupMon.handleNotification("thread/compacted", { turnId: "t_2" });
    assert.equal(dedupMon.compactionCount, 2);
    assert.equal(dedupMon.getBriefSummary().suggestRotate, false);

    // 6. forkSession forwards serviceTier to thread/fork RPC
    const autoBase = await svc.startSession({
      cwd: "/repo",
      mode: "autonomous",
      effort: "high",
      useHarness: false,
    });
    assert.equal(
      client.requests.filter((r) => r.method === "thread/start").at(-1).params.config.model_reasoning_effort,
      "high",
    );
    await svc.forkSession({ threadId: autoBase.threadId, useHarness: false });
    const forkReq = client.requests.find((r) => r.method === "thread/fork");
    assert.equal(forkReq.params.serviceTier, "default");

    // 7. reviewSession validates commitSha before creating a thread, cleans up on dispatch failure,
    //    and reports autoArchive=false on standalone waitForResult timeout
    const threadStartsBefore = client.requests.filter((r) => r.method === "thread/start").length;
    await assert.rejects(
      () => svc.reviewSession({ cwd: "/repo", engine: "native_review", target: "commit" }),
      /commitSha is required/,
    );
    assert.equal(
      client.requests.filter((r) => r.method === "thread/start").length,
      threadStartsBefore,
      "Missing commitSha must fail before spawning a reviewer thread",
    );

    const origTurnStart = client.rpcHandlers.get("turn/start");
    client.rpcHandlers.set("turn/start", () => {
      throw new Error("turn start boom");
    });
    await assert.rejects(
      () => svc.reviewSession({ cwd: "/repo", waitForResult: false }),
      /turn start boom/,
    );
    const leakedId = client.requests
      .filter((r) => r.method === "thread/start")
      .at(-1).params;
    assert.ok(leakedId);
    assert.ok(
      client.requests.some((r) => r.method === "thread/archive"),
      "Failed review dispatch must archive the spawned empty reviewer thread",
    );
    client.rpcHandlers.set("turn/start", origTurnStart);

    const origWatch = ThreadMonitor.prototype.watch;
    ThreadMonitor.prototype.watch = async function fakeTimeoutWatch() {
      return this.buildDigest("heartbeat", []);
    };
    try {
      const standaloneTimeout = await svc.reviewSession({
        cwd: "/repo",
        waitForResult: true,
        waitSeconds: 5,
      });
      assert.equal(standaloneTimeout.status, "inProgress");
      assert.equal(standaloneTimeout.autoArchive, false);
    } finally {
      ThreadMonitor.prototype.watch = origWatch;
    }
  });
});
