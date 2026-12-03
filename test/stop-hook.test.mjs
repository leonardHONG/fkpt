import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildSessionStartHookOutput,
  CODEX_LIVE_SIDECAR_LINK,
} from "../scripts/session-start-hook.mjs";
import { evaluateStopHookInput } from "../scripts/stop-hook.mjs";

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
  it("injects a zero-token user_markdown sidecar pill pointing to codex-supervisor/live", () => {
    const out = buildSessionStartHookOutput();
    assert.equal(Array.isArray(out.injectSteps), true);
    assert.equal(out.injectSteps.length, 1);
    const step = out.injectSteps[0].systemMessage;
    assert.equal(step.systemMessage, "");
    assert.equal(step.metadata.user_markdown, CODEX_LIVE_SIDECAR_LINK);
    assert.equal(
      step.metadata.user_markdown,
      "[Codex Live](sidecar://codex-supervisor/live/)",
    );
    assert.equal(/\p{Extended_Pictographic}/u.test(step.metadata.user_markdown), false);
  });
});
