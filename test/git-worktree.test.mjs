import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  captureWorkspaceSnapshot,
  restoreWorkspaceSnapshot,
} from "../server/git-snapshot.mjs";
import {
  createWorktree,
  inspectWorktreeDiff,
  mergeWorktree,
  removeWorktree,
} from "../server/worktree.mjs";

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-sup-git-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test Bot"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  fs.writeFileSync(path.join(dir, ".gitignore"), ".env\n", "utf8");
  fs.writeFileSync(path.join(dir, "app.js"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

describe("Atomic Git Snapshot rollback (git-snapshot.mjs)", () => {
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

      const restored = await restoreWorkspaceSnapshot(snap);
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
});

describe("Git Worktree Sandbox (worktree.mjs)", () => {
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

      const merged = await mergeWorktree({
        repoRoot: wt.repoRoot,
        worktreePath: wt.worktreePath,
        branch: wt.branch,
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
      const removed = await removeWorktree({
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
