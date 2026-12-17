import { runGit } from "./git.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const windows = process.platform === "win32";
const pathKey = p => windows ? p.toLowerCase() : p;
const gitPath = p => p.split(path.sep).join("/");

// Git emits slash-separated tree names even on Windows. Validate the native
// relative path before using it as either a tree key or a filesystem target.
function safeRelative(root, abs) {
  const rel = path.relative(root, abs);
  const parts = rel.split(path.sep);
  if (!rel || path.isAbsolute(rel) || parts[0] === ".." ||
      parts.some(p => pathKey(p) === ".git" || (windows && /[:]|[. ]$/.test(p)))) return null;
  const parent = path.dirname(abs);
  if (path.relative(resolveCanonicalPath(parent), parent) !== "") return null;
  return gitPath(rel);
}

function splitNullSeparated(str) {
  if (!str) return [];
  return String(str)
    .split("\0")
    .filter((entry) => entry.length > 0);
}

function resolveCanonicalPath(targetPath) {
  const resolved = path.resolve(targetPath);
  if (fs.existsSync(resolved)) return fs.realpathSync.native(resolved);
  const parent = path.dirname(resolved);
  if (parent === resolved) return resolved;
  return path.join(resolveCanonicalPath(parent), path.basename(resolved));
}

function expandSystemAliases(abs) {
  // Git reports /private/var and /private/tmp on macOS. Expand only the
  // system prefix so safeRelative can still reject symlinks in the checkout.
  if (process.platform === "darwin") {
    return abs.replace(/^\/(?:var|tmp|etc)(?=\/|$)/, prefix => fs.realpathSync.native(prefix));
  }
  // Windows TEMP and Codex events may use 8.3 names (e.g. RUNNER~1).
  // Expand existing aliases without following junctions.
  if (!windows || !abs.includes("~")) return abs;
  abs = path.normalize(abs);
  const { root } = path.parse(abs);
  const parts = abs.slice(root.length).split(path.sep);
  for (let i = parts.length - 1; i >= 0; i--) {
    if (!/~\d+(?:\.[^.]+)?$/.test(parts[i])) continue;
    const prefix = path.join(root, ...parts.slice(0, i + 1));
    if (!fs.existsSync(prefix)) continue;
    if (path.relative(fs.realpathSync(prefix), prefix) !== "") return abs;
    return path.join(fs.realpathSync.native(prefix), ...parts.slice(i + 1));
  }
  return abs;
}

function fingerprint(abs, algorithm) {
  const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() && !stat.isSymbolicLink()) return undefined;
  const bytes = stat.isSymbolicLink() ? fs.readlinkSync(abs, { encoding: "buffer" }) : fs.readFileSync(abs);
  const mode = stat.isSymbolicLink() ? "120000" : stat.mode & 0o111 ? "100755" : "100644";
  const hash = crypto.createHash(algorithm).update("blob " + bytes.length + "\0").update(bytes).digest("hex");
  return mode + ":" + hash;
}

export function capturePathFingerprint(snapshot, abs) {
  abs = expandSystemAliases(abs);
  if (!snapshot?.repoRoot || !safeRelative(snapshot.repoRoot, abs)) return undefined;
  return fingerprint(abs, snapshot.algorithm ?? (snapshot.treeSha.length === 64 ? "sha256" : "sha1"));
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

export async function identifyWorkspace(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return { available: false, reason: "cwd_not_found" };
  const resolved = fs.realpathSync.native(cwd);
  try {
    const { stdout } = await runGit(["rev-parse", "--show-object-format", "--absolute-git-dir", "--show-toplevel"], resolved);
    const [algorithm, gitDir, repoRoot] = stdout.trimEnd().split(/\r?\n/);
    return { cwd: resolved, repoRoot: fs.realpathSync.native(repoRoot), gitDir: path.resolve(gitDir), algorithm };
  } catch (err) {
    return { available: false, reason: err.message };
  }
}

/** Capture tracked and non-ignored workspace contents without changing the real index. */
export async function captureWorkspaceSnapshot(cwd, workspace = null) {
  const identity = workspace ?? await identifyWorkspace(cwd);
  if (!identity.repoRoot) return identity;
  const { cwd: resolvedCwd, repoRoot, gitDir, algorithm } = identity;

  let headSha = null;
  try {
    const headRes = await runGit(["rev-parse", "-q", "--verify", "HEAD"], repoRoot);
    headSha = headRes.stdout.trim();
  } catch (err) {
    if (err.code !== 1) throw err;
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
      algorithm,
      repoRoot,
      cwd: resolvedCwd,
      cwdRel: gitPath(path.relative(repoRoot, resolvedCwd)),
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
 * Full restore requires an exact canonical match with the task worktree.
 */
export function matchesSnapshotWorktree(snapshot, worktreePath) {
  return Boolean(snapshot?.repoRoot && worktreePath && fs.existsSync(worktreePath) && fs.existsSync(snapshot.repoRoot) &&
    path.relative(fs.realpathSync.native(worktreePath), fs.realpathSync.native(snapshot.repoRoot)) === "");
}

export async function restoreWorkspaceSnapshot(snapshot, {
  worktreePath, touchedPaths = [], expectedContents = new Map(), preflight = false,
} = {}) {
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
      ["ls-tree", "-r", "-z", treeSha],
      repoRoot,
    );
    const snapshotFiles = new Map(splitNullSeparated(snapTreeRes.stdout).map(entry => {
      const tab = entry.indexOf("\t");
      const [mode, , sha] = entry.slice(0, tab).split(" ");
      const name = entry.slice(tab + 1);
      return [pathKey(name), { name, fingerprint: mode + ":" + sha }];
    }));
    const env = { GIT_INDEX_FILE: tmpIndex };

    // Shared-checkout scoped mode: NEVER touch files outside this task's write set
    if (!matchesSnapshotWorktree(snapshot, worktreePath)) {
      const absolute = p => expandSystemAliases(path.resolve(snapshot.cwd, p));
      const normalizedTouched = [...new Set(touchedPaths.map(p => gitPath(path.relative(repoRoot, absolute(p)))))];
      const expected = new Map([...expectedContents].map(([p, v]) => [pathKey(absolute(p)), v]));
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
      const conflicts = [];
      for (const relPath of normalizedTouched) {
        const abs = path.resolve(repoRoot, relPath);
        const current = capturePathFingerprint(snapshot, abs);
        if (current === undefined) {
          conflicts.push(relPath);
          continue;
        }
        const original = snapshotFiles.get(pathKey(relPath));
        if (current === (original?.fingerprint ?? null)) continue;
        if (expected.get(pathKey(abs)) !== current) {
          conflicts.push(relPath);
          continue;
        }
        if (original) {
          toCheckout.push(original.name);
        } else {
          toRemove.push(relPath);
        }
      }

      if (conflicts.length) return { restored: false, mode: "scoped", conflicts, reason: "Conflicting workspace paths: " + conflicts.join(", ") };
      if (preflight) return { ready: true };
      if (toCheckout.length > 0) {
        await runGit(["read-tree", treeSha], repoRoot, env);
        await runGit(["checkout-index", "-f", "--", ...toCheckout], repoRoot, env);
      }

      const removedNewFiles = [];
      for (const relPath of toRemove) {
        const absPath = path.resolve(repoRoot, relPath);
        if (!safeRelative(repoRoot, absPath)) continue;
        if (fs.lstatSync(absPath, { throwIfNoEntry: false })) {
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

    if (preflight) return { ready: true };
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
    for (const relPath of currentFiles) {
      if (snapshotFiles.has(pathKey(relPath))) continue;
      const absPath = path.resolve(repoRoot, relPath);
      if (!safeRelative(repoRoot, absPath)) continue;
      if (fs.lstatSync(absPath, { throwIfNoEntry: false })) {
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
