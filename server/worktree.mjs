import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function runGit(args, cwd) {
  const { stdout, stderr } = await execFileAsync("git", args, {
    cwd,
    maxBuffer: 16 * 1024 * 1024,
  });
  return { stdout, stderr };
}

async function getCurrentBranch(repoRoot) {
  try {
    const res = await runGit(["symbolic-ref", "-q", "--short", "HEAD"], repoRoot);
    return res.stdout.trim() || null;
  } catch (err) {
    if (err.code !== 1) throw err;
    return null;
  }
}

async function detectInProgressGitOp(repoRoot) {
  const { stdout } = await runGit(["rev-parse", "--absolute-git-dir"], repoRoot);
  for (const [ref, kind] of [
    ["MERGE_HEAD", "merge"], ["CHERRY_PICK_HEAD", "cherry-pick"],
    ["rebase-merge", "rebase"], ["rebase-apply", "rebase"], ["REBASE_HEAD", "rebase"],
    ["REVERT_HEAD", "revert"], ["sequencer", "sequencer"], ["BISECT_START", "bisect"],
  ]) {
    if (fs.existsSync(path.join(stdout.trim(), ref))) return { inProgress: true, kind, ref };
  }
  return { inProgress: false, kind: null, ref: null };
}

export function slugifyWorktreeName(rawName) {
  const cleaned = String(rawName || "task")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28);
  const suffix = crypto.randomBytes(3).toString("hex");
  return `${cleaned || "task"}-${suffix}`;
}

async function ensureWorktreeExcluded(repoRoot) {
  const commonDirRes = await runGit(["rev-parse", "--git-common-dir"], repoRoot);
  const commonDir = path.resolve(repoRoot, commonDirRes.stdout.trim());
  const infoDir = path.join(commonDir, "info");
  const excludePath = path.join(infoDir, "exclude");
  fs.mkdirSync(infoDir, { recursive: true });
  const current = fs.existsSync(excludePath)
    ? fs.readFileSync(excludePath, "utf8")
    : "";
  const rule = ".codex-supervisor/worktrees/";
  if (!current.split("\n").some((line) => line.trim() === rule)) {
    const prefix = current.endsWith("\n") || current === "" ? "" : "\n";
    fs.appendFileSync(excludePath, `${prefix}${rule}\n`, "utf8");
  }
}

export async function createWorktree({
  repoCwd,
  slug = null,
  name = null,
  baseRef = "HEAD",
} = {}) {
  if (!repoCwd) throw new Error("repoCwd is required to create a git worktree");
  const resolved = path.resolve(repoCwd);

  let repoRoot;
  try {
    const top = await runGit(["rev-parse", "--show-toplevel"], resolved);
    repoRoot = top.stdout.trim();
  } catch {
    throw new Error(
      `Cannot create git worktree: ${resolved} is not inside a git repository.`,
    );
  }

  let baseSha;
  try {
    const rev = await runGit(["rev-parse", "--verify", baseRef], repoRoot);
    baseSha = rev.stdout.trim();
  } catch {
    throw new Error(
      `Base ref "${baseRef}" does not exist in repository ${repoRoot}. Commit at least once before using worktree isolation.`,
    );
  }

  const targetBranch = await getCurrentBranch(repoRoot);

  await ensureWorktreeExcluded(repoRoot);

  const finalSlug = slug
    ? String(slug)
        .toLowerCase()
        .replace(/[^a-z0-9-_]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 40)
    : slugifyWorktreeName(name || "codex");

  const branch = `codex/${finalSlug}`;
  const worktreesRoot = path.join(repoRoot, ".codex-supervisor", "worktrees");
  fs.mkdirSync(worktreesRoot, { recursive: true });
  const worktreePath = path.join(worktreesRoot, finalSlug);

  await runGit(["worktree", "add", "-b", branch, worktreePath, baseRef], repoRoot);

  return {
    repoRoot,
    worktreePath,
    slug: finalSlug,
    branch,
    baseRef,
    baseSha,
    targetBranch,
    createdAt: Date.now(),
  };
}

export async function inspectWorktreeDiff({
  worktreePath,
  baseSha = null,
  baseRef = "HEAD",
  maxDiffChars = 40000,
} = {}) {
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    throw new Error(`Worktree path does not exist: ${worktreePath}`);
  }
  const ref = baseSha || baseRef || "HEAD";
  const [statusRes, logRes, statRes, diffRes] = await Promise.all([
    runGit(["status", "--short"], worktreePath),
    runGit(["log", "--oneline", `${ref}..HEAD`], worktreePath),
    runGit(["diff", "--stat", ref], worktreePath),
    runGit(["diff", ref], worktreePath),
  ]);

  const dirtyFiles = statusRes.stdout
    .split("\n")
    .map((l) => l.trimEnd())
    .filter(Boolean);
  const aheadCommits = logRes.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  return {
    worktreePath,
    baseRef: ref,
    dirtyFiles,
    aheadCommits,
    diffStat: statRes.stdout.trim(),
    diff: diffRes.stdout.slice(0, maxDiffChars),
  };
}

const mergeLocks = new Map();

export async function mergeWorktree(options) {
  if (!options?.repoRoot || !options.branch) throw new Error("repoRoot and branch are required to merge a worktree");
  const root = fs.realpathSync(options.repoRoot);
  while (mergeLocks.has(root)) await mergeLocks.get(root);
  let release;
  mergeLocks.set(root, new Promise(resolve => { release = resolve; }));
  try {
    const { stdout } = await runGit(["rev-parse", "--absolute-git-dir"], root);
    const lock = path.join(stdout.trim(), "codex-supervisor-merge.lock");
    let fd;
    try {
      fd = fs.openSync(lock, "wx");
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      throw new Error("Merge lock exists at " + lock + ". Verify the owner before manual cleanup: " + fs.readFileSync(lock, "utf8"));
    }
    try {
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, branch: options.branch, ts: Date.now() }));
      return await mergeLocked(options);
    } finally {
      fs.closeSync(fd);
      fs.unlinkSync(lock);
    }
  } finally {
    mergeLocks.delete(root);
    release();
  }
}

async function mergeLocked({
  repoRoot,
  worktreePath,
  branch,
  targetBranch = null,
  allowBranchMismatch = false,
  commitMessage = null,
  autoCommitDirty = true,
  cleanup = true,
} = {}) {
  let currentBranch;
  const checkTarget = async () => {
    // P0-3 Guard 1: NEVER run merge or merge --abort if the main repo already has an in-progress git operation!
    const existingOp = await detectInProgressGitOp(repoRoot);
    if (existingOp.inProgress) {
      return {
        merged: false,
        preExistingMerge: true,
        inProgressOp: existingOp.kind,
        branch,
        error: `Main repository already has an in-progress git ${existingOp.kind} (${existingOp.ref}). Finish or abort it first; worktree merge refused without altering your repo state.`,
      };
    }

    // P0-3 Guard 2: Verify main worktree is still on the expected integration branch
    currentBranch = await getCurrentBranch(repoRoot);
    if (!allowBranchMismatch && (!targetBranch || currentBranch !== targetBranch)) {
      return {
        merged: false,
        branchMismatch: true,
        expectedBranch: targetBranch,
        currentBranch,
        branch,
        error: `Target branch mismatch: worktree was created from "${targetBranch}", but main checkout is currently on "${currentBranch || "(detached HEAD)"}". Switch back to "${targetBranch}" or pass allowBranchMismatch=true.`,
      };
    }
  };
  const initialError = await checkTarget();
  if (initialError) return initialError;

  let committedDirty = false;
  if (worktreePath && fs.existsSync(worktreePath)) {
    const statusRes = await runGit(["status", "--porcelain"], worktreePath);
    if (statusRes.stdout.trim().length > 0) {
      if (!autoCommitDirty) {
        return {
          merged: false,
          dirtyWorktree: true,
          error:
            "Worktree has uncommitted changes. Commit them or pass autoCommitDirty=true.",
        };
      }
      await runGit(["add", "-A"], worktreePath);
      await runGit(
        ["commit", "-m", commitMessage || `codex-supervisor: apply ${branch}`],
        worktreePath,
      );
      committedDirty = true;
    }
  }

  const targetError = await checkTarget();
  if (targetError) return targetError;
  try {
    await runGit(
      ["merge", "--no-ff", "-m", commitMessage || `Merge ${branch}`, branch],
      repoRoot,
    );
  } catch (err) {
    // Only abort if THIS merge call actually created MERGE_HEAD; report abort outcome truthfully!
    const afterOp = await detectInProgressGitOp(repoRoot);
    let aborted = false;
    let abortError = null;
    if (afterOp.inProgress && afterOp.kind === "merge") {
      try {
        await runGit(["merge", "--abort"], repoRoot);
        aborted = true;
      } catch (abortErr) {
        aborted = false;
        abortError = abortErr?.stderr || abortErr?.message || String(abortErr);
      }
    }
    return {
      merged: false,
      conflict: afterOp.inProgress && afterOp.kind === "merge",
      aborted,
      abortError,
      committedDirty,
      branch,
      targetBranch: currentBranch,
      error: aborted
        ? `Merge conflict merging ${branch} into ${currentBranch || "HEAD"} (${err?.stderr || err?.message}). Merge was aborted cleanly.`
        : abortError
          ? `Merge failed for ${branch} and git merge --abort ALSO failed (${abortError}). Please inspect repository state manually.`
          : `Merge failed for ${branch} (${err?.stderr || err?.message}).`,
    };
  }

  let cleanedUp = false;
  let cleanupError = null;
  if (cleanup) {
    try {
      const result = await removeWorktree({ repoRoot, worktreePath, branch });
      cleanupError = result.branchError;
      cleanedUp = !cleanupError;
    } catch (err) {
      cleanupError = err.message;
    }
  }

  return {
    merged: true,
    branch,
    targetBranch: currentBranch,
    committedDirty,
    cleanedUp,
    cleanupError,
  };
}

export async function removeWorktree({
  repoRoot,
  worktreePath,
  branch = null,
  force = false,
} = {}) {
  if (!repoRoot) throw new Error("repoRoot is required to remove a worktree");
  if (worktreePath && fs.existsSync(worktreePath)) {
    const args = ["worktree", "remove"];
    if (force === true) args.push("--force");
    args.push(worktreePath);
    await runGit(args, repoRoot);
  }
  let branchError = null;
  if (branch) {
    try {
      await runGit(["branch", force === true ? "-D" : "-d", branch], repoRoot);
    } catch (err) {
      branchError = err.message;
    }
  }
  return {
    removed: true,
    branchError,
    worktreePath,
    branch,
  };
}
