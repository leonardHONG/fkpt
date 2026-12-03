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

function resolveCanonicalPath(targetPath) {
  const resolved = path.resolve(targetPath);
  const tail = [];
  let cursor = resolved;
  while (true) {
    try {
      if (fs.existsSync(cursor)) {
        const real = fs.realpathSync(cursor);
        return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
      }
    } catch {
      return resolved;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) return resolved;
    tail.push(path.basename(cursor));
    cursor = parent;
  }
}

function normalizeRepoRelativePath(repoRoot, rawPath, baseCwd = repoRoot) {
  if (!rawPath || typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim().replaceAll("\\", "/");
  if (!trimmed) return null;
  const realRoot = resolveCanonicalPath(repoRoot);
  const realBase = resolveCanonicalPath(baseCwd || repoRoot);
  const abs = path.isAbsolute(trimmed)
    ? resolveCanonicalPath(trimmed)
    : resolveCanonicalPath(path.resolve(realBase, trimmed));
  const rel = path.relative(realRoot, abs).replaceAll("\\", "/");
  if (!rel || rel === "." || rel.startsWith("..") || rel === ".git" || rel.startsWith(".git/")) {
    return null;
  }
  return rel;
}

function pruneEmptyParents(absFilePath, repoRoot) {
  let dir = path.dirname(absFilePath);
  const prefix = repoRoot.endsWith(path.sep) ? repoRoot : repoRoot + path.sep;
  while (dir.startsWith(prefix) && dir !== repoRoot) {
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

/**
 * Verify that a previously captured workspace snapshot still exists as a valid
 * git tree object before mutating either conversation history or disk files.
 */
export async function verifyWorkspaceSnapshot(snapshot) {
  if (!snapshot?.available || !snapshot.treeSha || !snapshot.repoRoot) {
    return { valid: false, reason: "snapshot_missing" };
  }
  if (!fs.existsSync(snapshot.repoRoot)) {
    return { valid: false, reason: "repo_root_not_found" };
  }
  try {
    await runGit(["cat-file", "-e", `${snapshot.treeSha}^{tree}`], snapshot.repoRoot);
    return { valid: true, repoRoot: snapshot.repoRoot, treeSha: snapshot.treeSha };
  } catch {
    return {
      valid: false,
      reason: `Snapshot tree ${snapshot.treeSha} is no longer available in git object store.`,
    };
  }
}

/**
 * Capture a zero-intrusion snapshot of the entire non-ignored workspace state
 * (both tracked modifications and existing untracked files) using a temporary
 * GIT_INDEX_FILE. Never mutates `.git/index`, working tree, or `git stash list`.
 */
export async function captureWorkspaceSnapshot(cwd) {
  if (!cwd) return { available: false, reason: "no_cwd" };
  const resolvedCwd = resolveCanonicalPath(cwd);
  if (!fs.existsSync(resolvedCwd)) {
    return { available: false, reason: "cwd_not_found" };
  }

  let repoRoot;
  let gitDir;
  try {
    const topRes = await runGit(["rev-parse", "--show-toplevel"], resolvedCwd);
    repoRoot = resolveCanonicalPath(topRes.stdout.trim());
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
      cwd: resolvedCwd,
      cwdRel: path.relative(repoRoot, resolvedCwd).replaceAll("\\", "/"),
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
 * Restore workspace files back to an earlier snapshot captured by `captureWorkspaceSnapshot`.
 *
 * Safety modes:
 *   - `isolatedWorktree: true` (or explicit `allowSharedCheckoutRestore: true`):
 *     Full worktree restore using a temporary GIT_INDEX_FILE, removing ONLY post-snapshot
 *     non-ignored files while preserving `.env`, `node_modules`, and pre-existing files.
 *   - `isolatedWorktree: false` (shared checkout, default when no task worktree):
 *     Scoped restore ONLY touches `touchedPaths` written by this task so edits and new files
 *     from sibling windows/sessions in the same checkout are NEVER clobbered or deleted.
 */
export async function restoreWorkspaceSnapshot(
  snapshot,
  {
    isolatedWorktree = true,
    touchedPaths = null,
    allowSharedCheckoutRestore = false,
  } = {},
) {
  const check = await verifyWorkspaceSnapshot(snapshot);
  if (!check.valid) {
    throw new Error(check.reason || "No valid workspace snapshot available to restore.");
  }
  const { repoRoot, treeSha } = snapshot;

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
    const env = { GIT_INDEX_FILE: tmpIndex };

    // Shared-checkout scoped mode: NEVER touch files outside this task's write set
    if (!isolatedWorktree && !allowSharedCheckoutRestore) {
      const normalizedTouched = [
        ...new Set(
          (Array.isArray(touchedPaths) ? touchedPaths : [])
            .map((p) => normalizeRepoRelativePath(repoRoot, p, snapshot.cwd || repoRoot))
            .filter(Boolean),
        ),
      ];

      if (normalizedTouched.length === 0) {
        return {
          restored: false,
          mode: "scoped",
          sharedCheckoutProtected: true,
          repoRoot,
          treeSha,
          restoredFiles: [],
          removedNewFiles: [],
          reason:
            "Shared checkout protection: no task-owned file edits recorded for this turn (sibling workspace files preserved).",
        };
      }

      const toCheckout = [];
      const toRemove = [];
      for (const relPath of normalizedTouched) {
        if (snapshotFiles.has(relPath)) {
          toCheckout.push(relPath);
        } else {
          toRemove.push(relPath);
        }
      }

      if (toCheckout.length > 0) {
        await runGit(["read-tree", treeSha], repoRoot, env);
        await runGit(["checkout-index", "-f", "--", ...toCheckout], repoRoot, env);
      }

      const removedNewFiles = [];
      const repoPrefix = repoRoot.endsWith(path.sep) ? repoRoot : repoRoot + path.sep;
      for (const relPath of toRemove) {
        const absPath = path.resolve(repoRoot, relPath);
        if (!absPath.startsWith(repoPrefix)) continue;
        if (fs.existsSync(absPath)) {
          fs.rmSync(absPath, { force: true });
          removedNewFiles.push(relPath);
          pruneEmptyParents(absPath, repoRoot);
        }
      }

      return {
        restored: true,
        mode: "scoped",
        sharedCheckoutProtected: true,
        repoRoot,
        treeSha,
        restoredFileCount: toCheckout.length,
        restoredFiles: toCheckout,
        removedNewFiles,
        restoredAt: Date.now(),
      };
    }

    // Full worktree restore mode
    const [trackedNowRes, untrackedNowRes] = await Promise.all([
      runGit(["ls-files", "-z"], repoRoot),
      runGit(["ls-files", "--others", "--exclude-standard", "-z"], repoRoot),
    ]);
    const currentFiles = new Set([
      ...splitNullSeparated(trackedNowRes.stdout),
      ...splitNullSeparated(untrackedNowRes.stdout),
    ]);

    await runGit(["read-tree", treeSha], repoRoot, env);
    await runGit(["checkout-index", "-a", "-f"], repoRoot, env);

    const removedNewFiles = [];
    const repoPrefix = repoRoot.endsWith(path.sep) ? repoRoot : repoRoot + path.sep;
    for (const relPath of currentFiles) {
      if (snapshotFiles.has(relPath)) continue;
      const absPath = path.resolve(repoRoot, relPath);
      if (
        !absPath.startsWith(repoPrefix) ||
        relPath === ".git" ||
        relPath.startsWith(".git/")
      ) {
        continue;
      }
      if (fs.existsSync(absPath)) {
        fs.rmSync(absPath, { force: true });
        removedNewFiles.push(relPath);
        pruneEmptyParents(absPath, repoRoot);
      }
    }

    return {
      restored: true,
      mode: "full",
      sharedCheckoutProtected: false,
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
