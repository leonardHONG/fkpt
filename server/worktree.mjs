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
  try {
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
  } catch {
    // Non-fatal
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
    runGit(["log", "--oneline", `${ref}..HEAD`], worktreePath).catch(() => ({
      stdout: "",
    })),
    runGit(["diff", "--stat", ref], worktreePath).catch(() => ({ stdout: "" })),
    runGit(["diff", ref], worktreePath).catch(() => ({ stdout: "" })),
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

export async function mergeWorktree({
  repoRoot,
  worktreePath,
  branch,
  commitMessage = null,
  autoCommitDirty = true,
  cleanup = true,
} = {}) {
  if (!repoRoot || !branch) {
    throw new Error("repoRoot and branch are required to merge a worktree");
  }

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

  try {
    await runGit(["merge", "--no-ff", "-m", commitMessage || `Merge ${branch}`, branch], repoRoot);
  } catch (err) {
    await runGit(["merge", "--abort"], repoRoot).catch(() => {});
    return {
      merged: false,
      conflict: true,
      committedDirty,
      branch,
      error: `Merge conflict merging ${branch} into main worktree (${err?.stderr || err?.message}). Merge was aborted safely.`,
    };
  }

  let cleanedUp = false;
  if (cleanup) {
    try {
      await removeWorktree({ repoRoot, worktreePath, branch, force: true });
      cleanedUp = true;
    } catch {
      cleanedUp = false;
    }
  }

  return {
    merged: true,
    branch,
    committedDirty,
    cleanedUp,
  };
}

export async function removeWorktree({
  repoRoot,
  worktreePath,
  branch = null,
  force = true,
} = {}) {
  if (!repoRoot) throw new Error("repoRoot is required to remove a worktree");
  if (worktreePath && fs.existsSync(worktreePath)) {
    const args = ["worktree", "remove"];
    if (force) args.push("--force");
    args.push(worktreePath);
    await runGit(args, repoRoot);
  }
  if (branch) {
    await runGit(["branch", force ? "-D" : "-d", branch], repoRoot).catch(() => {});
  }
  return {
    removed: true,
    worktreePath,
    branch,
  };
}
