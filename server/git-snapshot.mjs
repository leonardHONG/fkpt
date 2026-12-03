import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function runGit(args, cwd, envOverrides = {}) {
  const { stdout, stderr } = await execFileAsync("git", args, {
    cwd,
    env: { ...process.env, ...envOverrides },
    maxBuffer: 16 * 1024 * 1024,
  });
  return { stdout, stderr };
}

function splitNullSeparated(str) {
  if (!str) return [];
  return String(str)
    .split("\0")
    .filter((entry) => entry.length > 0);
}

/**
 * Capture a zero-intrusion snapshot of the entire non-ignored workspace state
 * (both tracked modifications and existing untracked files) using a temporary
 * GIT_INDEX_FILE. Never mutates `.git/index`, working tree, or `git stash list`.
 */
export async function captureWorkspaceSnapshot(cwd) {
  if (!cwd) return { available: false, reason: "no_cwd" };
  const resolvedCwd = path.resolve(cwd);
  if (!fs.existsSync(resolvedCwd)) {
    return { available: false, reason: "cwd_not_found" };
  }

  let repoRoot;
  let gitDir;
  try {
    const topRes = await runGit(["rev-parse", "--show-toplevel"], resolvedCwd);
    repoRoot = topRes.stdout.trim();
    const dirRes = await runGit(["rev-parse", "--git-dir"], repoRoot);
    gitDir = path.resolve(repoRoot, dirRes.stdout.trim());
  } catch {
    return { available: false, reason: "not_a_git_repo" };
  }

  let headSha = null;
  try {
    const headRes = await runGit(["rev-parse", "--verify", "HEAD"], repoRoot);
    headSha = headRes.stdout.trim();
  } catch {
    headSha = null;
  }

  const tmpIndex = path.join(
    os.tmpdir(),
    `codex-sup-idx-${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
  );

  try {
    const realIndex = path.join(gitDir, "index");
    if (fs.existsSync(realIndex)) {
      fs.copyFileSync(realIndex, tmpIndex);
    }

    const env = { GIT_INDEX_FILE: tmpIndex };
    const untrackedRes = await runGit(
      ["ls-files", "--others", "--exclude-standard", "-z"],
      repoRoot,
    );
    const preUntrackedFiles = splitNullSeparated(untrackedRes.stdout);

    await runGit(["add", "-A"], repoRoot, env);
    const treeRes = await runGit(["write-tree"], repoRoot, env);
    const treeSha = treeRes.stdout.trim();

    return {
      available: true,
      repoRoot,
      headSha,
      treeSha,
      preUntrackedFiles,
      createdAt: Date.now(),
    };
  } catch (err) {
    return {
      available: false,
      reason: err?.message || "snapshot_failed",
    };
  } finally {
    try {
      if (fs.existsSync(tmpIndex)) fs.unlinkSync(tmpIndex);
    } catch {
      // ignore temp cleanup failure
    }
  }
}

/**
 * Restore the workspace back to an earlier snapshot captured by `captureWorkspaceSnapshot`.
 * Uses a temporary GIT_INDEX_FILE to check out every file present in `treeSha` and removes
 * ONLY non-ignored files created after that snapshot (never touching `.env`, `node_modules`,
 * or any file that already existed at snapshot time).
 */
export async function restoreWorkspaceSnapshot(snapshot) {
  if (!snapshot?.available || !snapshot.treeSha || !snapshot.repoRoot) {
    throw new Error("No valid workspace snapshot available to restore.");
  }
  const { repoRoot, treeSha } = snapshot;

  // Verify the dangling tree object still exists in git object db
  try {
    await runGit(["cat-file", "-e", `${treeSha}^{tree}`], repoRoot);
  } catch {
    throw new Error(
      `Snapshot tree ${treeSha} is no longer available in git object store.`,
    );
  }

  const tmpIndex = path.join(
    os.tmpdir(),
    `codex-sup-restore-${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
  );

  try {
    // 1. Enumerate every file that existed in the snapshot tree
    const snapTreeRes = await runGit(
      ["ls-tree", "-r", "--name-only", "-z", treeSha],
      repoRoot,
    );
    const snapshotFiles = new Set(splitNullSeparated(snapTreeRes.stdout));

    // 2. Enumerate all currently visible non-ignored files (tracked + untracked)
    const [trackedNowRes, untrackedNowRes] = await Promise.all([
      runGit(["ls-files", "-z"], repoRoot),
      runGit(["ls-files", "--others", "--exclude-standard", "-z"], repoRoot),
    ]);
    const currentFiles = new Set([
      ...splitNullSeparated(trackedNowRes.stdout),
      ...splitNullSeparated(untrackedNowRes.stdout),
    ]);

    // 3. Restore all files from snapshot tree using temporary index (leaves real index intact)
    const env = { GIT_INDEX_FILE: tmpIndex };
    await runGit(["read-tree", treeSha], repoRoot, env);
    await runGit(["checkout-index", "-a", "-f"], repoRoot, env);

    // 4. Remove ONLY files that were created AFTER the snapshot (and not in snapshotFiles)
    const removedNewFiles = [];
    for (const relPath of currentFiles) {
      if (snapshotFiles.has(relPath)) continue;
      const absPath = path.resolve(repoRoot, relPath);
      // Strict safety guard: never delete outside repoRoot or inside .git
      if (
        !absPath.startsWith(repoRoot + path.sep) ||
        relPath === ".git" ||
        relPath.startsWith(".git/")
      ) {
        continue;
      }
      if (fs.existsSync(absPath)) {
        fs.rmSync(absPath, { force: true });
        removedNewFiles.push(relPath);
        // Prune newly-empty parent dirs up to repoRoot
        let dir = path.dirname(absPath);
        while (dir.startsWith(repoRoot + path.sep) && dir !== repoRoot) {
          try {
            const entries = fs.readdirSync(dir);
            if (entries.length === 0) {
              fs.rmdirSync(dir);
              dir = path.dirname(dir);
            } else {
              break;
            }
          } catch {
            break;
          }
        }
      }
    }

    return {
      restored: true,
      repoRoot,
      treeSha,
      restoredFileCount: snapshotFiles.size,
      removedNewFiles,
      restoredAt: Date.now(),
    };
  } finally {
    try {
      if (fs.existsSync(tmpIndex)) fs.unlinkSync(tmpIndex);
    } catch {
      // ignore temp cleanup failure
    }
  }
}
