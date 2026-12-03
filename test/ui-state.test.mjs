import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  cleanCommandSummary,
  renderSafeMarkdown,
  splitUnifiedDiffByFile,
} from "../ui/src/formatters.mjs";
import {
  acceptSnapshot,
  beginThreadSwitch,
  commitThreadRedirect,
  createMonitorUiState,
  getActionTarget,
  isSectionExpanded,
  toggleSectionExpanded,
} from "../ui/src/snapshot-state.mjs";

function makeSnapshot(threadId, turnId, threads) {
  return {
    selectedThreadId: threadId,
    threads,
    selected: {
      threadId,
      turnId,
      name: `Thread ${threadId}`,
      turnStatus: "inProgress",
    },
  };
}

describe("Codex Live UI selection & stale-snapshot guard (Priority 1)", () => {
  it("drops late snapshots from thread A after switching to thread B and locks actions until B arrives", () => {
    const threads = [
      { id: "thr_A", name: "A" },
      { id: "thr_B", name: "B" },
    ];
    const state = createMonitorUiState();

    // 1. Initial load on thread A
    const initEpoch = state.selectionEpoch;
    const r0 = acceptSnapshot(state, makeSnapshot("thr_A", "turn_A1", threads), {
      epoch: initEpoch,
    });
    assert.equal(r0.accepted, true);
    assert.deepEqual(getActionTarget(state), {
      ready: true,
      threadId: "thr_A",
      turnId: "turn_A1",
    });

    // 2. Poll for A is started (captures epoch 0), then user clicks B before A returns
    const pollAEpoch = state.selectionEpoch;
    const switched = beginThreadSwitch(state, "thr_B");
    assert.equal(switched, true);
    assert.equal(state.switching, true);

    // Actions MUST be disabled immediately while switching to B (never point at A or stale turn!)
    assert.equal(getActionTarget(state).ready, false);

    // 3. Late response for A arrives -> MUST be discarded!
    const lateA = acceptSnapshot(
      state,
      makeSnapshot("thr_A", "turn_A2", threads),
      { epoch: pollAEpoch, requestedThreadId: "thr_A" },
    );
    assert.equal(lateA.accepted, false);
    assert.equal(lateA.reason, "stale_epoch");
    assert.equal(state.displayedThreadId, "thr_A"); // view did not corrupt state
    assert.equal(getActionTarget(state).ready, false); // buttons stay locked!

    // 4. Even a mismatched snapshot claiming current epoch for A MUST be dropped while waiting for B
    const wrongThread = acceptSnapshot(
      state,
      makeSnapshot("thr_A", "turn_A2", threads),
      { epoch: state.selectionEpoch, requestedThreadId: "thr_B" },
    );
    assert.equal(wrongThread.accepted, false);
    assert.equal(getActionTarget(state).ready, false);

    // 5. Snapshot for B finally arrives -> accepted and actions bind strictly to (B, turn_B1)
    const freshB = acceptSnapshot(
      state,
      makeSnapshot("thr_B", "turn_B1", threads),
      { epoch: state.selectionEpoch, requestedThreadId: "thr_B" },
    );
    assert.equal(freshB.accepted, true);
    assert.equal(state.switching, false);
    assert.deepEqual(getActionTarget(state), {
      ready: true,
      threadId: "thr_B",
      turnId: "turn_B1",
    });
  });

  it("persists accordion collapse/expand overrides and formats shell commands, tables, file links, and per-file diffs safely", () => {
    const state = createMonitorUiState();
    assert.equal(isSectionExpanded(state, "cmd:1", false), false);
    toggleSectionExpanded(state, "cmd:1", false);
    assert.equal(isSectionExpanded(state, "cmd:1", false), true);

    assert.equal(
      cleanCommandSummary('/bin/zsh -lc "nl -ba ui/src/monitor.js | sed -n \'1,20p\'"'),
      "nl -ba ui/src/monitor.js | sed -n '1,20p'",
    );

    const md = [
      "看完了 `fkpt` 代码，**<script>alert(1)</script>重点如下**：",
      "",
      "| 优先级 | 问题 | 链接 |",
      "|---|---|---|",
      "| 1 | 面板切线程 | [monitor.js](/Users/test/ui/src/monitor.js:371) |",
    ].join("\n");
    const html = renderSafeMarkdown(md);
    assert.ok(!html.includes("<script>"), "Must escape raw HTML tags");
    assert.match(html, /<table class="md-table">/);
    assert.match(html, /data-open-file="\/Users\/test\/ui\/src\/monitor\.js"/);

    const diff = [
      "diff --git a/a.js b/a.js",
      "+++ b/a.js",
      "+const a = 1;",
      "diff --git a/b.js b/b.js",
      "+++ b/b.js",
      "-const b = 2;",
      "+const b = 3;",
    ].join("\n");
    const sections = splitUnifiedDiffByFile(diff);
    assert.equal(sections.length, 2);
    assert.equal(sections[0].file, "a.js");
    assert.equal(sections[0].added, 1);
    assert.equal(sections[1].file, "b.js");
    assert.equal(sections[1].added, 1);
    assert.equal(sections[1].removed, 1);
  });

  it("commits thread redirect cleanly on create_session / fork and invalidates stale polls for the old thread", () => {
    const oldThreads = [{ id: "thr_desk", name: "Desktop" }];
    const newThreads = [
      { id: "thr_forked", name: "Desktop (fork)" },
      { id: "thr_desk", name: "Desktop" },
    ];
    const state = createMonitorUiState();

    // Load locked Desktop thread first
    acceptSnapshot(state, makeSnapshot("thr_desk", "turn_0", oldThreads), {
      epoch: state.selectionEpoch,
    });
    const oldEpoch = state.selectionEpoch;

    // Fork returns thr_forked with a fresh snapshot
    const redirected = commitThreadRedirect(
      state,
      "thr_forked",
      makeSnapshot("thr_forked", "turn_fork_1", newThreads),
      { epoch: oldEpoch },
    );
    assert.equal(redirected.accepted, true);
    assert.equal(state.selectedThreadId, "thr_forked");
    assert.deepEqual(getActionTarget(state), {
      ready: true,
      threadId: "thr_forked",
      turnId: "turn_fork_1",
    });

    // Late poll from oldEpoch for thr_desk MUST be dropped!
    const lateOld = acceptSnapshot(
      state,
      makeSnapshot("thr_desk", "turn_0", newThreads),
      { epoch: oldEpoch, requestedThreadId: "thr_desk" },
    );
    assert.equal(lateOld.accepted, false);
    assert.equal(lateOld.reason, "stale_epoch");
    assert.equal(state.displayedThreadId, "thr_forked");
  });

  it("rehydrates cached diff text cleanly when incremental snapshot returns diffUnchanged=true", () => {
    const threads = [{ id: "thr_1", name: "One" }];
    const state = createMonitorUiState();

    acceptSnapshot(
      state,
      {
        selectedThreadId: "thr_1",
        threads,
        selected: {
          threadId: "thr_1",
          turnId: "t1",
          diffHash: "abc123",
          diffUnchanged: false,
          diff: "diff --git a/x.js b/x.js\n+++ b/x.js\n+hello\n",
        },
      },
      { epoch: state.selectionEpoch },
    );
    assert.equal(state.cachedDiffHash, "abc123");

    acceptSnapshot(
      state,
      {
        selectedThreadId: "thr_1",
        threads,
        selected: {
          threadId: "thr_1",
          turnId: "t1",
          diffHash: "abc123",
          diffUnchanged: true,
          diff: "",
        },
      },
      { epoch: state.selectionEpoch },
    );
    assert.match(state.snapshot.selected.diff, /\+hello/);
  });
});
