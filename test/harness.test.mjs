import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { HarnessStore, jaccardSimilarity, readHarnessFile } from "../server/harness.mjs";
import { SupervisorService } from "../server/supervisor-service.mjs";

class MockCodexClient extends EventEmitter {
  constructor() {
    super();
    this.connected = true;
    this.transportMode = "daemon";
    this.codexBin = "codex";
    this.requests = [];
    this.serverResponses = [];
  }

  getConnectionInfo() {
    return { connected: true, activeTransport: "daemon" };
  }

  async ensureConnected() {
    return this.getConnectionInfo();
  }

  async request(method, params) {
    this.requests.push({ method, params });
    if (method === "thread/start") {
      return {
        thread: { id: `thr_${this.requests.length}`, cwd: params.cwd },
        cwd: params.cwd,
        model: "gpt-5.4",
        approvalPolicy: params.approvalPolicy,
      };
    }
    if (method === "turn/start") {
      return { turn: { id: `turn_${this.requests.length}`, status: "inProgress" } };
    }
    if (method === "turn/steer") {
      return { turnId: params.expectedTurnId };
    }
    return {};
  }

  respondServerRequest(id, result) {
    this.serverResponses.push({ id, result });
  }

  failServerRequest() {}
  close() {}
}

function makeTempWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-harness-test-"));
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

describe("Learning Failure Harness (HarnessStore)", () => {
  it("deduplicates similar rules (English and CJK), increments occurrences, compiles prompt + runtime guards, and supports promote/disable/delete", () => {
    const tmp = makeTempWorkspace();
    const globalPath = path.join(tmp.dir, "global-harness.json");
    const projectDir = path.join(tmp.dir, "my-repo");
    fs.mkdirSync(projectDir, { recursive: true });

    try {
      const store = new HarnessStore({ globalPath });

      // Record project rule with executable guard
      const r1 = store.recordLesson({
        scope: "project",
        cwd: projectDir,
        category: "command",
        mistake: "Ran bare pytest and failed due to missing venv",
        rule: "Always run Python tests via uv run pytest instead of bare pytest",
        severity: "high",
        guard: { blockCommandRegex: "^pytest\\b" },
      });
      assert.equal(r1.action, "created");
      assert.equal(r1.lesson.occurrences, 1);

      // Similar rule merges & bumps occurrences instead of duplicating
      const r2 = store.recordLesson({
        scope: "project",
        cwd: projectDir,
        category: "command",
        mistake: "Ran bare pytest again",
        rule: "Always run Python tests via uv run pytest instead of bare pytest!",
        severity: "medium",
      });
      assert.equal(r2.action, "merged");
      assert.equal(r2.lesson.id, r1.lesson.id);
      assert.equal(r2.lesson.occurrences, 2);
      assert.equal(r2.lesson.severity, "high"); // preserves higher severity
      assert.equal(r2.lesson.guard.blockCommandRegex, "^pytest\\b");

      // CJK similarity check
      assert.ok(
        jaccardSimilarity(
          "不要自己手写 JWT 解析，直接复用项目里的 jwt 工具模块",
          "不要自己手写 JWT 解析，直接复用项目里的 jwt 工具函数",
        ) >= 0.72,
      );

      // Add global lesson
      const g1 = store.recordLesson({
        scope: "global",
        category: "scope",
        mistake: "Edited generated folder",
        rule: "Never edit files under dist/ or generated/ directly",
        severity: "high",
        guard: { forbidPaths: ["dist", "generated"] },
      });
      assert.equal(g1.action, "created");

      // Compile for session
      const compiled = store.compileForSession(projectDir);
      assert.equal(compiled.selectedLessons.length, 2);
      assert.match(compiled.promptBlock, /Learned Guardrails & Past Pitfalls/);
      assert.match(compiled.promptBlock, /uv run pytest/);
      assert.match(compiled.promptBlock, /seen 2x/);
      assert.equal(compiled.runtimeGuards.commandGuards.length, 1);
      assert.equal(compiled.runtimeGuards.forbidPathGuards.length, 2);

      // Disable & verify excluded from compilation
      store.setLessonEnabled({ lessonId: g1.lesson.id, enabled: false, cwd: projectDir });
      const afterDisable = store.compileForSession(projectDir);
      assert.equal(afterDisable.selectedLessons.length, 1);

      // Promote project rule to global
      const promoted = store.promoteLesson({ lessonId: r1.lesson.id, cwd: projectDir });
      assert.equal(promoted.promoted, true);
      const projOnly = store.listLessons({ cwd: projectDir, scope: "project" });
      assert.equal(projOnly.length, 0);
      const globOnly = store.listLessons({ scope: "global" });
      assert.equal(globOnly.length, 1);

      // Delete
      const del = store.deleteLesson({ lessonId: promoted.lesson.id });
      assert.equal(del.deleted, true);

      // Harness 2.0: contextual routing, forbidDiffRegex, blockedCount ROI, and AGENTS.md sync
      fs.writeFileSync(path.join(projectDir, "package.json"), '{"name":"demo"}\n', "utf8");
      const cssRule = store.recordLesson({
        scope: "project",
        cwd: projectDir,
        category: "style",
        rule: "Never use inline console.log or legacyApi in frontend UI components",
        trigger: "Editing React/CSS UI files",
        severity: "medium",
        tags: ["ui", "frontend", "javascript"],
        guard: { forbidDiffRegex: "\\blegacyApi\\b", forbidPaths: ["ui/legacy"] },
      });
      store.recordLesson({
        scope: "project",
        cwd: projectDir,
        category: "architecture",
        rule: "Always run alembic migrations in dry-run mode first",
        trigger: "Database schema migrations",
        severity: "medium",
        tags: ["database", "alembic", "python"],
      });

      const routed = store.compileForSession(projectDir, {
        maxRules: 1,
        allowedPaths: ["ui/src"],
        prompt: "Fix frontend button styling",
      });
      assert.equal(routed.selectedLessons[0].id, cssRule.lesson.id);
      assert.equal(routed.runtimeGuards.forbidDiffGuards.length, 1);
      assert.equal(routed.runtimeGuards.forbidDiffGuards[0].pattern, "\\blegacyApi\\b");

      // Record guard hit & verify ROI
      const hit = store.recordGuardHit({ lessonId: cssRule.lesson.id, cwd: projectDir });
      assert.equal(hit.updated, true);
      assert.equal(hit.blockedCount, 1);
      const roi = store.getRoiSummary({ cwd: projectDir });
      assert.equal(roi.totalBlocked, 1);

      // Sync to AGENTS.md idempotently preserving user content
      const agentsPath = path.join(projectDir, "AGENTS.md");
      fs.writeFileSync(agentsPath, "# Custom Repo Guide\nKeep this section.\n", "utf8");
      const sync1 = store.syncToAgentsMd({ cwd: projectDir });
      assert.ok(sync1.syncedCount >= 2);
      const content1 = fs.readFileSync(agentsPath, "utf8");
      assert.match(content1, /Keep this section\./);
      assert.match(content1, /<!-- codex-supervisor:start -->/);
      assert.match(content1, /legacyApi/);

      // Re-syncing replaces the managed block in place (no duplicate markers!)
      store.syncToAgentsMd({ cwd: projectDir });
      const content2 = fs.readFileSync(agentsPath, "utf8");
      assert.equal((content2.match(/<!-- codex-supervisor:start -->/g) || []).length, 1);
    } finally {
      tmp.cleanup();
    }
  });
});

describe("SupervisorService + Harness + Quiet Stall & Context Pressure Integration", () => {
  it("injects harness into developerInstructions, enforces hard runtime guards, hot-patches running sessions, captures candidates, and detects stalls & context pressure", async () => {
    const tmp = makeTempWorkspace();
    const globalPath = path.join(tmp.dir, "global-harness.json");
    const repoDir = path.join(tmp.dir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });

    try {
      const client = new MockCodexClient();
      const svc = new SupervisorService({
        client,
        globalHarnessPath: globalPath,
        defaultHeartbeatSec: 180,
        defaultStallSec: 1,
      });

      // Pre-seed a project lesson BEFORE starting Codex session
      const seeded = await svc.recordHarnessLesson({
        scope: "project",
        cwd: repoDir,
        category: "command",
        mistake: "Ran bare pytest without uv",
        rule: "Always use uv run pytest instead of bare pytest",
        severity: "high",
        guard: { blockCommandRegex: "^pytest\\b", forbidPaths: ["legacy/"] },
      });
      assert.equal(seeded.action, "created");

      // Start session -> should auto-inject harness into developerInstructions AND arm runtime guards
      const session = await svc.startSession({
        cwd: repoDir,
        mode: "balanced",
        heartbeatSec: 5,
        stallSec: 1,
      });
      assert.equal(session.harnessApplied.lessonCount, 1);
      assert.equal(session.harnessApplied.commandGuardCount, 1);
      assert.equal(session.harnessApplied.forbidPathGuardCount, 1);

      const startReq = client.requests.find((r) => r.method === "thread/start");
      assert.match(
        startReq.params.developerInstructions,
        /Always use uv run pytest instead of bare pytest/,
      );

      const threadId = session.threadId;
      await svc.dispatch({ threadId, prompt: "Run tests" });

      // 1. Bare `pytest` would normally look like a safe command,
      //    but our learned harness guard MUST intercept and pause Codex!
      client.emit("serverRequest", {
        id: 501,
        method: "item/commandExecution/requestApproval",
        params: { threadId, turnId: "turn_2", itemId: "cmd_1", command: "pytest -q", cwd: repoDir },
      });
      assert.equal(client.serverResponses.length, 0); // NOT auto-approved!

      const dBlocked = await svc.watch({ threadId, waitSeconds: 2 });
      assert.equal(dBlocked.wakeReason, "approval_required");
      assert.ok(
        dBlocked.pendingRequests[0].riskReasons.some((r) =>
          r.startsWith("harness_guard:"),
        ),
      );

      // Decline with steerAfter -> records BOTH approval_declined & supervisor_steered signals
      await svc.respond({
        requestId: dBlocked.pendingRequests[0].requestId,
        decision: "decline",
        steerAfter: "Use uv run pytest instead.",
      });

      // 2. Hot-patch a new forbidden path guard onto the ALREADY-RUNNING session
      const hot = await svc.recordHarnessLesson({
        scope: "project",
        threadId,
        category: "scope",
        rule: "Do not modify generated/schema.ts",
        severity: "high",
        guard: { forbidPaths: ["generated/schema.ts"] },
      });
      assert.ok(hot.hotUpdatedThreads.includes(threadId));

      client.emit("notification", {
        method: "turn/diff/updated",
        params: {
          threadId,
          turnId: "turn_2",
          diff: "diff --git a/generated/schema.ts b/generated/schema.ts\n+++ b/generated/schema.ts\n+x\n",
        },
      });
      const dScope = await svc.watch({ threadId, waitSeconds: 2 });
      assert.equal(dScope.wakeReason, "anomaly");
      assert.equal(dScope.anomalies[0].anomalyType, "scope_violation");

      // 3. Context pressure at >= 85%
      client.emit("notification", {
        method: "thread/tokenUsage/updated",
        params: {
          threadId,
          turnId: "turn_2",
          tokenUsage: {
            modelContextWindow: 200000,
            last: { inputTokens: 170000, cachedInputTokens: 0, outputTokens: 6000, reasoningOutputTokens: 0, totalTokens: 176000 },
            total: { inputTokens: 170000, cachedInputTokens: 0, outputTokens: 6000, reasoningOutputTokens: 0, totalTokens: 176000 },
          },
        },
      });
      const dCtx = await svc.watch({ threadId, waitSeconds: 2 });
      assert.equal(dCtx.wakeReason, "anomaly");
      assert.equal(dCtx.anomalies[0].anomalyType, "context_pressure");
      assert.equal(dCtx.activitySummary.contextUsage.fillPercent, 88);

      // 4. Stall detection (stallSec=1 triggers BEFORE 5s heartbeatSec!)
      const dStall = await svc.watch({ threadId, waitSeconds: 5 });
      assert.equal(dStall.wakeReason, "anomaly");
      assert.equal(dStall.anomalies[0].anomalyType, "stall_detected");

      // 5. P1-9: Runtime guards compile from ALL enabled lessons even when maxRules=1 trims prompt text,
      //    and unsafe catastrophic-backtracking ReDoS regexes are rejected at record time!
      await svc.recordHarnessLesson({
        scope: "project",
        cwd: repoDir,
        category: "command",
        rule: "Never run bare docker compose down -v",
        severity: "low",
        guard: { blockCommandRegex: "docker\\s+compose\\s+down\\s+-v" },
      });
      const compiledTight = svc.harness.compileForSession(repoDir, {
        maxRules: 1,
        maxChars: 200,
      });
      assert.equal(compiledTight.selectedLessons.length, 1);
      assert.ok(
        compiledTight.runtimeGuards.commandGuards.length >= 2,
        "All enabled runtime guards must remain active regardless of prompt maxRules budget",
      );
      await assert.rejects(
        () =>
          svc.recordHarnessLesson({
            scope: "project",
            cwd: repoDir,
            category: "command",
            rule: "Bad nested quantifier",
            guard: { blockCommandRegex: "(a+)+$" },
          }),
        /Unsafe regex guard pattern/i,
      );

      // 5. Turn completes -> learningSummary prompts extracting candidates
      client.emit("notification", {
        method: "turn/completed",
        params: {
          threadId,
          turn: { id: "turn_2", status: "completed", items: [] },
        },
      });
      const dDone = await svc.watch({ threadId, waitSeconds: 2 });
      assert.equal(dDone.wakeReason, "turn_completed");
      assert.equal(dDone.learningSummary.suggestRecordLesson, true);
      assert.ok(dDone.learningSummary.failureSignalCount >= 3);

      // 6. Extract candidates via codex_harness_manage
      const cands = await svc.manageHarness({ action: "candidates", threadId });
      assert.ok(cands.candidates.length >= 3);

      // 7. Priority 4 regression: disabling/enabling/deleting a harness lesson MUST hot-refresh
      //    runtime guards on the currently running session immediately!
      const disRes = await svc.manageHarness({
        action: "disable",
        lessonId: seeded.lesson.id,
        threadId,
      });
      assert.equal(disRes.updated, true);
      assert.ok(disRes.hotUpdatedThreads.includes(threadId));

      // Now bare `pytest -q` MUST auto-approve immediately (guard removed from active monitor!)
      const respBeforeDisableCheck = client.serverResponses.length;
      client.emit("serverRequest", {
        id: 502,
        method: "item/commandExecution/requestApproval",
        params: { threadId, turnId: "turn_2", itemId: "cmd_after_disable", command: "pytest -q", cwd: repoDir },
      });
      assert.equal(client.serverResponses.length, respBeforeDisableCheck + 1);
      assert.deepEqual(client.serverResponses.at(-1), {
        id: 502,
        result: { decision: "accept" },
      });

      // Re-enable -> MUST block `pytest -q` again immediately!
      const enRes = await svc.manageHarness({
        action: "enable",
        lessonId: seeded.lesson.id,
        threadId,
      });
      assert.ok(enRes.hotUpdatedThreads.includes(threadId));
      client.emit("serverRequest", {
        id: 503,
        method: "item/commandExecution/requestApproval",
        params: { threadId, turnId: "turn_2", itemId: "cmd_after_enable", command: "pytest -q", cwd: repoDir },
      });
      assert.equal(client.serverResponses.length, respBeforeDisableCheck + 1); // gated again!

      // Delete -> MUST hot-refresh and auto-approve again immediately!
      const delRes = await svc.manageHarness({
        action: "delete",
        lessonId: seeded.lesson.id,
        threadId,
      });
      assert.equal(delRes.deleted, true);
      assert.ok(delRes.hotUpdatedThreads.includes(threadId));
      client.emit("serverRequest", {
        id: 504,
        method: "item/commandExecution/requestApproval",
        params: { threadId, turnId: "turn_2", itemId: "cmd_after_delete", command: "pytest -q", cwd: repoDir },
      });
      assert.equal(client.serverResponses.length, respBeforeDisableCheck + 2);
      assert.deepEqual(client.serverResponses.at(-1), {
        id: 504,
        result: { decision: "accept" },
      });
    } finally {
      tmp.cleanup();
    }
  });
});

it("normalizes stored counters and surfaces corrupt stores", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-count-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "store");
  fs.writeFileSync(file, JSON.stringify({ lessons: ["<img>", -1, "4.8", "Infinity"].map(blockedCount => ({ blockedCount })) }));
  assert.deepEqual(readHarnessFile(file).lessons.map(l => l.blockedCount), [0, 0, 4, 0]);
  fs.writeFileSync(file, "{");
  assert.throws(() => readHarnessFile(file), SyntaxError);
});
