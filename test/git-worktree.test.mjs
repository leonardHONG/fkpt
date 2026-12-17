import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  captureWorkspaceSnapshot,
  capturePathFingerprint,
  restoreWorkspaceSnapshot,
} from "../server/git-snapshot.mjs";
import {
  createWorktree,
  inspectWorktreeDiff,
  mergeWorktree,
  removeWorktree,
} from "../server/worktree.mjs";

function makeTempGitRepo(parent = os.tmpdir()) {
  const dir = fs.mkdtempSync(path.join(parent, "codex-sup-git-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test Bot"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  fs.writeFileSync(path.join(dir, ".gitignore"), ".env\n", "utf8");
  fs.writeFileSync(path.join(dir, "app.js"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

describe("Atomic Git Snapshot rollback (git-snapshot.mjs)", () => {
  if (process.platform === "darwin") {
    it("matches /tmp and /private/tmp without following in-repo symlinks", async t => {
      const repo = makeTempGitRepo("/tmp");
      t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
      const snapshot = await captureWorkspaceSnapshot(repo);
      assert.equal(snapshot.repoRoot, fs.realpathSync.native(repo));
      const file = path.join(repo, "app.js");
      fs.writeFileSync(file, "edited");
      const expected = capturePathFingerprint(snapshot, file);
      assert.equal(typeof expected, "string");
      fs.symlinkSync(".", path.join(repo, "alias"));
      assert.equal(capturePathFingerprint(snapshot, path.join(repo, "alias/app.js")), undefined);
      const result = await restoreWorkspaceSnapshot(snapshot, {
        touchedPaths: [file, fs.realpathSync.native(file)],
        expectedContents: new Map([[file, expected]]),
      });
      assert.deepEqual(result.restoredFiles, ["app.js"]);
      assert.equal(fs.readFileSync(file, "utf8"), "export const v = 1;\n");
    });
  }

  it("restores nested Unicode paths with core.autocrlf=true and leaves the index and other files alone", async t => {
    const repo = makeTempGitRepo();
    t.after(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 3 }));
    const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: "pipe" });
    git("config", "core.autocrlf", "true");
    const dir = path.join(repo, "源码 文件", "Sub");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "Hello.txt");
    const original = "用户草稿\r\n第二行\r\n";
    fs.writeFileSync(file, "已暂存\r\n");
    git("add", ".");
    const indexBefore = git("write-tree");
    fs.writeFileSync(file, original);
    const snapshot = await captureWorkspaceSnapshot(dir);
    assert.equal(snapshot.available, true, snapshot.reason);
    assert.equal(snapshot.cwd, fs.realpathSync.native(dir));
    assert.equal(snapshot.repoRoot, fs.realpathSync.native(repo));
    assert.equal(snapshot.cwdRel, "源码 文件/Sub");
    fs.writeFileSync(file, "changed\r\n");
    const added = path.join(dir, "new.txt");
    assert.equal(capturePathFingerprint(snapshot, path.join(dir, "missing~1.txt")), null);
    assert.equal(capturePathFingerprint(snapshot, added.split(path.sep).join("/")), null);
    fs.writeFileSync(added, "worker");
    const sibling = path.join(dir, "mine.txt");
    fs.writeFileSync(sibling, "mine");
    const expectedContents = new Map([file, added].map(abs => [abs, capturePathFingerprint(snapshot, abs)]));
    const touchedPaths = [process.platform === "win32" ? "hello.TXT" : "Hello.txt", added.split(path.sep).join("/")];
    const result = await restoreWorkspaceSnapshot(snapshot, { touchedPaths, expectedContents });
    assert.deepEqual(result.restoredFiles, ["源码 文件/Sub/Hello.txt"]);
    assert.deepEqual(result.removedNewFiles, ["源码 文件/Sub/new.txt"]);
    assert.equal(fs.readFileSync(file, "utf8"), original);
    assert.ok(!fs.existsSync(added));
    assert.equal(fs.readFileSync(sibling, "utf8"), "mine");
    assert.equal(git("write-tree"), indexBefore);
  });

  it("rejects rollback through a junction, into Git metadata, or outside the checkout", async t => {
    const repo = makeTempGitRepo();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "codex-sup-out-"));
    t.after(() => {
      for (const dir of [repo, outside]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    });
    const snap = await captureWorkspaceSnapshot(repo);
    const link = path.join(repo, "redirect");
    fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    const external = path.join(outside, "note");
    fs.writeFileSync(external, "keep");
    const paths = [external, path.join(link, "note"), path.join(repo, ".git", "config")];
    if (process.platform === "win32") paths.push(path.join(repo, ".GIT", "config"), path.join(repo, "app.js:ads"));
    for (const p of paths) assert.equal(capturePathFingerprint(snap, p), undefined);
    const result = await restoreWorkspaceSnapshot(snap, { touchedPaths: paths });
    assert.equal(result.restored, false);
    assert.equal(result.conflicts.length, paths.length);
    assert.equal(fs.readFileSync(external, "utf8"), "keep");
  });
  it("restores tracked edits, removes Codex-created untracked files, and preserves pre-existing untracked + gitignored files", async () => {
    const repo = makeTempGitRepo();
    try {
      // User already had a gitignored .env and a pre-existing untracked local note
      fs.writeFileSync(path.join(repo, ".env"), "SECRET=keep_me\n", "utf8");
      fs.writeFileSync(path.join(repo, "my-notes.txt"), "user draft\n", "utf8");

      const snap = await captureWorkspaceSnapshot(repo);
      assert.equal(snap.available, true);
      assert.ok(snap.treeSha);

      // Verify git stash list was NOT polluted
      const stashes = execFileSync("git", ["stash", "list"], {
        cwd: repo,
        encoding: "utf8",
      }).trim();
      assert.equal(stashes, "");

      // Simulate Codex ruining app.js, editing my-notes.txt, and creating new untracked files in a subdir
      fs.writeFileSync(path.join(repo, "app.js"), "export const v = 999; // broken\n", "utf8");
      fs.writeFileSync(path.join(repo, "my-notes.txt"), "clobbered\n", "utf8");
      fs.mkdirSync(path.join(repo, "generated"), { recursive: true });
      fs.writeFileSync(path.join(repo, "generated", "junk.js"), "junk\n", "utf8");

      const restored = await restoreWorkspaceSnapshot(snap, { worktreePath: repo });
      assert.equal(restored.restored, true);
      assert.ok(restored.removedNewFiles.includes("generated/junk.js"));

      // Tracked & pre-existing untracked files restored exactly
      assert.equal(fs.readFileSync(path.join(repo, "app.js"), "utf8"), "export const v = 1;\n");
      assert.equal(fs.readFileSync(path.join(repo, "my-notes.txt"), "utf8"), "user draft\n");
      // Gitignored .env completely untouched
      assert.equal(fs.readFileSync(path.join(repo, ".env"), "utf8"), "SECRET=keep_me\n");
      // Newly created untracked file + empty subdir removed
      assert.equal(fs.existsSync(path.join(repo, "generated", "junk.js")), false);
      assert.equal(fs.existsSync(path.join(repo, "generated")), false);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("P0-2: scoped rollback on shared checkout only restores task-touched files and preserves sibling window edits/files", async () => {
    const repo = makeTempGitRepo();
    try {
      fs.writeFileSync(path.join(repo, "sibling.js"), "export const s = 1;\n", "utf8");
      execFileSync("git", ["add", "sibling.js"], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", "add sibling"], { cwd: repo });

      const snap = await captureWorkspaceSnapshot(repo);

      // Task A edits app.js and creates codex-new.js
      fs.writeFileSync(path.join(repo, "app.js"), "export const v = 999;\n", "utf8");
      fs.writeFileSync(path.join(repo, "codex-new.js"), "temp\n", "utf8");

      // Sibling Window B concurrently edits sibling.js and creates sibling-new.js
      fs.writeFileSync(path.join(repo, "sibling.js"), "export const s = 2;\n", "utf8");
      fs.writeFileSync(path.join(repo, "sibling-new.js"), "keep me\n", "utf8");

      const touchedPaths = ["app.js", "codex-new.js"];
      const expectedContents = new Map(touchedPaths.map(file => {
        const abs = path.join(snap.repoRoot, file);
        return [abs, capturePathFingerprint(snap, abs)];
      }));
      const wt = await createWorktree({ repoCwd: repo, name: "other-turn" });
      const options = { touchedPaths, expectedContents, worktreePath: wt.worktreePath };
      fs.writeFileSync(path.join(repo, "app.js"), "another window");
      const conflict = await restoreWorkspaceSnapshot(snap, options);
      assert.equal(conflict.restored, false);
      assert.deepEqual(conflict.conflicts, ["app.js"]);
      assert.equal(fs.readFileSync(path.join(repo, "app.js"), "utf8"), "another window");
      assert.ok(fs.existsSync(path.join(repo, "codex-new.js")));
      fs.writeFileSync(path.join(repo, "app.js"), "export const v = 999;\n");
      const restored = await restoreWorkspaceSnapshot(snap, options);
      assert.equal(restored.restored, true);
      assert.equal(restored.mode, "scoped");

      // Task A's files restored/cleaned
      assert.equal(fs.readFileSync(path.join(repo, "app.js"), "utf8"), "export const v = 1;\n");
      assert.equal(fs.existsSync(path.join(repo, "codex-new.js")), false);

      // Sibling Window B's edits and new files MUST survive completely untouched!
      assert.equal(fs.readFileSync(path.join(repo, "sibling.js"), "utf8"), "export const s = 2;\n");
      assert.equal(fs.readFileSync(path.join(repo, "sibling-new.js"), "utf8"), "keep me\n");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("Git Worktree Sandbox (worktree.mjs)", () => {
  it("P0-3: pins targetBranch on create, refuses branch mismatch, and never aborts a pre-existing user merge", async () => {
    const repo = makeTempGitRepo();
    try {
      const mainBranch = execFileSync("git", ["symbolic-ref", "--short", "HEAD"], {
        cwd: repo,
        encoding: "utf8",
      }).trim();
      const wt = await createWorktree({ repoCwd: repo, name: "Pin Check" });
      assert.equal(wt.targetBranch, mainBranch);

      fs.writeFileSync(path.join(wt.worktreePath, "wt-only.js"), "export const x = 1;\n", "utf8");

      // User switches main repo to another branch mid-task
      execFileSync("git", ["checkout", "-q", "-b", "other-branch"], { cwd: repo });
      const mismatch = await mergeWorktree({
        repoRoot: wt.repoRoot,
        worktreePath: wt.worktreePath,
        branch: wt.branch,
        targetBranch: wt.targetBranch,
      });
      assert.equal(mismatch.merged, false);
      assert.equal(mismatch.branchMismatch, true);
      assert.equal(mismatch.expectedBranch, mainBranch);
      assert.equal(mismatch.currentBranch, "other-branch");

      // Switch back to mainBranch and simulate a pre-existing user merge conflict (MERGE_HEAD present)
      execFileSync("git", ["checkout", "-q", mainBranch], { cwd: repo });
      const headSha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: repo,
        encoding: "utf8",
      }).trim();
      fs.writeFileSync(path.join(repo, ".git", "MERGE_HEAD"), `${headSha}\n`, "utf8");

      const blocked = await mergeWorktree({
        repoRoot: wt.repoRoot,
        worktreePath: wt.worktreePath,
        branch: wt.branch,
        targetBranch: wt.targetBranch,
      });
      assert.equal(blocked.merged, false);
      assert.equal(blocked.preExistingMerge, true);
      // User's MERGE_HEAD MUST still be intact (not aborted!)
      assert.equal(fs.existsSync(path.join(repo, ".git", "MERGE_HEAD")), true);
      fs.unlinkSync(path.join(repo, ".git", "MERGE_HEAD"));
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
  it("creates an isolated worktree, inspects diff, merges back cleanly, and cleans up", async () => {
    const repo = makeTempGitRepo();
    try {
      const wt = await createWorktree({
        repoCwd: repo,
        name: "Feature Auth",
      });
      assert.ok(fs.existsSync(wt.worktreePath));
      assert.match(wt.branch, /^codex\/feature-auth-/);

      // Make edits inside the isolated worktree without touching main repo
      fs.writeFileSync(path.join(wt.worktreePath, "feature.js"), "export const ok = true;\n", "utf8");
      assert.equal(fs.existsSync(path.join(repo, "feature.js")), false);

      const diffInfo = await inspectWorktreeDiff({
        worktreePath: wt.worktreePath,
        baseSha: wt.baseSha,
      });
      assert.ok(diffInfo.dirtyFiles.some((l) => l.includes("feature.js")));

      const lockPath = path.join(repo, ".git", "codex-supervisor-merge.lock");
      fs.writeFileSync(lockPath, "other supervisor");
      await assert.rejects(mergeWorktree(wt), /Verify the owner.*other supervisor/);
      assert.equal(fs.readFileSync(lockPath, "utf8"), "other supervisor");
      fs.unlinkSync(lockPath);
      const merged = await mergeWorktree({
        repoRoot: wt.repoRoot,
        worktreePath: wt.worktreePath,
        branch: wt.branch,
        targetBranch: wt.targetBranch,
        cleanup: true,
      });
      assert.equal(merged.merged, true);
      assert.equal(merged.committedDirty, true);
      assert.equal(merged.cleanedUp, true);

      // Main repo now has feature.js and worktree folder is cleaned up
      assert.equal(
        fs.readFileSync(path.join(repo, "feature.js"), "utf8"),
        "export const ok = true;\n",
      );
      assert.equal(fs.existsSync(wt.worktreePath), false);

      // Test explicit removeWorktree path too
      const wt2 = await createWorktree({ repoCwd: repo, slug: "discard-me" });
      assert.ok(fs.existsSync(wt2.worktreePath));
      fs.writeFileSync(path.join(wt2.worktreePath, "dirty"), "keep me");
      await assert.rejects(removeWorktree(wt2), /modified or untracked/);
      const detached = await mergeWorktree({ ...wt2, targetBranch: null });
      assert.equal(detached.branchMismatch, true);
      const removed = await removeWorktree({
        force: true,
        repoRoot: wt2.repoRoot,
        worktreePath: wt2.worktreePath,
        branch: wt2.branch,
      });
      assert.equal(removed.removed, true);
      assert.equal(fs.existsSync(wt2.worktreePath), false);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

it("returns the retained branch when safe deletion fails", async t => {
  const repo = makeTempGitRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const wt = await createWorktree({ repoCwd: repo, slug: "retain" });
  execFileSync("git", ["commit", "-qm", "unmerged", "--allow-empty"], { cwd: wt.worktreePath });
  const result = await removeWorktree(wt);
  assert.equal(result.removed, true);
  assert.match(result.branchError, /not fully merged/i);
  execFileSync("git", ["rev-parse", "--verify", wt.branch], { cwd: repo });
});

it("rechecks the target after auto-commit changes the main checkout", async t => {
  const repo = makeTempGitRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const wt = await createWorktree({ repoCwd: repo, slug: "recheck" });
  fs.writeFileSync(path.join(wt.worktreePath, "proposed"), "pending");
  const hook = path.join(repo, ".git", "hooks", "post-commit");
  fs.writeFileSync(hook, '#!/bin/sh\nunset GIT_INDEX_FILE GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_PREFIX\ngit -C "' + repo.split(path.sep).join("/") + '" switch -qc other\n', { mode: 0o755 });
  const result = await mergeWorktree(wt);
  assert.equal(result.branchMismatch, true);
  assert.equal(result.currentBranch, "other");
  assert.equal(fs.existsSync(path.join(repo, "proposed")), false);
});
