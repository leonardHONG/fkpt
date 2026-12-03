import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  buildSessionStartBanner,
  buildSessionStartHookOutput,
  CODEX_LIVE_SIDECAR_LINK,
} from "../scripts/session-start-hook.mjs";
import {
  evaluateStopHookInput,
  readAggregatedRuntimeState,
} from "../scripts/stop-hook.mjs";

describe("Antigravity Stop Hook (scripts/stop-hook.mjs)", () => {
  const sampleState = {
    pid: process.pid,
    updatedAt: Date.now(),
    sessions: [
      {
        threadId: "thr_active_1",
        cwd: "/repo/project-a",
        turnStatus: "inProgress",
        pendingCount: 0,
        suggestRecordLesson: false,
      },
      {
        threadId: "thr_pending_2",
        cwd: "/repo/project-a",
        turnStatus: "inProgress",
        pendingCount: 1,
        suggestRecordLesson: false,
      },
      {
        threadId: "thr_learn_3",
        cwd: "/repo/project-a",
        turnStatus: "completed",
        pendingCount: 0,
        suggestRecordLesson: true,
      },
    ],
  };

  it("never loops when continuationActive=true or user canceled", () => {
    assert.deepEqual(
      evaluateStopHookInput(
        { continuationActive: true, terminationReason: "NO_TOOL_CALL" },
        sampleState,
        { transcriptText: "thr_active_1" },
      ),
      {},
    );
    assert.deepEqual(
      evaluateStopHookInput(
        { continuationActive: false, terminationReason: "USER_CANCELED" },
        sampleState,
        { transcriptText: "thr_active_1" },
      ),
      {},
    );
  });

  it("isolates strictly to conversations that actually own the Codex thread (zero cross-window nag)", () => {
    // Conversation B in the same workspace never touched thr_active_1
    const resOtherConv = evaluateStopHookInput(
      {
        continuationActive: false,
        terminationReason: "NO_TOOL_CALL",
        workspacePaths: ["/repo/project-a"],
      },
      sampleState,
      { transcriptText: "Just asking a quick unrelated question about git." },
    );
    assert.deepEqual(resOtherConv, {});

    // Dead server PID never fires stale reminders
    const resDeadPid = evaluateStopHookInput(
      {
        continuationActive: false,
        terminationReason: "NO_TOOL_CALL",
        workspacePaths: ["/repo/project-a"],
      },
      { ...sampleState, pid: 9999999 },
      { checkPid: () => false, transcriptText: "thr_active_1" },
    );
    assert.deepEqual(resDeadPid, {});
  });

  it("reminds the owning conversation about running threads, pending approvals, and unrecorded lessons", () => {
    const res = evaluateStopHookInput(
      {
        continuationActive: false,
        terminationReason: "NO_TOOL_CALL",
        workspacePaths: ["/repo/project-a"],
      },
      sampleState,
      {
        transcriptText: "codex_dispatch thr_active_1 thr_pending_2 thr_learn_3",
      },
    );
    assert.equal(res.decision, "continue");
    assert.match(res.reason, /thr_pending_2/);
    assert.match(res.reason, /thr_active_1/);
    assert.match(res.reason, /thr_learn_3/);
  });
});

describe("Antigravity SessionStart Hook (scripts/session-start-hook.mjs)", () => {
  it("injects a prominent zero-token zero-emoji callout card with sidecar pill pointing to codex-supervisor/live", () => {
    const out = buildSessionStartHookOutput({ counts: null });
    assert.equal(Array.isArray(out.injectSteps), true);
    assert.equal(out.injectSteps.length, 1);
    const step = out.injectSteps[0].systemMessage;
    assert.equal(step.systemMessage, "");
    assert.match(step.metadata.user_markdown, /^> \[!TIP\]/);
    assert.ok(step.metadata.user_markdown.includes(CODEX_LIVE_SIDECAR_LINK));
    assert.ok(step.metadata.user_markdown.includes("sidecar://codex-supervisor/live/"));
    assert.equal(/\p{Extended_Pictographic}/u.test(step.metadata.user_markdown), false);

    // Elevates to IMPORTANT callout with live counts when Codex sessions are running/pending
    const liveBanner = buildSessionStartBanner({ total: 2, running: 2, pending: 1 });
    assert.match(liveBanner, /^> \[!IMPORTANT\]/);
    assert.match(liveBanner, /2 个任务运行中/);
    assert.match(liveBanner, /1 个待审批/);
    assert.equal(/\p{Extended_Pictographic}/u.test(liveBanner), false);
  });

  it("P1-1: aggregates sessions across multiple alive per-PID runtime files and prunes dead PIDs", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codex-sup-rt-"));
    try {
      const f1 = path.join(tmp, "pid-101.json");
      const f2 = path.join(tmp, "pid-202.json");
      const fDead = path.join(tmp, "pid-999999.json");
      fs.writeFileSync(
        f1,
        JSON.stringify({
          pid: 101,
          updatedAt: 1000,
          sessions: [{ threadId: "thr_win_A", turnStatus: "inProgress", pendingCount: 0, updatedAt: 1000 }],
        }),
      );
      fs.writeFileSync(
        f2,
        JSON.stringify({
          pid: 202,
          updatedAt: 2000,
          sessions: [{ threadId: "thr_win_B", turnStatus: "inProgress", pendingCount: 1, updatedAt: 2000 }],
        }),
      );
      fs.writeFileSync(
        fDead,
        JSON.stringify({
          pid: 999999,
          updatedAt: 500,
          sessions: [{ threadId: "thr_stale", turnStatus: "inProgress", pendingCount: 1, updatedAt: 500 }],
        }),
      );

      const agg = readAggregatedRuntimeState({
        runtimeDir: tmp,
        legacyFilePath: null,
        checkPid: (pid) => pid === 101 || pid === 202,
      });
      assert.equal(agg.sessions.length, 2);
      assert.deepEqual(
        agg.sessions.map((s) => s.threadId).sort(),
        ["thr_win_A", "thr_win_B"],
      );
      assert.equal(fs.existsSync(fDead), false, "Dead PID runtime file should be pruned");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
