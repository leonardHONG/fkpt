#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function resolvePluginDataBaseDir() {
  return (
    process.env.PLUGIN_DATA ||
    path.join(
      os.homedir(),
      ".gemini",
      "antigravity",
      "plugin_data",
      "codex-supervisor",
    )
  );
}

export function resolveRuntimeStatePath() {
  if (process.env.CODEX_SUPERVISOR_RUNTIME_STATE) {
    return path.resolve(process.env.CODEX_SUPERVISOR_RUNTIME_STATE);
  }
  return path.join(resolvePluginDataBaseDir(), "runtime-state.json");
}

export function resolveRuntimeStateDir() {
  return path.join(resolvePluginDataBaseDir(), "runtime");
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== "number" || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/**
 * Aggregate live runtime states from ALL alive per-PID MCP server files
 * (`<plugin_data>/runtime/pid-*.json`) plus legacy `runtime-state.json` (P1-1),
 * pruning stale dead-PID files automatically so multiple Antigravity windows
 * never clobber or blind each other.
 */
export function readAggregatedRuntimeState({
  runtimeDir = resolveRuntimeStateDir(),
  legacyFilePath = resolveRuntimeStatePath(),
  checkPid = isPidAlive,
} = {}) {
  const candidates = [];

  // Explicit env override points to a single file
  if (process.env.CODEX_SUPERVISOR_RUNTIME_STATE && legacyFilePath) {
    candidates.push({ filePath: legacyFilePath, pruneDead: false });
  } else {
    if (runtimeDir && fs.existsSync(runtimeDir)) {
      try {
        for (const entry of fs.readdirSync(runtimeDir)) {
          if (!entry.endsWith(".json")) continue;
          candidates.push({
            filePath: path.join(runtimeDir, entry),
            pruneDead: true,
          });
        }
      } catch {
        // Ignore scan error
      }
    }
    if (legacyFilePath && fs.existsSync(legacyFilePath)) {
      candidates.push({ filePath: legacyFilePath, pruneDead: false });
    }
  }

  const byThreadId = new Map();
  let latestUpdatedAt = 0;

  for (const { filePath, pruneDead } of candidates) {
    if (!fs.existsSync(filePath)) continue;
    try {
      const state = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (!state || typeof state !== "object") continue;
      if (state.pid && !checkPid(state.pid)) {
        if (pruneDead) {
          try {
            fs.unlinkSync(filePath);
          } catch {
            // Ignore cleanup failure
          }
        }
        continue;
      }
      latestUpdatedAt = Math.max(latestUpdatedAt, Number(state.updatedAt) || 0);
      for (const s of Array.isArray(state.sessions) ? state.sessions : []) {
        if (!s?.threadId) continue;
        const prev = byThreadId.get(s.threadId);
        if (!prev || (s.updatedAt || 0) >= (prev.updatedAt || 0)) {
          byThreadId.set(s.threadId, s);
        }
      }
    } catch {
      // Ignore malformed/transient files
    }
  }

  if (byThreadId.size === 0) return null;
  return {
    aggregated: true,
    updatedAt: latestUpdatedAt || Date.now(),
    sessions: [...byThreadId.values()],
  };
}

function readTranscriptTail(transcriptPath, maxBytes = 256 * 1024) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  try {
    const stat = fs.statSync(transcriptPath);
    const start = Math.max(0, stat.size - maxBytes);
    const len = stat.size - start;
    if (len <= 0) return "";
    const fd = fs.openSync(transcriptPath, "r");
    try {
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, start);
      return buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function pathMatchesWorkspaces(sessionPath, workspacePaths = []) {
  if (!sessionPath || !Array.isArray(workspacePaths) || workspacePaths.length === 0) {
    return false;
  }
  const resolved = path.resolve(sessionPath);
  return workspacePaths.some((ws) => {
    if (!ws) return false;
    const wsResolved = path.resolve(ws);
    return (
      resolved === wsResolved ||
      resolved.startsWith(wsResolved + path.sep) ||
      wsResolved.startsWith(resolved + path.sep)
    );
  });
}

/**
 * Pure Stop-hook evaluator (unit-testable).
 * Strictly scopes reminders to sessions owned by THIS conversation (via transcriptPath
 * threadId matching, with conservative fallback to pending approvals in workspacePaths)
 * and respects `continuationActive` so it NEVER traps the agent in a loop.
 */
export function evaluateStopHookInput(
  input,
  runtimeState,
  { checkPid = isPidAlive, transcriptText = undefined } = {},
) {
  if (!input || typeof input !== "object") return {};
  if (input.continuationActive) return {};
  if (input.terminationReason && input.terminationReason !== "NO_TOOL_CALL") {
    return {};
  }
  if (!runtimeState || !Array.isArray(runtimeState.sessions) || runtimeState.sessions.length === 0) {
    return {};
  }
  if (!runtimeState.aggregated && runtimeState.pid && !checkPid(runtimeState.pid)) {
    return {};
  }

  const tail =
    transcriptText !== undefined
      ? transcriptText
      : readTranscriptTail(input.transcriptPath);
  const workspacePaths = Array.isArray(input.workspacePaths)
    ? input.workspacePaths
    : [];

  const ownedSessions = runtimeState.sessions.filter((s) => {
    if (!s?.threadId) return false;
    if (typeof tail === "string") {
      // Exact conversation isolation: only remind if this conversation actually references this threadId
      return tail.includes(s.threadId);
    }
    // Conservative fallback when transcript is unavailable: only pending approvals in this workspace
    return (
      (s.pendingCount || 0) > 0 &&
      (pathMatchesWorkspaces(s.cwd, workspacePaths) ||
        pathMatchesWorkspaces(s.repoRoot, workspacePaths))
    );
  });

  if (ownedSessions.length === 0) return {};

  const pending = ownedSessions.filter((s) => (s.pendingCount || 0) > 0);
  const running = ownedSessions.filter((s) => s.turnStatus === "inProgress");
  const unrecorded = ownedSessions.filter(
    (s) => s.turnStatus !== "inProgress" && s.suggestRecordLesson,
  );

  if (pending.length === 0 && running.length === 0 && unrecorded.length === 0) {
    return {};
  }

  const parts = [];
  if (pending.length > 0) {
    parts.push(
      `Pending approval/ask_supervisor on: ${pending.map((s) => `${s.threadId} (${s.pendingCount})`).join(", ")}. Call codex_respond.`,
    );
  }
  if (running.length > 0) {
    parts.push(
      `Active supervised Codex thread(s) still running: ${running.map((s) => s.threadId).join(", ")}. Call codex_watch(threadIds=[...]) to stay closed-loop.`,
    );
  }
  if (unrecorded.length > 0) {
    parts.push(
      `Completed thread(s) with failure signals ready for Harness distillation: ${unrecorded.map((s) => s.threadId).join(", ")}. Review candidates via codex_harness_manage(action="candidates").`,
    );
  }

  return {
    decision: "continue",
    reason: `[codex-supervisor Stop Hook] ${parts.join(" ")}`,
  };
}

async function main() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  let input = {};
  if (raw) {
    try {
      input = JSON.parse(raw);
    } catch {
      input = {};
    }
  }

  const runtimeState = readAggregatedRuntimeState();
  const output = evaluateStopHookInput(input, runtimeState);
  process.stdout.write(JSON.stringify(output) + "\n");
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(path.resolve(process.argv[1])) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  main().catch(() => {
    process.stdout.write("{}\n");
  });
}
