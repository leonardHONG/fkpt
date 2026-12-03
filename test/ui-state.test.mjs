import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  cleanCommandSummary,
  formatCommentLineRange,
  formatDiffCommentsPrompt,
  renderDiffStatBlocks,
  renderGitHubDiffTable,
  renderSafeMarkdown,
  splitUnifiedDiffByFile,
} from "../ui/src/formatters.mjs";
import {
  acceptSnapshot,
  acknowledgeDiffComments,
  beginThreadSwitch,
  clusterThreadsByProject,
  commitThreadRedirect,
  createMonitorUiState,
  getActionTarget,
  isSectionExpanded,
  normalizeProjectGroupKey,
  toggleSectionExpanded,
} from "../ui/src/snapshot-state.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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

    // P1-12 regression: switching to Commands/Harness (`includeDiff: false` -> `diff: null`)
    // MUST NOT wipe `cachedDiffText`, so switching back to Diff (`diffUnchanged: true`) keeps `+hello`!
    acceptSnapshot(
      state,
      {
        selectedThreadId: "thr_1",
        threads,
        selected: {
          threadId: "thr_1",
          turnId: "t1",
          diffHash: "abc123",
          diffIncluded: false,
          diffUnchanged: false,
          diff: null,
        },
      },
      { epoch: state.selectionEpoch },
    );
    assert.match(state.cachedDiffText, /\+hello/);
    assert.match(state.snapshot.selected.diff, /\+hello/);

    acceptSnapshot(
      state,
      {
        selectedThreadId: "thr_1",
        threads,
        selected: {
          threadId: "thr_1",
          turnId: "t1",
          diffHash: "abc123",
          diffIncluded: true,
          diffUnchanged: true,
          diff: "",
        },
      },
      { epoch: state.selectionEpoch },
    );
    assert.match(state.snapshot.selected.diff, /\+hello/);
  });

  it("clusters threads by project, rolls up worktrees, nests same-project forks, disambiguates duplicate folder names, and filters cleanly", () => {
    assert.equal(
      normalizeProjectGroupKey("/work/alpha/.codex-supervisor/worktrees/feat-auth"),
      "/work/alpha",
    );
    assert.equal(normalizeProjectGroupKey(""), "__other__");

    const threads = [
      {
        id: "t_root",
        name: "Alpha Main",
        cwd: "/team-a/app",
        status: "idle",
        supervised: true,
        updatedAt: 100,
      },
      {
        id: "t_wt",
        name: "Alpha Worktree",
        cwd: "/team-a/app/.codex-supervisor/worktrees/fix-1",
        status: "inProgress",
        supervised: true,
        updatedAt: 200,
      },
      {
        id: "t_fork",
        name: "Alpha Fork",
        cwd: "/team-a/app",
        forkedFromId: "t_root",
        status: "completed",
        supervised: true,
        updatedAt: 150,
      },
      {
        id: "t_other",
        name: "Team B App",
        cwd: "/team-b/app",
        status: "idle",
        desktopOwned: true,
        updatedAt: 300,
      },
    ];

    const groups = clusterThreadsByProject(threads);
    assert.equal(groups.length, 2);
    // Group with running thread sorts first
    assert.equal(groups[0].key, "/team-a/app");
    // Duplicate basename "app" disambiguated with parent folder
    assert.equal(groups[0].label, "team-a/app");
    assert.equal(groups[1].label, "team-b/app");
    // Worktree rolled into /team-a/app and fork child positioned directly beneath parent
    assert.deepEqual(
      groups[0].threads.map((t) => [t.id, t._isForkChild]),
      [
        ["t_root", false],
        ["t_fork", true],
        ["t_wt", false],
      ],
    );

    // Filter tests
    assert.equal(
      clusterThreadsByProject(threads, { filter: "running" })[0].threads.length,
      1,
    );
    assert.equal(
      clusterThreadsByProject(threads, { filter: "desktop" })[0].key,
      "/team-b/app",
    );
    assert.equal(
      clusterThreadsByProject(threads, { query: "worktree" })[0].threads[0].id,
      "t_wt",
    );
  });

  it("renders GitHub-style red/green diff tables with line numbers, word marks, stat blocks, and XSS escaping", () => {
    const diff = [
      "diff --git a/src/auth.js b/src/auth.js",
      "--- a/src/auth.js",
      "+++ b/src/auth.js",
      "@@ -10,3 +10,3 @@",
      " const ok = true;",
      "-const token = oldFn(<script>x</script>);",
      "+const token = newFn(safeVal);",
      " return token;",
      "diff --git a/src/new.js b/src/new.js",
      "--- /dev/null",
      "+++ b/src/new.js",
      "@@ -0,0 +1,2 @@",
      "+export const a = 1;",
      "+export const b = 2;",
    ].join("\n");
    const sections = splitUnifiedDiffByFile(diff);
    assert.equal(sections.length, 2);
    assert.equal(sections[0].status, "modified");
    assert.equal(sections[1].status, "added");
    assert.equal(sections[1].added, 2);

    const html = renderGitHubDiffTable(sections[0].lines);
    assert.match(html, /class="gh-diff-table"/);
    assert.match(html, /class="gh-row gh-hunk"/);
    assert.match(html, /class="gh-row gh-del"/);
    assert.match(html, /class="gh-row gh-add"/);
    assert.match(html, /class="gh-mark-del"/);
    assert.match(html, /class="gh-mark-add"/);
    assert.ok(!html.includes("<script>"), "Must escape raw HTML inside diff lines");
    assert.match(html, />11</, "Must compute line numbers from @@ hunk header");

    const bars = renderDiffStatBlocks(3, 2);
    assert.match(bars, /gh-blk add/);
    assert.match(bars, /gh-blk del/);

    // Inline PR review comments + active editor rendering + structured prompt formatting
    const comments = [
      {
        id: "cmt_1",
        file: "src/auth.js",
        line: 11,
        side: "add",
        code: "const token = newFn(safeVal);",
        body: "请补充 safeVal 为空时的兜底处理",
      },
    ];
    const htmlWithCmt = renderGitHubDiffTable(sections[0].lines, {
      file: "src/auth.js",
      comments,
      activeAnchor: { file: "src/auth.js", line: 11, side: "del", code: "const token = oldFn();" },
      draftText: "保留旧回退逻辑",
    });
    assert.match(htmlWithCmt, /gh-add-cmt-btn/);
    assert.match(htmlWithCmt, /gh-cmt-card/);
    assert.match(htmlWithCmt, /请补充 safeVal 为空时的兜底处理/);
    assert.match(htmlWithCmt, /id="diff-comment-input"/);
    assert.match(htmlWithCmt, /发给 Antigravity/);
    assert.match(htmlWithCmt, /发给 Codex/);

    const codexPrompt = formatDiffCommentsPrompt(comments, { target: "codex" });
    assert.match(codexPrompt, /src\/auth\.js:11/);
    assert.match(codexPrompt, /新增行/);
    assert.match(codexPrompt, /请补充 safeVal 为空时的兜底处理/);

    const agyPrompt = formatDiffCommentsPrompt(comments, {
      target: "antigravity",
      threadName: "Auth Fix",
      cwd: "/repo",
    });
    assert.match(agyPrompt, /Codex Live/);
    assert.match(agyPrompt, /Auth Fix/);
    assert.match(agyPrompt, /src\/auth\.js:11/);
  });

  it("strips phantom trailing empty lines, isolates duplicate file sections, and renders multi-line diff comment ranges", () => {
    assert.equal(formatCommentLineRange({ startLine: 10, endLine: 10 }), "L10");
    assert.equal(formatCommentLineRange({ startLine: 14, endLine: 10 }), "L10-L14");
    assert.equal(formatCommentLineRange({ line: 0 }), "");

    const diffWithTrailingNl = [
      "diff --git a/src/dup.js b/src/dup.js",
      "--- /dev/null",
      "+++ b/src/dup.js",
      "@@ -0,0 +1,3 @@",
      "+const a = 1;",
      "+const b = 2;",
      "+const c = 3;",
      "",
      "diff --git a/src/dup.js b/src/dup.js",
      "--- a/src/dup.js",
      "+++ b/src/dup.js",
      "@@ -1,3 +1,3 @@",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 20;",
      " const c = 3;",
      "",
    ].join("\n");

    const sections = splitUnifiedDiffByFile(diffWithTrailingNl);
    assert.equal(sections.length, 2);
    assert.equal(sections[0].file, "src/dup.js");
    assert.equal(sections[1].file, "src/dup.js");

    // Trailing empty line must NOT become a 4th phantom clickable row in section 0
    const sec0Html = renderGitHubDiffTable(sections[0].lines, {
      file: "src/dup.js",
      sectionIndex: 0,
      comments: [
        {
          id: "c_sec1",
          sectionIndex: 1,
          file: "src/dup.js",
          startRowIdx: 1,
          endRowIdx: 2,
          rowCount: 2,
          startLine: 2,
          endLine: 2,
          line: 2,
          side: "range",
          code: "- const b = 2;\n+ const b = 20;",
          body: "只应出现在第 2 个 section",
        },
      ],
      activeAnchor: {
        sectionIndex: 1,
        file: "src/dup.js",
        startRowIdx: 0,
        endRowIdx: 2,
        rowCount: 3,
        startLine: 1,
        endLine: 2,
        line: 2,
        side: "range",
        code: "const a = 1;\n- const b = 2;\n+ const b = 20;",
      },
      draftText: "草稿不该串到第 1 个 section",
    });
    const sec0Rows = sec0Html.match(/data-diff-row="\d+"/g) || [];
    assert.equal(sec0Rows.length, 3, "Must strip trailing empty line artifact");
    assert.ok(!sec0Html.includes("gh-cmt-card"), "Section 1 comment must not leak into Section 0");
    assert.ok(!sec0Html.includes("diff-comment-input"), "Section 1 editor must not leak into Section 0");

    // Section 1 gets multi-row range highlight (3 rows) and renders editor once with range label
    const sec1Html = renderGitHubDiffTable(sections[1].lines, {
      file: "src/dup.js",
      sectionIndex: 1,
      comments: [
        {
          id: "c_sec1",
          sectionIndex: 1,
          file: "src/dup.js",
          startRowIdx: 1,
          endRowIdx: 2,
          rowCount: 2,
          startLine: 2,
          endLine: 2,
          line: 2,
          side: "range",
          code: "- const b = 2;\n+ const b = 20;",
          body: "只应出现在第 2 个 section",
        },
      ],
      activeAnchor: {
        sectionIndex: 1,
        file: "src/dup.js",
        startRowIdx: 0,
        endRowIdx: 2,
        rowCount: 3,
        startLine: 1,
        endLine: 2,
        line: 2,
        side: "range",
        code: "const a = 1;\n- const b = 2;\n+ const b = 20;",
      },
      draftText: "请把 20 抽成常量",
    });
    const highlighted = sec1Html.match(/is-cmt-target/g) || [];
    assert.equal(highlighted.length, 3, "All 3 rows in selected range must be highlighted");
    const editors = sec1Html.match(/id="diff-comment-input"/g) || [];
    assert.equal(editors.length, 1, "Editor must render exactly once below range end");
    assert.match(sec1Html, /L1-L2 \(已选 3 行\)/);
    assert.match(sec1Html, /L2 \(2 行\)/);

    const multiPrompt = formatDiffCommentsPrompt(
      [
        {
          file: "src/dup.js",
          startLine: 1,
          endLine: 3,
          rowCount: 3,
          side: "range",
          code: "const a = 1;\n- const b = 2;\n+ const b = 20;",
          body: "把常量提取到文件顶部",
        },
        {
          file: "src/dup.js",
          startLine: 2,
          endLine: 2,
          rowCount: 2,
          side: "range",
          code: "- const b = 2;\n+ const b = 20;",
          body: "检查边界值",
        },
      ],
      { target: "codex" },
    );
    assert.match(multiPrompt, /src\/dup\.js:1-3/);
    assert.match(multiPrompt, /共 3 行/);
    assert.match(multiPrompt, /src\/dup\.js:2`（共 2 行）/);
    assert.match(multiPrompt, /```\n- const b = 2;\n\+ const b = 20;\n```/);
  });

  it("enforces strict ZERO emoji across all frontend UI source files", () => {
    const uiDir = path.resolve(__dirname, "..", "ui", "src");
    const files = [
      "monitor.js",
      "formatters.mjs",
      "icons.mjs",
      "monitor.css",
      "host-bridge.mjs",
      "snapshot-state.mjs",
    ];
    const emojiRe = /\p{Extended_Pictographic}/gu;
    for (const file of files) {
      const content = fs.readFileSync(path.join(uiDir, file), "utf8");
      const matches = content.match(emojiRe) || [];
      assert.deepEqual(
        matches,
        [],
        `Frontend file ui/src/${file} must contain ZERO emoji, found: ${matches.join(", ")}`,
      );
    }
  });
});

it("decodes quoted UTF-8 paths and binds comments to the displayed diff revision", () => {
  const diff = 'diff --git "a/\\346\\226\\207" "b/\\346\\226\\207"\n@@ -4 +7 @@\n--- old\n+++ notes.txt';
  const [section] = splitUnifiedDiffByFile(diff);
  assert.equal(section.file, "文");
  assert.equal(section.added, 1);
  assert.equal(section.removed, 1);
  const html = renderGitHubDiffTable(section.lines, { file: "文", diffHash: "new", comments: [
    { file: "文", sectionIndex: 0, diffHash: "old", body: "misplaced" },
    { file: "other", sectionIndex: 0, diffHash: "new", body: "misplaced" },
  ] });
  assert.doesNotMatch(html, /misplaced/);
  assert.match(html, /data-old-line="4"/);
  assert.match(html, /data-new-line="7"/);
  assert.equal(formatCommentLineRange({ segments: [{ line: 1 }, { line: 90 }] }), "L1, L90");
});

it("rejects older sequence numbers within the selected epoch", () => {
  const state = createMonitorUiState();
  const snapshot = seq => ({ selected: { threadId: "t", seq }, threads: [{ id: "t" }] });
  assert.ok(acceptSnapshot(state, snapshot(4)).accepted);
  assert.equal(acceptSnapshot(state, snapshot(3)).reason, "stale_seq");
  assert.equal(state.snapshot.selected.seq, 4);
});

it("acknowledges only delivered comment IDs in the originating thread", () => {
  const state = createMonitorUiState();
  const sent = [{ id: "sent" }];
  state.diffCommentsByThread.set("a", [...sent, { id: "added-during-send" }]);
  state.activeDiffComment = { threadId: "b" };
  state.diffCommentDraft = "still typing";
  acknowledgeDiffComments(state, "a", sent);
  assert.deepEqual(state.diffCommentsByThread.get("a"), [{ id: "added-during-send" }]);
  assert.equal(state.diffCommentDraft, "still typing");
});
