import fs from "node:fs";
import path from "node:path";
import { CodexAppServerClient, probeDaemonInfo } from "./codex-client.mjs";
import {
  captureWorkspaceSnapshot,
  identifyWorkspace,
  matchesSnapshotWorktree,
  restoreWorkspaceSnapshot,
  verifyWorkspaceSnapshot,
} from "./git-snapshot.mjs";
import {
  HarnessStore,
  buildCandidateLessonsFromSignals,
  isLessonStale,
} from "./harness.mjs";
import {
  DEFAULT_AUTO_COMPACT_MAX_TOKENS,
  DEFAULT_AUTO_COMPACT_PERCENT,
  DEFAULT_AUTO_INTERRUPT_ANOMALIES,
  DEFAULT_ROTATE_AFTER_COMPACTIONS,
  ThreadMonitor,
  computeDiffHash,
  normalizeCommandSignature,
  parseThresholdSetting,
  parseUnifiedDiffStats,
  isPlanReadOnlyCommand,
} from "./watchdog.mjs";
import {
  createWorktree,
  inspectWorktreeDiff,
  mergeWorktree,
  removeWorktree,
} from "./worktree.mjs";

export const BLIND_REVIEW_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "verdict",
    "summary",
    "blockingBugs",
    "missingEdgeCases",
    "scopeViolations",
  ],
  properties: {
    verdict: {
      type: "string",
      enum: ["approve", "request_changes", "needs_discussion"],
    },
    summary: { type: "string" },
    blockingBugs: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["file", "line", "issue", "fix"],
        properties: {
          file: { type: "string" },
          line: { type: ["integer", "null"] },
          issue: { type: "string" },
          fix: { type: "string" },
        },
      },
    },
    missingEdgeCases: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["area", "detail"],
        properties: {
          area: { type: "string" },
          detail: { type: "string" },
        },
      },
    },
    scopeViolations: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["file", "reason"],
        properties: {
          file: { type: "string" },
          reason: { type: "string" },
        },
      },
    },
  },
};

export function buildTurnInputItems({ prompt, images = [], mentions = [], cwd = null } = {}) {
  const input = [{ type: "text", text: String(prompt || "") }];

  if (Array.isArray(images)) {
    for (const img of images) {
      if (!img) continue;
      if (typeof img === "string" && img.trim()) {
        const resolved = path.isAbsolute(img.trim())
          ? img.trim()
          : path.resolve(cwd || process.cwd(), img.trim());
        input.push({ type: "localImage", path: resolved });
      } else if (typeof img === "object" && img.path) {
        const resolved = path.isAbsolute(String(img.path).trim())
          ? String(img.path).trim()
          : path.resolve(cwd || process.cwd(), String(img.path).trim());
        input.push({
          type: "localImage",
          path: resolved,
          ...(img.detail ? { detail: img.detail } : {}),
        });
      }
    }
  }

  if (Array.isArray(mentions)) {
    for (const m of mentions) {
      if (!m) continue;
      if (typeof m === "string" && m.trim()) {
        const raw = m;
        const resolved = path.isAbsolute(raw)
          ? raw
          : path.resolve(cwd || process.cwd(), raw);
        input.push({
          type: "mention",
          name: path.basename(resolved),
          path: resolved,
        });
      } else if (typeof m === "object" && m.path) {
        const raw = String(m.path);
        const resolved = path.isAbsolute(raw)
          ? raw
          : path.resolve(cwd || process.cwd(), raw);
        input.push({
          type: "mention",
          name: m.name ? String(m.name).trim() : path.basename(resolved),
          path: resolved,
        });
      }
    }
  }

  return input;
}

export function tryParseStructuredReview(text) {
  if (!text || typeof text !== "string") return null;
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === "object" && typeof parsed.verdict === "string") {
      return {
        verdict: parsed.verdict,
        summary: String(parsed.summary || ""),
        blockingBugs: Array.isArray(parsed.blockingBugs) ? parsed.blockingBugs : [],
        missingEdgeCases: Array.isArray(parsed.missingEdgeCases)
          ? parsed.missingEdgeCases
          : [],
        scopeViolations: Array.isArray(parsed.scopeViolations)
          ? parsed.scopeViolations
          : [],
      };
    }
  } catch {
    // Non-JSON free-form review text
  }
  return null;
}

export const ASK_SUPERVISOR_TOOL_SPEC = {
  type: "function",
  name: "ask_supervisor",
  description:
    "Pause and ask your supervising architect (Antigravity) for guidance when requirements are ambiguous, there is an architectural tradeoff, you want confirmation before a broad change, or you are stuck after 2 failed attempts.",
  inputSchema: {
    type: "object",
    properties: {
      question: {
        type: "string",
        description: "The specific decision or question for the supervisor.",
      },
      context: {
        type: "string",
        description: "Concise context: files inspected, error seen, or progress so far.",
      },
      options: {
        type: "array",
        items: { type: "string" },
        description: "Candidate approaches or options you recommend.",
      },
    },
    required: ["question"],
  },
};

export const SUBMIT_PLAN_TOOL_SPEC = {
  type: "function",
  name: "submit_plan",
  description:
    "MANDATORY PHASE GATE: Call this BEFORE modifying any file or running mutating commands. Execution pauses synchronously until your supervising architect approves or adjusts your blueprint.",
  inputSchema: {
    type: "object",
    required: ["steps", "filesToModify"],
    properties: {
      summary: {
        type: "string",
        description: "One-sentence summary of the overall approach.",
      },
      steps: {
        type: "array",
        items: { type: "string" },
        description: "Ordered concrete implementation steps.",
      },
      filesToModify: {
        type: "array",
        items: { type: "string" },
        description: "Exact workspace-relative files you plan to create or modify.",
      },
      risks: {
        type: "array",
        items: { type: "string" },
        description: "Key edge cases, tradeoffs, or regression risks.",
      },
      verification: {
        type: "array",
        items: { type: "string" },
        description: "Exact commands you plan to run to verify the change.",
      },
    },
  },
};

export const STANDARD_DELIVERY_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "summary",
    "changedFiles",
    "publicApiChanges",
    "verificationCommandsRun",
    "risks",
  ],
  properties: {
    summary: {
      type: "string",
      description: "Concise 1-3 sentence summary of what was implemented or fixed.",
    },
    changedFiles: {
      type: "array",
      items: { type: "string" },
      description: "Workspace-relative file paths created, modified, or deleted.",
    },
    publicApiChanges: {
      type: "array",
      items: { type: "string" },
      description: "Exported functions, types, routes, CLI flags, or schema changes.",
    },
    verificationCommandsRun: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["command", "passed", "notes"],
        properties: {
          command: { type: "string" },
          passed: { type: "boolean" },
          notes: { type: ["string", "null"] },
        },
      },
      description: "Verification commands actually executed after the final edit.",
    },
    risks: {
      type: "array",
      items: { type: "string" },
      description: "Remaining caveats, edge cases, or open questions for the supervisor.",
    },
  },
};

export function buildSupervisorDeveloperInstructions({
  mode = "balanced",
  allowedPaths = [],
  enableAskSupervisor = true,
  requirePlanApproval = false,
  verifyCommands = [],
  structuredDelivery = false,
  harnessPromptBlock = "",
  extraInstructions = "",
} = {}) {
  const lines = [
    "You are working as an engineering execution agent supervised in real time by a senior architect (Antigravity).",
    "Follow these collaboration rules:",
    requirePlanApproval
      ? "1. MANDATORY PHASE GATE: Before editing ANY file or running mutating commands, you MUST call the `submit_plan` tool with your concrete steps, exact `filesToModify`, and risks, and wait for synchronous supervisor approval."
      : "1. For any non-trivial task, publish a clear, concise plan before editing files so your supervisor can review the approach early.",
    "2. Keep changes strictly scoped to the task. Avoid unrelated refactors and never touch secrets or credential files unless explicitly authorized.",
  ];

  if (allowedPaths.length > 0) {
    lines.push(
      `3. Restrict file edits strictly to these allowed paths: ${allowedPaths.join(", ")}.`,
    );
  } else {
    lines.push("3. Restrict file edits strictly to the project workspace.");
  }

  if (enableAskSupervisor) {
    lines.push(
      "4. If requirements are ambiguous, you face an architectural tradeoff, or the same command/test fails twice, call the `ask_supervisor` tool instead of guessing or looping.",
    );
  }

  lines.push(
    "5. No defensive bloat or unnecessary checks: do NOT add speculative null/typeof guards, broad try/catch blocks that swallow errors, `@ts-ignore`/`eslint-disable`/`as any` bypasses, skipped tests, or repetitive redundant shell checks. Fail fast and write clean, minimal, idiomatic code.",
    "6. You may receive short, direct mid-turn steering or interrupt-redo messages from your supervisor — treat them as highest-priority course corrections and redo immediately without argument.",
    "7. Keep explanations concise.",
  );

  if (Array.isArray(verifyCommands) && verifyCommands.length > 0) {
    lines.push(
      `8. COMPLETION GATE: After your final file edit, you MUST execute and pass all required verification commands before finishing: ${verifyCommands.join(" ; ")}.`,
    );
  }

  if (structuredDelivery) {
    lines.push(
      "9. TYPED DELIVERY CONTRACT: Your final response MUST conform strictly to the JSON outputSchema (summary, changedFiles, publicApiChanges, verificationCommandsRun, risks).",
    );
  }

  if (mode === "strict") {
    lines.push(
      "Strict supervision mode is active: keep edits atomic and explain intent clearly before running commands.",
    );
  }

  if (harnessPromptBlock && harnessPromptBlock.trim()) {
    lines.push("", harnessPromptBlock.trim());
  }

  if (extraInstructions && extraInstructions.trim()) {
    lines.push("", "Additional supervisor instructions:", extraInstructions.trim());
  }

  return lines.join("\n");
}

function defaultApprovalPolicyForMode(mode) {
  if (mode === "strict") return "untrusted";
  if (mode === "autonomous") return "on-request";
  // Balanced mode routes untrusted commands/writes through our fast zero-token local classifier:
  // normal workspace edits & safe dev commands auto-approve in <1ms; dangerous/out-of-scope actions pause for supervisor review.
  return "untrusted";
}

export function isWriterLockError(err) {
  const msg = String(err?.message || err || "");
  return /already has an active writer/i.test(msg);
}

const VALID_SERVICE_TIERS = new Set(["default", "flex", "priority"]);

export function normalizeServiceTier(value) {
  if (value === undefined || value === null) return null;
  const clean = String(value).trim().toLowerCase();
  if (!clean) return null;
  if (!VALID_SERVICE_TIERS.has(clean)) {
    throw new Error(
      `Invalid serviceTier "${value}". Expected one of: ${[...VALID_SERVICE_TIERS].join(", ")}.`,
    );
  }
  return clean;
}

function normalizeSemverTag(v) {
  if (!v) return null;
  const clean = String(v).trim().replace(/^v(?=\d)/i, "");
  return clean || null;
}

export function compareSemver(a, b) {
  const pa = normalizeSemverTag(a);
  const pb = normalizeSemverTag(b);
  if (!pa || !pb) return null;
  const re = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/;
  const ma = pa.match(re);
  const mb = pb.match(re);
  if (!ma || !mb) return null;
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  const preA = ma[4] || null;
  const preB = mb[4] || null;
  if (!preA && !preB) return 0;
  if (preA && !preB) return -1; // prerelease < release
  if (!preA && preB) return 1;
  const partsA = preA.split(".");
  const partsB = preB.split(".");
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i += 1) {
    const xa = partsA[i];
    const xb = partsB[i];
    if (xa === undefined) return -1;
    if (xb === undefined) return 1;
    const na = /^\d+$/.test(xa) ? Number(xa) : null;
    const nb = /^\d+$/.test(xb) ? Number(xb) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na < nb ? -1 : 1;
    } else if (xa !== xb) {
      return xa < xb ? -1 : 1;
    }
  }
  return 0;
}

export function detectDaemonVersionDrift(daemonProbe) {
  if (!daemonProbe || daemonProbe.status !== "running") return null;
  const cliVersion = normalizeSemverTag(daemonProbe.cliVersion);
  const appServerVersion = normalizeSemverTag(daemonProbe.appServerVersion);
  if (!cliVersion || !appServerVersion || cliVersion === appServerVersion) {
    return null;
  }
  const cmp = compareSemver(appServerVersion, cliVersion);
  // Only warn when the running daemon is strictly older than the installed CLI.
  // A managed daemon newer than the bundled CLI (e.g., 0.177.3 > 0.177.1) is healthy.
  if (cmp === null || cmp >= 0) {
    return null;
  }
  return {
    drifted: true,
    cliVersion,
    appServerVersion,
    recommendedCommand: "codex app-server daemon update",
    message: `Running codex app-server daemon (${appServerVersion}) is behind installed Codex CLI (${cliVersion}). Stale daemons can hide newly released models via client-versioned models_cache.json; run \`codex app-server daemon update\` once active turns finish.`,
  };
}

export class SupervisorService {
  constructor(options = {}) {
    this.defaultMode =
      options.defaultMode || process.env.CODEX_SUPERVISOR_MODE || "balanced";
    this.defaultServiceTier = normalizeServiceTier(
      options.defaultServiceTier ?? process.env.CODEX_SUPERVISOR_SERVICE_TIER ?? null,
    );
    this.defaultAutoCompactPercent = parseThresholdSetting(
      options.defaultAutoCompactPercent ?? process.env.CODEX_SUPERVISOR_AUTO_COMPACT_PERCENT,
      DEFAULT_AUTO_COMPACT_PERCENT,
      { min: 10, max: 95, allowZero: true },
    );
    this.defaultAutoCompactMaxTokens = parseThresholdSetting(
      options.defaultAutoCompactMaxTokens ?? process.env.CODEX_SUPERVISOR_AUTO_COMPACT_MAX_TOKENS,
      DEFAULT_AUTO_COMPACT_MAX_TOKENS,
      { min: 1000, max: 2000000, allowZero: true },
    );
    this.defaultRotateAfterCompactions = parseThresholdSetting(
      options.defaultRotateAfterCompactions ?? process.env.CODEX_SUPERVISOR_ROTATE_AFTER_COMPACTIONS,
      DEFAULT_ROTATE_AFTER_COMPACTIONS,
      { min: 1, max: 100, allowZero: true },
    );
    this.defaultHeartbeatSec =
      Number(
        options.defaultHeartbeatSec ??
          process.env.CODEX_SUPERVISOR_HEARTBEAT_SEC,
      ) || 120;
    this.defaultStallSec =
      options.defaultStallSec !== undefined
        ? Number(options.defaultStallSec)
        : process.env.CODEX_SUPERVISOR_STALL_SEC !== undefined
          ? Number(process.env.CODEX_SUPERVISOR_STALL_SEC)
          : 120;
    this.harness =
      options.harness ||
      new HarnessStore({ globalPath: options.globalHarnessPath });
    this.client =
      options.client ||
      new CodexAppServerClient({
        transportMode: options.transportMode,
        socketPath: options.socketPath,
        wsUrl: options.wsUrl,
        codexBin: options.codexBin,
      });

    this.monitors = new Map(); // threadId -> ThreadMonitor
    this.writerLockedThreads = new Set(); // threadIds known to be locked by another writer (e.g. Codex Desktop)
    this.threadConfigOverrides = new Map(); // threadId -> { model, effort } chosen via UI before next turn
    this.requestCounter = 1;
    this.requestIndex = new Map(); // requestId -> threadId
    this.connectionEpoch = 1;
    this._modelCatalogCache = {
      expiresAt: 0,
      data: null,
    };
    this._accountQuotaCache = {
      expiresAt: 0,
      data: null,
    };
    this.daemonListCacheTtlMs =
      options.daemonListCacheTtlMs !== undefined
        ? Number(options.daemonListCacheTtlMs)
        : 2000;
    this._daemonListCache = {
      expiresAt: 0,
      limit: 0,
      loadedIds: new Set(),
      daemonThreadsRaw: [],
    };
    this.runtimeStatePath =
      options.runtimeStatePath === null
        ? null
        : options.runtimeStatePath ||
          (process.env.CODEX_SUPERVISOR_RUNTIME_STATE
            ? path.resolve(process.env.CODEX_SUPERVISOR_RUNTIME_STATE)
            : path.join(
                path.dirname(this.harness.globalPath),
                "runtime",
                `pid-${process.pid}.json`,
              ));

    this._bindClientEvents();
  }

  _invalidateDaemonListCache() {
    this._daemonListCache.expiresAt = 0;
  }

  _removeOwnRuntimeStateFile() {
    if (!this.runtimeStatePath) return;
    try {
      if (!fs.existsSync(this.runtimeStatePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.runtimeStatePath, "utf8"));
      if (raw?.pid === process.pid) {
        fs.unlinkSync(this.runtimeStatePath);
      }
    } catch {
      // Ignore cleanup failures
    }
  }

  _persistRuntimeState() {
    if (!this.runtimeStatePath) return;
    const dir = path.dirname(this.runtimeStatePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const sessions = [...this.monitors.values()].map((m) => ({
      threadId: m.threadId,
      name: m.name || null,
      cwd: m.cwd,
      repoRoot: m.worktreeInfo?.repoRoot || null,
      turnStatus: m.turnStatus,
      pendingCount: m.pendingRequests.size,
      failureSignalCount: m.failureSignals.length,
      suggestRecordLesson:
        m.turnStatus !== "inProgress" && m.failureSignals.length > 0,
      updatedAt: m.lastActivityAt || m.createdAt,
    }));
    const payload = {
      pid: process.pid,
      updatedAt: Date.now(),
      sessions,
    };
    const tmp = `${this.runtimeStatePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmp, this.runtimeStatePath);
  }

  _handleHarnessGuardHit({ lessonId, cwd }) {
    this.harness.recordGuardHit({ lessonId, cwd });
  }

  _handleMonitorTurnCompleted({ threadId, status }) {
    this._invalidateDaemonListCache();
    this._accountQuotaCache.expiresAt = 0;
    this._persistRuntimeState();
    const monitor = this.monitors.get(threadId);
    if (!monitor) return;

    // 1. If this was a blind-review thread, attach parsed report onto the source thread!
    if (monitor.reviewSourceThreadId) {
      const sourceMonitor = this.monitors.get(monitor.reviewSourceThreadId);
      const latestText =
        monitor.agentMessages[monitor.agentMessages.length - 1]?.text ||
        monitor.currentAgentMessage ||
        "";
      const parsed = tryParseStructuredReview(latestText);
      const report = {
        reviewerThreadId: threadId,
        sourceThreadId: monitor.reviewSourceThreadId,
        status,
        completedAt: Date.now(),
        structured: parsed,
        rawText: latestText.slice(0, 12000),
      };
      monitor.lastReviewReport = report;
      if (sourceMonitor) {
        sourceMonitor.lastReviewReport = report;
        sourceMonitor.recordEvent("blind_review_completed", {
          reviewerThreadId: threadId,
          verdict: parsed?.verdict || status,
          blockingBugCount: parsed?.blockingBugs?.length || 0,
        });
        if (
          monitor.autoArchiveOnComplete &&
          !monitor._autoArchived &&
          (status === "completed" || status === "failed" || status === "interrupted")
        ) {
          monitor._autoArchived = true;
          this.closeSession({
            threadId,
            interruptIfRunning: false,
            archive: true,
            removeWorktree: false,
          })
            .then(() => {
              sourceMonitor.recordEvent("blind_review_archived", {
                reviewerThreadId: threadId,
              });
            })
            .catch((err) => {
              monitor._autoArchived = false;
              sourceMonitor.recordEvent("blind_review_archive_failed", {
                reviewerThreadId: threadId,
                error: err?.message || String(err),
              });
            });
        }
      }
    }

    // 2. Optional dual-threshold autoCompact at turn boundary (percentage OR token cap)
    if (
      monitor.autoCompact &&
      status === "completed" &&
      !monitor.compactionInFlight &&
      monitor.shouldCompactContext().triggered
    ) {
      this.compactSession({ threadId, reanchor: true }).catch((err) => {
        monitor.recordEvent("auto_compact_failed", { error: err.message });
      });
    }
  }

  _handleCompletionGateReject({ threadId, missingCommands, attempt, maxVerifyRetries }) {
    const monitor = this.monitors.get(threadId);
    if (!monitor) return;
    const bouncePrompt = [
      `[Completion Gate ${attempt}/${maxVerifyRetries}] You modified files without passing required verification command(s) after your final edit: ${missingCommands.join(" ; ")}.`,
      `Run each command separately: ${missingCommands.join(", ")}, fix any failures, and only finish once every verification command exits 0 after your final edit.`,
    ].join("\n");

    this.dispatch({
      threadId,
      prompt: bouncePrompt,
      snapshot: false,
      _isVerifyRetry: true,
    }).catch((err) => {
      // P1-4: surface verification_failed anomaly instead of falsely emitting turn_completed!
      const errMsg = err?.message || String(err);
      monitor.turnStatus = "failed";
      monitor.turnCompletedAt = Date.now();
      monitor.turnError = { message: `Completion Gate retry dispatch failed: ${errMsg}` };
      monitor.recordEvent("completion_gate_bounce_failed", {
        error: errMsg,
        missingCommands,
      });
      monitor.pushTrigger("anomaly", {
        anomalyType: "verification_failed",
        missingCommands,
        error: errMsg,
        message: `Completion Gate failed to re-dispatch verification (${missingCommands.join(", ")}): ${errMsg}`,
      });
    });
  }

  _createThreadMonitor(config) {
    return new ThreadMonitor({
      ...config,
      onAutoInterrupt: ({ threadId: tid, turnId: activeTid }) =>
        this._fireAutoInterrupt(tid, activeTid),
      onHarnessGuardHit: (info) => this._handleHarnessGuardHit(info),
      onTurnCompleted: (info) => this._handleMonitorTurnCompleted(info),
      onCompletionGateReject: (info) => this._handleCompletionGateReject(info),
      onRequestResolved: (reqKey) => {
        this.requestIndex.delete(reqKey);
      },
      onStateChange: () => {
        this._invalidateDaemonListCache();
        this._persistRuntimeState();
      },
    });
  }

  _bindClientEvents() {
    this.client.on("connected", () => {
      this.connectionEpoch += 1;
    });

    this.client.on("notification", ({ method, params }) => {
      if (method === "account/rateLimits/updated" && params) {
        const normalized = this._normalizeAccountQuota(params);
        if (normalized) {
          this._accountQuotaCache = {
            expiresAt: Date.now() + 30_000,
            data: normalized,
          };
        }
        return;
      }
      const threadId = params?.threadId || params?.thread?.id;
      if (!threadId) return;
      const monitor = this.monitors.get(threadId);
      if (!monitor) return; // Never touch unrelated threads on the shared daemon
      monitor.handleNotification(method, params);
    });

    this.client.on("serverRequest", ({ id, method, params }) => {
      const threadId = params?.threadId;
      if (!threadId) return;
      const monitor = this.monitors.get(threadId);
      if (!monitor) return; // Never interfere with unrelated threads on the shared daemon

      const requestKey = `req_${this.requestCounter++}`;
      const outcome = monitor.handleServerRequest(id, method, params, requestKey);

      if (outcome.autoHandled) {
        try {
          this.client.respondServerRequest(id, outcome.response);
        } catch (err) {
          monitor.recordEvent("auto_approve_send_failed", {
            rpcId: id,
            error: err?.message || String(err),
          });
        }
      } else if (outcome.pendingRequest) {
        outcome.pendingRequest.connectionEpoch = this.connectionEpoch;
        this.requestIndex.set(requestKey, threadId);
      }
    });

    this.client.on("disconnected", (reason) => {
      this.connectionEpoch += 1;
      for (const monitor of this.monitors.values()) {
        // P1-6: invalidate stale pending requests belonging to the dropped transport connection
        const cleared = monitor.invalidateStalePendingRequests(`daemon_disconnected:${reason}`);
        for (const reqKey of cleared) {
          this.requestIndex.delete(reqKey);
        }
        monitor.recordEvent("daemon_disconnected", { reason });
        if (monitor.turnStatus === "inProgress") {
          monitor.pushTrigger("error", {
            error: `Lost connection to codex app-server (${reason})`,
          });
        }
      }
    });
  }

  _getMonitorOrThrow(threadId) {
    const monitor = this.monitors.get(threadId);
    if (!monitor) {
      throw new Error(
        `Thread ${threadId} is not currently supervised. Start or attach to it with codex_session_start first.`,
      );
    }
    return monitor;
  }

  async status({ includeDaemonThreads = false, limit = 10 } = {}) {
    const daemonProbe = this.client.transportMode === "daemon" && process.platform !== "win32"
      ? await probeDaemonInfo(this.client.codexBin)
      : { status: "not_applicable" };
    let connection = this.client.getConnectionInfo();
    let connectError = null;

    if (!connection.connected) {
      try {
        await this.client.ensureConnected();
        connection = this.client.getConnectionInfo();
      } catch (err) {
        connectError = err?.message || String(err);
      }
    }

    const daemonVersionDrift = detectDaemonVersionDrift(daemonProbe);
    const result = {
      connection,
      connectError,
      localDaemonProbe: daemonProbe,
      daemonVersionDrift,
      defaults: {
        mode: this.defaultMode,
        serviceTier: this.defaultServiceTier,
        autoCompactPercent: this.defaultAutoCompactPercent,
        autoCompactMaxTokens: this.defaultAutoCompactMaxTokens,
        rotateAfterCompactions: this.defaultRotateAfterCompactions,
        heartbeatSec: this.defaultHeartbeatSec,
        stallSec: this.defaultStallSec,
        transport: this.client.transportMode,
        globalHarnessPath: this.harness.globalPath,
      },
      supervisedSessions: [...this.monitors.values()].map((m) =>
        m.getBriefSummary(),
      ),
    };

    if (includeDaemonThreads && connection.connected) {
      const listResp = await this.client.request("thread/list", {
        limit: Math.max(1, Math.min(50, Number(limit) || 10)),
      });
      result.daemonThreads = (listResp?.data || []).map((t) => ({
        id: t.id,
        name: t.name || null,
        cwd: t.cwd || null,
        preview: t.preview ? String(t.preview).slice(0, 140) : null,
        updatedAt: t.updatedAt || null,
        supervisedByMe: this.monitors.has(t.id),
      }));
    }

    return result;
  }

  async startSession(args = {}) {
    await this.client.ensureConnected();

    const existingMonitor = args.threadId ? this.monitors.get(args.threadId) : null;
    const mode = args.mode ?? existingMonitor?.mode ?? this.defaultMode;
    const heartbeatSec = Number(args.heartbeatSec ?? existingMonitor?.heartbeatSec ?? this.defaultHeartbeatSec);
    const stallSec = Number(args.stallSec ?? existingMonitor?.stallSec ?? this.defaultStallSec);
    const sandbox = args.sandbox ?? existingMonitor?.sandbox ?? "workspace-write";
    const approvalPolicy = args.approvalPolicy ?? existingMonitor?.approvalPolicy ?? defaultApprovalPolicyForMode(mode);
    const allowedPaths = args.allowedPaths?.filter(Boolean) ?? existingMonitor?.allowedPaths ?? [];
    const attached = Boolean(args.threadId);
    const effectiveAskSupervisor = existingMonitor?.askSupervisorEnabled ?? (!attached && (args.enableAskSupervisor ?? true));
    const effectiveRequirePlanApproval = existingMonitor?.requirePlanApproval ?? (!attached && Boolean(args.requirePlanApproval));
    const verifyCommands = args.verifyCommands?.map(c => c.trim()).filter(Boolean) ?? existingMonitor?.verifyCommands ?? [];
    const maxVerifyRetries = Number(args.maxVerifyRetries ?? existingMonitor?.maxVerifyRetries ?? 2);
    const structuredDelivery = args.structuredDelivery ?? existingMonitor?.structuredDelivery ?? false;
    const useHarness = args.useHarness ?? true;
    const autoCompact = args.autoCompact ?? existingMonitor?.autoCompact ?? false;
    const autoCompactPercent = parseThresholdSetting(
      args.autoCompactPercent ?? existingMonitor?.autoCompactPercent,
      this.defaultAutoCompactPercent,
      { min: 10, max: 95, allowZero: true },
    );
    const autoCompactMaxTokens = parseThresholdSetting(
      args.autoCompactMaxTokens ?? existingMonitor?.autoCompactMaxTokens,
      this.defaultAutoCompactMaxTokens,
      { min: 1000, max: 2000000, allowZero: true },
    );
    const rotateAfterCompactions = parseThresholdSetting(
      args.rotateAfterCompactions ?? existingMonitor?.rotateAfterCompactions,
      this.defaultRotateAfterCompactions,
      { min: 1, max: 100, allowZero: true },
    );
    const upgradedToAutonomous =
      Boolean(existingMonitor) &&
      existingMonitor.mode !== "autonomous" &&
      mode === "autonomous";
    const serviceTier =
      args.serviceTier !== undefined
        ? normalizeServiceTier(args.serviceTier)
        : existingMonitor && (existingMonitor.serviceTier || !upgradedToAutonomous)
          ? existingMonitor.serviceTier
          : this.defaultServiceTier || (mode === "autonomous" ? "default" : null);
    let cwd = path.resolve(args.cwd ?? existingMonitor?.cwd ?? process.cwd());
    let worktreeInfo = args._inheritWorktreeInfo || null;

    if (!attached && !worktreeInfo && args.worktree) {
      worktreeInfo = await createWorktree({
        repoCwd: cwd,
        slug: args.worktreeSlug || null,
        name: args.name || null,
        baseRef: args.baseRef || "HEAD",
      });
      cwd = worktreeInfo.worktreePath;
    } else if (worktreeInfo?.worktreePath) {
      cwd = worktreeInfo.worktreePath;
    }

    const compiledHarness = useHarness
      ? this.harness.compileForSession(worktreeInfo?.repoRoot || cwd, {
          maxRules: args.harnessMaxRules ?? 15,
          maxChars: args.harnessMaxChars ?? 2400,
          allowedPaths,
          prompt: args.initialPrompt || args.prompt || args.extraInstructions || "",
          tags: args.tags || [],
        })
      : {
          selectedLessons: [],
          promptBlock: "",
          runtimeGuards: {
            commandGuards: [],
            forbidPathGuards: [],
            forbidDiffGuards: [],
          },
          routing: { stackTags: [], routedByContext: false },
          paths: { globalHarnessPath: this.harness.globalPath, projectHarnessPath: null },
        };

    const developerInstructions = buildSupervisorDeveloperInstructions({
      mode,
      allowedPaths,
      enableAskSupervisor: effectiveAskSupervisor,
      requirePlanApproval: effectiveRequirePlanApproval,
      verifyCommands,
      structuredDelivery,
      harnessPromptBlock: compiledHarness.promptBlock,
      extraInstructions: args.extraInstructions || "",
    });

    const dynamicTools = [];
    if (effectiveAskSupervisor) dynamicTools.push(ASK_SUPERVISOR_TOOL_SPEC);
    if (effectiveRequirePlanApproval) dynamicTools.push(SUBMIT_PLAN_TOOL_SPEC);

    let threadResp;

    if (args.threadId) {
      const resumeParams = {
        threadId: args.threadId,
        cwd: args.cwd || existingMonitor ? cwd : null,
        model: args.model ?? existingMonitor?.model ?? null,
        config: { model_reasoning_effort: args.effort ?? existingMonitor?.effort ?? undefined },
        sandbox,
        approvalPolicy,
        developerInstructions,
      };
      if (serviceTier) {
        resumeParams.serviceTier = serviceTier;
      }
      try {
        threadResp = await this.client.request("thread/resume", resumeParams);
        this.writerLockedThreads.delete(args.threadId);
      } catch (err) {
        if (isWriterLockError(err)) {
          this.writerLockedThreads.add(args.threadId);
        }
        throw err;
      }
    } else {
      const startParams = {
        cwd,
        model: args.model || null,
        sandbox,
        approvalPolicy,
        developerInstructions,
        dynamicTools: dynamicTools.length > 0 ? dynamicTools : null,
        ephemeral: args.ephemeral ?? false,
        threadSource: args.threadSource ?? "user",
        sessionStartSource: args.sessionStartSource ?? "startup",
        projectId: args.projectId || null,
        serviceName: "antigravity-codex-supervisor",
      };
      if (args.effort) {
        startParams.config = { model_reasoning_effort: String(args.effort).trim() };
      }
      if (serviceTier) {
        startParams.serviceTier = serviceTier;
      }
      threadResp = await this.client.request("thread/start", startParams);
    }

    const thread = threadResp?.thread || {};
    const threadId = thread.id || args.threadId;
    if (!threadId) {
      throw new Error("codex app-server did not return a thread.id");
    }

    const finalName =
      args.name ||
      (worktreeInfo ? `wt:${worktreeInfo.slug}` : null) ||
      thread.name ||
      null;

    if (args.name || worktreeInfo) {
      await this.client.request("thread/name/set", {
        threadId,
        name: String(finalName),
      });
    }

    const resolvedCwd = threadResp?.cwd || thread.cwd || cwd;
    const prevOverride = this.threadConfigOverrides.get(threadId) || null;
    const resolvedModel =
      args.model || existingMonitor?.model || prevOverride?.model || threadResp?.model || null;
    const resolvedEffort =
      args.effort || existingMonitor?.effort || prevOverride?.effort || threadResp?.reasoningEffort || null;

    // P1-10: Idempotent re-attach — reuse existing monitor in place instead of clobbering snapshots/waiters/pending!
    let monitor = existingMonitor;
    if (monitor) {
      monitor.name = finalName || monitor.name;
      monitor.cwd = resolvedCwd || monitor.cwd;
      monitor.model = resolvedModel || monitor.model;
      monitor.effort = resolvedEffort || monitor.effort;
      monitor.serviceTier = serviceTier;
      monitor.sandbox = sandbox;
      monitor.mode = mode;
      monitor.heartbeatSec = heartbeatSec;
      monitor.stallSec = stallSec;
      if (Array.isArray(args.allowedPaths)) {
        monitor.allowedPaths = allowedPaths;
      }
      monitor.harnessGuards = compiledHarness.runtimeGuards;
      monitor.injectedLessonIds = compiledHarness.selectedLessons.map((l) => l.id);
      if (args.verifyCommands !== undefined) {
        monitor.setVerifyContract({
          verifyCommands,
          maxVerifyRetries,
          structuredDelivery,
        });
      }
      monitor.maxVerifyRetries = maxVerifyRetries;
      monitor.structuredDelivery = structuredDelivery;
      monitor.autoCompact = autoCompact;
      monitor.autoCompactPercent = autoCompactPercent;
      monitor.autoCompactMaxTokens = autoCompactMaxTokens;
      monitor.rotateAfterCompactions = rotateAfterCompactions;
      if (args.shortPollThresholdMs !== undefined) {
        monitor.shortPollThresholdMs = parseThresholdSetting(
          args.shortPollThresholdMs,
          monitor.shortPollThresholdMs,
          { min: 1000, max: 600000, allowZero: true },
        );
      }
      if (args.maxShortPollsInWindow !== undefined) {
        monitor.maxShortPollsInWindow = parseThresholdSetting(
          args.maxShortPollsInWindow,
          monitor.maxShortPollsInWindow,
          { min: 2, max: 100, allowZero: false },
        );
      }
    } else {
      monitor = this._createThreadMonitor({
        threadId,
        name: finalName,
        cwd: resolvedCwd,
        model: resolvedModel,
        effort: resolvedEffort,
        serviceTier,
        sandbox,
        mode,
        heartbeatSec,
        stallSec,
        allowedPaths,
        maxDiffLines: args.maxDiffLines,
        maxConsecutiveCmdFailures: args.maxConsecutiveCmdFailures,
        extraDangerousPatterns: args.extraDangerousPatterns,
        harnessGuards: compiledHarness.runtimeGuards,
        injectedLessonIds: compiledHarness.selectedLessons.map((l) => l.id),
        autoInterruptOn: args.autoInterruptOn,
        askSupervisorEnabled: effectiveAskSupervisor,
        requirePlanApproval: effectiveRequirePlanApproval,
        verifyCommands,
        maxVerifyRetries,
        structuredDelivery,
        autoCompact,
        autoCompactPercent,
        autoCompactMaxTokens,
        rotateAfterCompactions,
        shortPollThresholdMs: args.shortPollThresholdMs,
        shortPollWindowMs: args.shortPollWindowMs,
        maxShortPollsInWindow: args.maxShortPollsInWindow,
        autoArchiveOnComplete: Boolean(args.autoArchiveOnComplete),
        worktreeInfo,
        reviewSourceThreadId: args.reviewSourceThreadId || null,
      });
      monitor.originator = thread.originator || (attached ? null : "codex-supervisor");
      monitor.forkedFromId = thread.forkedFromId || null;
      this.monitors.set(threadId, monitor);
    }
    monitor.approvalPolicy = approvalPolicy;
    this.writerLockedThreads.delete(threadId);
    this._invalidateDaemonListCache();
    this._persistRuntimeState();

    // When attaching to an existing daemon thread, hydrate any currently running turn
    // so turnStatus, activeTurnId, and active commandExecution are known immediately.
    if (attached && !existingMonitor) {
      let latestTurn = null;
      const resumedTurns = Array.isArray(thread.turns) ? thread.turns : [];
      if (resumedTurns.length > 0) {
        latestTurn =
          [...resumedTurns].reverse().find((t) => t?.status === "inProgress") ||
          resumedTurns[resumedTurns.length - 1];
      }
      if (!latestTurn || latestTurn.status !== "inProgress") {
        try {
          const turnsRes = await this.client.request("thread/turns/list", {
            threadId,
            limit: 2,
            itemsView: "full",
            sortDirection: "desc",
          });
          const descTurns = Array.isArray(turnsRes?.data) ? turnsRes.data : [];
          const runningTurn = descTurns.find((t) => t?.status === "inProgress");
          if (runningTurn) {
            latestTurn = runningTurn;
          } else if (!latestTurn && descTurns[0]) {
            latestTurn = descTurns[0];
          }
        } catch (err) {
          monitor.recordEvent("turn_history_unavailable", { error: err.message });
        }
      }
      if (latestTurn) {
        monitor.hydrateTurn(latestTurn);
      }
    }

    return {
      threadId,
      attached,
      name: monitor.name,
      cwd: resolvedCwd,
      model: resolvedModel,
      serviceTier,
      sandbox,
      approvalPolicy,
      mode,
      heartbeatSec,
      stallSec,
      turnStatus: monitor.turnStatus,
      activeTurnId: monitor.activeTurnId,
      allowedPaths,
      autoInterruptOn: [...monitor.autoInterruptOn],
      askSupervisorEnabled: effectiveAskSupervisor,
      requirePlanApproval: effectiveRequirePlanApproval,
      verifyCommands,
      structuredDelivery,
      autoCompact,
      autoCompactPercent,
      autoCompactMaxTokens,
      rotateAfterCompactions,
      worktree: worktreeInfo,
      harnessApplied: {
        enabled: useHarness,
        lessonCount: compiledHarness.selectedLessons.length,
        injectedLessonIds: compiledHarness.selectedLessons.map((l) => l.id),
        commandGuardCount: compiledHarness.runtimeGuards.commandGuards.length,
        forbidPathGuardCount: compiledHarness.runtimeGuards.forbidPathGuards.length,
        forbidDiffGuardCount: compiledHarness.runtimeGuards.forbidDiffGuards?.length || 0,
        routing: compiledHarness.routing || null,
        ...compiledHarness.paths,
      },
      transport: this.client.getConnectionInfo().activeTransport,
      viewCommands: {
        liveBoard: this.client.getConnectionInfo().activeTransport === "daemon" ? "codex agents" : "codex_open_monitor",
        attachThread: `codex resume ${threadId}`,
      },
      note: attached
        ? "Attached to an existing Codex thread (dynamicTools only apply to new threads)."
        : worktreeInfo
          ? `Session started in isolated git worktree ${worktreeInfo.worktreePath} (branch ${worktreeInfo.branch}).`
          : "Session started on Codex app-server. Use codex_dispatch to send a task, then codex_watch to supervise.",
    };
  }

  async dispatch(args = {}) {
    const { threadId, prompt } = args;
    if (!threadId) throw new Error("threadId is required");
    if (!prompt || !String(prompt).trim()) throw new Error("prompt is required");

    const monitor = this._getMonitorOrThrow(threadId);
    const isVerifyRetry = Boolean(args._isVerifyRetry);
    if (Array.isArray(args.allowedPaths)) {
      monitor.allowedPaths = args.allowedPaths.filter(Boolean);
    }
    if (args.mode) {
      monitor.mode = args.mode;
    }

    if (!isVerifyRetry) {
      monitor.lastUserPrompt = String(prompt);
      if (
        Array.isArray(args.verifyCommands) ||
        args.maxVerifyRetries !== undefined ||
        args.structuredDelivery !== undefined
      ) {
        monitor.setVerifyContract({
          verifyCommands: args.verifyCommands,
          maxVerifyRetries: args.maxVerifyRetries,
          structuredDelivery: args.structuredDelivery,
        });
      } else if (monitor.verifyCommands.length > 0) {
        // Fresh user dispatch resets per-task verification counters while keeping session verifyCommands
        monitor.setVerifyContract({ verifyCommands: monitor.verifyCommands });
      }
      monitor.lastStructuredDelivery = null;
    }

    const targetCwd = args.cwd ? path.resolve(args.cwd) : monitor.cwd;

    // Zero-intrusion pre-turn git tree snapshot for atomic file + conversation rollback
    const workspace = await identifyWorkspace(targetCwd);
    const snapshot = args.snapshot === false ? null : await captureWorkspaceSnapshot(targetCwd, workspace);

    const input = buildTurnInputItems({
      prompt,
      images: args.images,
      mentions: args.mentions,
      cwd: targetCwd,
    });

    const useStructuredDelivery = Boolean(
      args.structuredDelivery ?? monitor.structuredDelivery,
    );
    const effectiveOutputSchema =
      args.outputSchema && typeof args.outputSchema === "object"
        ? args.outputSchema
        : useStructuredDelivery
          ? STANDARD_DELIVERY_OUTPUT_SCHEMA
          : null;

    const effectiveModel = args.model || monitor.model || null;
    // Per-turn effort override does NOT permanently overwrite monitor.effort so a single
    // high/max debugging turn automatically reverts to the session baseline on the next turn.
    const requestedTurnEffort = args.effort ? String(args.effort).trim() : null;
    if (requestedTurnEffort && !monitor.effort && this._modelCatalogCache?.data?.defaultEffort) {
      monitor.effort = this._modelCatalogCache.data.defaultEffort;
    }
    const effectiveEffort = requestedTurnEffort || monitor.effort || null;
    if (args.model) monitor.model = String(args.model).trim();
    monitor.lastTurnEffort = effectiveEffort;

    const turnParams = {
      threadId,
      input,
      cwd: targetCwd,
      model: effectiveModel,
      effort: effectiveEffort,
    };
    // Explicit `serviceTier: null` / `""` on dispatch omits per-turn tier fields (inherits the thread's tier)
    if (args.serviceTier !== undefined) {
      const requestedTurnTier = normalizeServiceTier(args.serviceTier);
      if (requestedTurnTier) {
        turnParams.serviceTierForTurn = requestedTurnTier;
      }
    } else if (monitor.serviceTier) {
      turnParams.serviceTier = monitor.serviceTier;
    }
    if (effectiveOutputSchema) {
      turnParams.outputSchema = effectiveOutputSchema;
    }

    const resp = await this.client.request("turn/start", turnParams);
    const turnId = resp?.turn?.id;
    if (!turnId) throw new Error("turn/start returned no turn ID");
    if (!monitor.sessionDispatched) {
      monitor.sessionBaseSnapshot = snapshot;
      monitor.sessionDispatched = true;
    }
    monitor.turnWorkspaces.set(turnId, { ...workspace, cwd: workspace.cwd ?? targetCwd });
    monitor.resetTurnTelemetry(turnId);
    if (snapshot?.available) {
      monitor.turnSnapshots.set(turnId, snapshot);
      if (monitor.turnSnapshots.size > 12) {
        const oldestKey = monitor.turnSnapshots.keys().next().value;
        monitor.turnSnapshots.delete(oldestKey);
      }
    }

    if (!isVerifyRetry) {
      monitor.recordUserMessage(String(prompt), turnId);
    }

    monitor.recordEvent(isVerifyRetry ? "completion_gate_bounced" : "dispatched", {
      turnId,
      promptPreview: String(prompt).slice(0, 200),
      attachmentCount: Math.max(0, input.length - 1),
      snapshotTree: snapshot?.available ? snapshot.treeSha.slice(0, 10) : null,
      verifyCommands: monitor.verifyCommands,
      structuredDelivery: Boolean(effectiveOutputSchema),
    });
    this._invalidateDaemonListCache();
    this._persistRuntimeState();

    return {
      threadId,
      turnId,
      status: resp?.turn?.status || "inProgress",
      mode: monitor.mode,
      effort: effectiveEffort,
      serviceTier: turnParams.serviceTierForTurn || turnParams.serviceTier || null,
      heartbeatSec: monitor.heartbeatSec,
      stallSec: monitor.stallSec,
      verifyCommands: [...monitor.verifyCommands],
      structuredDelivery: Boolean(effectiveOutputSchema),
      attachments: {
        images: input.filter((i) => i.type === "localImage").length,
        mentions: input.filter((i) => i.type === "mention").length,
      },
      snapshotCaptured: Boolean(snapshot?.available),
      snapshotError: snapshot?.reason ?? null,
      snapshotTree: snapshot?.available ? snapshot.treeSha : null,
      nextStep: `Call codex_watch(threadId="${threadId}") to wait quietly until plan_approval/plan_ready, approvals, anomalies/stalls, completion, or ${monitor.heartbeatSec}s quiet heartbeat.`,
    };
  }

  async watch(args = {}) {
    const { threadId, threadIds, waitSeconds, wakeOn } = args;

    // Multiplexed multi-thread watch: 1 architect supervising N Codex workers in parallel!
    if (Array.isArray(threadIds) && threadIds.length > 0) {
      const uniqueIds = [...new Set(threadIds.filter(Boolean))];
      if (uniqueIds.length === 0) {
        throw new Error("threadIds must contain at least one valid threadId");
      }
      if (uniqueIds.length === 1) {
        const singleMonitor = this._getMonitorOrThrow(uniqueIds[0]);
        const digest = await singleMonitor.watch({ waitSeconds, wakeOn });
        return {
          ...digest,
          wokenThreadId: uniqueIds[0],
          watchedThreadIds: uniqueIds,
          otherThreads: [],
        };
      }

      const monitors = uniqueIds.map((id) => this._getMonitorOrThrow(id));

      // P1-7: Share exact wakeOn matching across pendingRequests & triggers with single-thread watch()!
      const readyMonitor = monitors.find((m) => m.hasReadyWake(wakeOn));

      let winnerDigest;
      if (readyMonitor) {
        winnerDigest = await readyMonitor.watch({ waitSeconds, wakeOn });
      } else {
        const activeMonitors = monitors.filter((m) => m.turnStatus === "inProgress");
        if (activeMonitors.length === 0) {
          winnerDigest = await monitors[0].watch({ waitSeconds, wakeOn });
        } else {
          const controller = new AbortController();
          try {
            winnerDigest = await Promise.race(
              activeMonitors.map((m) =>
                m.watch({ waitSeconds, wakeOn, signal: controller.signal }).then((res) => {
                  if (!res?.aborted) {
                    controller.abort();
                  }
                  return res;
                }),
              ),
            );
          } finally {
            controller.abort();
          }
        }
      }

      const wokenThreadId = winnerDigest.threadId;
      const otherThreads = monitors
        .filter((m) => m.threadId !== wokenThreadId)
        .map((m) => m.getBriefSummary());

      return {
        ...winnerDigest,
        wokenThreadId,
        watchedThreadIds: uniqueIds,
        otherThreads,
      };
    }

    if (!threadId) throw new Error("threadId (or threadIds) is required");
    const monitor = this._getMonitorOrThrow(threadId);
    return monitor.watch({ waitSeconds, wakeOn });
  }

  async _fireAutoInterrupt(threadId, turnId) {
    const monitor = this._getMonitorOrThrow(threadId);
    try {
      for (const [reqKey, pending] of monitor.pendingRequests) {
        if (pending.turnId === turnId) await this._cancelPendingRequest(monitor, reqKey, pending);
      }
      await this.client.request("turn/interrupt", { threadId, turnId });
      monitor.confirmAutoInterrupt(turnId, true);
    } catch (err) {
      monitor.confirmAutoInterrupt(turnId, false, err.message);
    }
  }

  async steer(args = {}) {
    const { threadId, message, turnId } = args;
    if (!threadId) throw new Error("threadId is required");
    if (!message || !String(message).trim()) {
      throw new Error("message is required");
    }

    const monitor = this._getMonitorOrThrow(threadId);
    const strategy =
      args.strategy || (args.queueOnly ? "queue" : "interrupt");

    if (strategy !== "interrupt" && strategy !== "queue") {
      throw new Error(
        `Invalid steer strategy "${strategy}". Expected "interrupt" (default, aborts active command/turn immediately) or "queue" (waits for current tool/command to finish).`,
      );
    }

    const activeItem = monitor.activeItemId
      ? monitor.itemsById.get(monitor.activeItemId)
      : null;
    const previousActiveCommand =
      activeItem?.type === "commandExecution" ? activeItem.command : null;

    // Explicit opt-in queued mode: uses native turn/steer (does NOT abort an in-flight exec command)
    if (strategy === "queue") {
      const expectedTurnId = turnId || monitor.activeTurnId;
      if (!expectedTurnId || monitor.turnStatus !== "inProgress") {
        throw new Error(
          `No active in-progress turn to queue steer on thread ${threadId} (status=${monitor.turnStatus}). Use strategy="interrupt" or codex_dispatch instead.`,
        );
      }

      const steerInput = buildTurnInputItems({
        prompt: message,
        images: args.images,
        mentions: args.mentions,
        cwd: monitor.cwd,
      });

      const resp = await this.client.request("turn/steer", {
        threadId,
        expectedTurnId,
        input: steerInput,
      });

      monitor.recordEvent("supervisor_steered_queued", {
        turnId: expectedTurnId,
        message: String(message).slice(0, 300),
      });
      monitor.recordFailureSignal("supervisor_steered", {
        turnId: expectedTurnId,
        strategy: "queue",
        message: String(message),
      });

      return {
        threadId,
        turnId: resp?.turnId || expectedTurnId,
        modeUsed: "queued_turn_steer",
        steered: true,
        previousActiveCommand,
        warning: previousActiveCommand
          ? `A command is currently running (${previousActiveCommand}); queued turn/steer will wait until it finishes. Use strategy="interrupt" to abort it immediately.`
          : null,
        message: String(message),
        nextStep: `Queued guidance attached to active turn. Call codex_watch(threadId="${threadId}") to verify Codex adapts.`,
      };
    }

    // Default interrupt-first mode: immediately abort running command/turn via turn/interrupt,
    // wait specifically for that turnId to finish stopping, then start new turn with guidance.
    let interruptedTurnId = null;
    const requestedTurnId = turnId || null;
    const targetTurnId =
      requestedTurnId && !monitor.completedTurnIds.has(requestedTurnId)
        ? requestedTurnId
        : monitor.activeTurnId;

    const shouldInterrupt =
      Boolean(targetTurnId) &&
      !monitor.completedTurnIds.has(targetTurnId) &&
      (monitor.turnStatus === "inProgress" || targetTurnId === monitor.activeTurnId);

    if (shouldInterrupt) {
      interruptedTurnId = targetTurnId;
      for (const [reqKey, pending] of [...monitor.pendingRequests.entries()]) {
        if (pending.turnId === targetTurnId) {
          await this._cancelPendingRequest(monitor, reqKey, pending);
        }
      }

      const endPromise = monitor.waitForTurnEnd(targetTurnId, 5000);
      await this.client.request("turn/interrupt", {
        threadId,
        turnId: targetTurnId,
      });
      const stoppedConfirmed = await endPromise;
      if (!stoppedConfirmed) {
        monitor.recordEvent("interrupt_wait_timed_out", {
          turnId: targetTurnId,
          context: "steer",
        });
        throw new Error(
          `Timed out waiting for turn ${targetTurnId} to stop after turn/interrupt; refusing to dispatch concurrent steer.`,
        );
      }
    }

    monitor.recordEvent("supervisor_steered", {
      strategy: "interrupt",
      interruptedTurnId,
      previousActiveCommand,
      message: String(message).slice(0, 300),
    });
    monitor.recordFailureSignal("supervisor_steered", {
      turnId: interruptedTurnId,
      strategy: "interrupt",
      message: String(message),
    });

    const dispatched = await this.dispatch({
      threadId,
      prompt: String(message),
      images: args.images,
      mentions: args.mentions,
      model: args.model || undefined,
      effort: args.effort || undefined,
    });

    return {
      threadId,
      modeUsed: interruptedTurnId
        ? "interrupt_and_redirect"
        : "dispatched_idle_thread",
      interruptedTurnId,
      turnId: dispatched.turnId,
      previousActiveCommand,
      steered: true,
      message: String(message),
      nextStep: `Previous turn interrupted immediately and correction dispatched (turnId=${dispatched.turnId}). Call codex_watch(threadId="${threadId}") to monitor.`,
    };
  }

  async interrupt(args = {}) {
    const { threadId, turnId, followUpPrompt } = args;
    if (!threadId) throw new Error("threadId is required");

    const monitor = this._getMonitorOrThrow(threadId);
    if (turnId && monitor.completedTurnIds.has(turnId)) {
      return {
        threadId,
        interruptedTurnId: null,
        alreadyCompletedTurnId: turnId,
        turnStatus: monitor.turnStatus,
      };
    }

    const targetTurnId = turnId || monitor.activeTurnId;
    if (!targetTurnId) {
      throw new Error(`No active turnId found for thread ${threadId}`);
    }

    // Cancel any pending approvals on this turn cleanly before interrupting
    for (const [reqKey, pending] of [...monitor.pendingRequests.entries()]) {
      if (pending.turnId === targetTurnId) {
        await this._cancelPendingRequest(monitor, reqKey, pending);
      }
    }

    const endPromise = monitor.waitForTurnEnd(targetTurnId, 5000);
    await this.client.request("turn/interrupt", {
      threadId,
      turnId: targetTurnId,
    });
    monitor.recordEvent("supervisor_interrupted", { turnId: targetTurnId });
    monitor.recordFailureSignal("supervisor_interrupted", {
      turnId: targetTurnId,
      reason: args.reason || null,
      followUpPrompt: followUpPrompt ? String(followUpPrompt).slice(0, 300) : null,
    });

    // Wait specifically for targetTurnId to terminate so follow-up dispatch doesn't race
    const stoppedConfirmed = await endPromise;
    if (!stoppedConfirmed) {
      monitor.recordEvent("interrupt_wait_timed_out", {
        turnId: targetTurnId,
        context: "interrupt",
      });
    }

    const result = {
      threadId,
      interruptedTurnId: targetTurnId,
      stoppedConfirmed,
      interruptTimedOut: !stoppedConfirmed,
      turnStatus: monitor.turnStatus,
    };

    if (followUpPrompt && String(followUpPrompt).trim()) {
      if (!stoppedConfirmed) {
        throw new Error(
          `turn/interrupt was sent for ${targetTurnId}, but stop confirmation timed out; followUpPrompt was NOT dispatched to prevent concurrent turn conflict.`,
        );
      }
      result.followUp = await this.dispatch({
        threadId,
        prompt: followUpPrompt,
      });
    }

    return result;
  }

  async _cancelPendingRequest(monitor, reqKey, pending) {
    if (
      pending.kind === "command_approval" ||
      pending.kind === "file_approval"
    ) {
      await this.client.respondServerRequest(pending.rpcId, { decision: "cancel" });
    } else if (
      pending.kind === "ask_supervisor" ||
      pending.kind === "plan_approval" ||
      pending.kind === "dynamic_tool"
    ) {
      await this.client.respondServerRequest(pending.rpcId, {
        success: false,
        contentItems: [
          {
            type: "inputText",
            text: "Turn interrupted by supervisor.",
          },
        ],
      });
    } else {
      await this.client.failServerRequest(
        pending.rpcId,
        -32000,
        "Turn interrupted by supervisor",
      );
    }
    monitor.consumePendingRequest(reqKey);
    this.requestIndex.delete(reqKey);
  }

  async respond(args = {}) {
    const { requestId } = args;
    if (!requestId) throw new Error("requestId is required");

    const threadId = args.threadId || this.requestIndex.get(requestId);
    if (!threadId) {
      throw new Error(
        `Unknown or already-resolved requestId "${requestId}". Check codex_watch for active pendingRequests.`,
      );
    }

    const monitor = this._getMonitorOrThrow(threadId);
    // P1-6: Peek BEFORE consuming so validation errors or transport failures NEVER strand/lose the pending request!
    const pending = monitor.pendingRequests.get(requestId);
    if (!pending) {
      this.requestIndex.delete(requestId);
      throw new Error(`Request "${requestId}" is no longer pending on thread ${threadId}.`);
    }
    if (
      pending.connectionEpoch != null &&
      pending.connectionEpoch !== this.connectionEpoch
    ) {
      monitor.consumePendingRequest(requestId);
      this.requestIndex.delete(requestId);
      throw new Error(
        `Request "${requestId}" belongs to a stale daemon connection (epoch ${pending.connectionEpoch} != ${this.connectionEpoch}) and can no longer be answered.`,
      );
    }

    let responsePayload;
    let planAccepted = false;

    if (
      pending.kind === "command_approval" ||
      pending.kind === "file_approval"
    ) {
      const decision = args.decision || "decline";
      const valid = ["accept", "acceptForSession", "decline", "cancel"];
      if (!valid.includes(decision)) {
        throw new Error(
          `Invalid decision "${decision}" for ${pending.kind}. Expected one of: ${valid.join(", ")}`,
        );
      }
      if (decision.startsWith("accept") && monitor.isPlanGateBlocking() &&
          (pending.kind === "file_approval" || !isPlanReadOnlyCommand(pending.details.command))) {
        throw new Error("Plan approval required before approving writes.");
      }
      responsePayload = { decision };
    } else if (pending.kind === "permissions_approval") {
      const allow = args.decision === "accept" || args.decision === "acceptForSession";
      responsePayload = {
        permissions: allow ? pending.details?.permissions || {} : {},
        scope: args.decision === "acceptForSession" ? "session" : "turn",
      };
    } else if (pending.kind === "plan_approval") {
      // P1-3: Require explicit accept / decline / cancel decision — NEVER silently approve omitted decision!
      const validPlanDecisions = ["accept", "decline", "cancel"];
      if (!args.decision || !validPlanDecisions.includes(args.decision)) {
        throw new Error(
          `plan_approval requires an explicit decision (${validPlanDecisions.join(", ")}). Got: ${args.decision ?? "(omitted)"}`,
        );
      }
      const rejected = args.decision === "decline" || args.decision === "cancel";
      planAccepted = !rejected;
      const note =
        args.reply !== undefined && String(args.reply).trim()
          ? String(args.reply).trim()
          : "";
      const text = rejected
        ? note
          ? `Plan rejected. Revise your plan and call submit_plan again before editing any files. Feedback: ${note}`
          : "Plan rejected. Revise your approach and call submit_plan again before modifying any files."
        : note
          ? `Plan approved with adjustments: ${note}. Proceed with implementation.`
          : "Plan approved. Proceed with implementation now.";
      responsePayload = {
        success: !rejected,
        contentItems: [{ type: "inputText", text }],
      };
    } else if (
      pending.kind === "ask_supervisor" ||
      pending.kind === "dynamic_tool"
    ) {
      const replyText =
        args.reply !== undefined
          ? String(args.reply)
          : args.decision
            ? String(args.decision)
            : "Proceed according to the project architecture.";
      responsePayload = {
        success: args.success ?? true,
        contentItems: [{ type: "inputText", text: replyText }],
      };
    } else if (pending.kind === "user_input") {
      const questions = pending.details?.questions || [];
      const answersMap = {};
      if (args.answers && typeof args.answers === "object") {
        for (const [qId, val] of Object.entries(args.answers)) {
          answersMap[qId] = {
            answers: Array.isArray(val) ? val.map(String) : [String(val)],
          };
        }
      } else if (args.reply !== undefined) {
        const text = String(args.reply);
        for (const q of questions) {
          if (q?.id) answersMap[q.id] = { answers: [text] };
        }
      }
      responsePayload = { answers: answersMap };
    } else {
      responsePayload = args.rawResponse ?? { ok: true };
    }

    // Send response to live transport FIRST; consume pending request ONLY after send succeeds!
    this.client.respondServerRequest(pending.rpcId, responsePayload);
    monitor.consumePendingRequest(requestId);
    this.requestIndex.delete(requestId);

    if (pending.kind === "plan_approval") {
      if (monitor.plan) {
        monitor.plan.awaitingApproval = false;
      }
      if (planAccepted) {
        monitor.markPlanApproved(pending.turnId || monitor.activeTurnId);
      }
    }

    monitor.recordEvent("supervisor_responded", {
      requestId,
      kind: pending.kind,
      decision: args.decision || null,
      replyPreview: args.reply ? String(args.reply).slice(0, 200) : null,
    });

    if (
      (pending.kind === "command_approval" ||
        pending.kind === "file_approval" ||
        pending.kind === "permissions_approval") &&
      (args.decision === "decline" || args.decision === "cancel")
    ) {
      monitor.recordFailureSignal("approval_declined", {
        approvalKind: pending.kind,
        decision: args.decision,
        summary: pending.summary,
        riskReasons: pending.riskReasons || [],
        details: pending.details,
        steerAfter: args.steerAfter || null,
      });
    }

    let steerResult = null;
    if (args.steerAfter && String(args.steerAfter).trim()) {
      try {
        if (args.decision === "cancel") {
          // Wait briefly for the cancelled turn to settle, then immediately dispatch the correction
          if (monitor.turnStatus === "inProgress") {
            await monitor.watch({
              waitSeconds: 5,
              wakeOn: ["turn_interrupted", "turn_completed", "turn_failed"],
            });
          }
          steerResult = await this.dispatch({
            threadId,
            prompt: args.steerAfter,
          });
        } else if (monitor.turnStatus === "inProgress") {
          // On decline/reply, Codex is at a clean tool-return boundary; default to queue unless caller asked for hard interrupt
          steerResult = await this.steer({
            threadId,
            message: args.steerAfter,
            strategy: args.steerStrategy || "queue",
          });
        }
      } catch (err) {
        steerResult = { error: err?.message || String(err) };
      }
    }

    return {
      threadId,
      requestId,
      kind: pending.kind,
      responded: true,
      responsePayload,
      steerResult,
      nextStep: `Response delivered to Codex. Call codex_watch(threadId="${threadId}") to continue supervising.`,
    };
  }

  async revert(args = {}) {
    const {
      threadId,
      beforeTurnId,
      fork = false,
      restoreFiles = false,
    } = args;
    if (!threadId) throw new Error("threadId is required");
    const monitor = this._getMonitorOrThrow(threadId);

    if (monitor.turnStatus === "inProgress") {
      if (!monitor.activeTurnId) throw new Error("Active turn has not confirmed completion");
      const stopRes = await this.interrupt({
        threadId,
        turnId: monitor.activeTurnId,
      });
      if (!stopRes.stoppedConfirmed) {
        throw new Error(
          `Refusing to revert thread ${threadId}: turn ${monitor.activeTurnId} did not confirm stop before timeout.`,
        );
      }
    }

    if (fork) {
      return this.forkSession({
        threadId,
        mode: monitor.mode,
        sandbox: monitor.sandbox,
        cwd: monitor.cwd,
        model: monitor.model,
      });
    }

    const targetBeforeTurnId =
      beforeTurnId ||
      monitor.activeTurnId ||
      monitor.lastCompletedTurnId ||
      monitor.turnHistory[monitor.turnHistory.length - 1]?.turnId;

    if (!targetBeforeTurnId) {
      throw new Error(
        `No turnId known to revert on thread ${threadId}. Pass beforeTurnId explicitly or inspect history first.`,
      );
    }

    // P0-1: Validate exact target turn snapshot & git tree BEFORE mutating conversation or disk!
    // NEVER substitute another turn's snapshot!
    let verifiedSnapshot = null;
    if (restoreFiles) {
      const exactSnap = monitor.turnSnapshots.get(targetBeforeTurnId) || null;
      const check = await verifyWorkspaceSnapshot(exactSnap);
      if (!check.valid) {
        throw new Error(
          `Cannot perform atomic file rollback for turn ${targetBeforeTurnId}: exact pre-turn git snapshot is missing or expired (${check.reason}). Neither conversation nor files were modified; pass restoreFiles=false to revert conversation history only.`,
        );
      }
      const preflight = await restoreWorkspaceSnapshot(exactSnap, { ...monitor.restoreOptions(targetBeforeTurnId), preflight: true });
      if (!preflight.ready) return { threadId, threadReverted: false, conflicts: preflight.conflicts || [], filesRestored: preflight, warning: preflight.reason };
      verifiedSnapshot = exactSnap;
    }

    const revertResp = await this.client.request("thread/revert", {
      threadId,
      beforeTurnId: targetBeforeTurnId,
    });

    let filesRestored = null;
    let partialFailure = false;
    if (restoreFiles && verifiedSnapshot) {
      try {
        filesRestored = await restoreWorkspaceSnapshot(verifiedSnapshot, monitor.restoreOptions(targetBeforeTurnId));
        partialFailure = !filesRestored.restored;
        if (filesRestored.restored) {
          monitor.diffText = "";
          monitor.diffHash = "";
          monitor.diffStats = {
            files: [],
            addedLines: 0,
            removedLines: 0,
            totalChangedLines: 0,
          };
          monitor.recordEvent("workspace_snapshot_restored", {
            turnId: targetBeforeTurnId,
            mode: filesRestored.mode,
            treeSha: verifiedSnapshot.treeSha.slice(0, 10),
            removedNewFiles: filesRestored.removedNewFiles.length,
          });
        }
      } catch (err) {
        partialFailure = true;
        filesRestored = {
          restored: false,
          error: err?.message || String(err),
        };
      }
    }

    const revertedIds = new Set(monitor.rollbackTurnIds(targetBeforeTurnId));
    for (const id of revertedIds) {
      monitor.touchedFilesByTurn.delete(id);
      monitor.turnWorkspaces.delete(id);
      monitor.turnSnapshots.delete(id);
    }
    monitor.turnHistory = monitor.turnHistory.filter(turn => !revertedIds.has(turn.turnId));
    monitor.lastCompletedTurnId = monitor.turnHistory.at(-1)?.turnId ?? null;
    monitor.turnStatus = "idle";
    monitor.activeTurnId = null;
    monitor.recordEvent("supervisor_reverted", {
      beforeTurnId: targetBeforeTurnId,
      restoreFiles: Boolean(restoreFiles),
      partialFailure,
    });
    monitor.recordFailureSignal("supervisor_reverted", {
      beforeTurnId: targetBeforeTurnId,
      reason: args.reason || "Supervisor reverted bad turn",
    });
    this._invalidateDaemonListCache();
    this._persistRuntimeState();

    return {
      threadId,
      revertedBeforeTurnId: targetBeforeTurnId,
      threadReverted: true,
      partialFailure,
      conflicts: filesRestored?.conflicts ?? [],
      result: revertResp,
      filesRestored,
      warning: restoreFiles
        ? partialFailure
          ? `Partial rollback: conversation history was reverted, but disk file restore failed (${filesRestored?.error || filesRestored?.reason}).`
          : filesRestored?.restored
            ? filesRestored.mode === "scoped"
              ? "Scoped atomic rollback complete: conversation history and this turn's modified files were restored while preserving sibling workspace files."
              : "Atomic rollback complete: both conversation history and isolated worktree files were restored to pre-turn state."
            : filesRestored?.reason
        : "thread/revert rolled back Codex conversation history only — pass restoreFiles=true to also restore local workspace files from the pre-turn git snapshot.",
    };
  }

  /**
   * Clean Dead-End Handoff (`codex_handoff`):
   * Atomically restore workspace to the pre-attempt git snapshot, close the polluted thread,
   * spin up a fresh clean Codex thread preserving scope/worktree/verifyContract, and feed it
   * ONLY the task prompt + a crisp 1-3 line pitfall brief distilled from the failed attempt.
   */
  async handoffSession(args = {}) {
    const { threadId } = args;
    if (!threadId) throw new Error("threadId is required for handoff");
    const oldMonitor = this._getMonitorOrThrow(threadId);

    const restoreFiles = args.restoreFiles ?? true;
    const archiveOld = args.archiveOld ?? true;

    if (oldMonitor.turnStatus === "inProgress") {
      if (!oldMonitor.activeTurnId) throw new Error("Active turn has not confirmed completion");
      const stopRes = await this.interrupt({
        threadId,
        turnId: oldMonitor.activeTurnId,
      });
      if (!stopRes.stoppedConfirmed) {
        throw new Error(
          `Refusing to hand off thread ${threadId}: active turn ${oldMonitor.activeTurnId} did not confirm stop before timeout.`,
        );
      }
    }

    // 1. P0-1 + P0-2: Validate exact target snapshot BEFORE modifying workspace or closing thread!
    let filesRestored = null;
    if (restoreFiles) {
      const snap = args.beforeTurnId ? oldMonitor.turnSnapshots.get(args.beforeTurnId) : oldMonitor.sessionBaseSnapshot;
      const check = await verifyWorkspaceSnapshot(snap);
      if (!check.valid) throw new Error("Cannot handoff: exact pre-turn git snapshot not available (" + check.reason + ").");
      filesRestored = await restoreWorkspaceSnapshot(snap, oldMonitor.restoreOptions(args.beforeTurnId));
      if (!filesRestored.restored) throw new Error("Cannot handoff: " + filesRestored.reason);
    }

    // 2. Distill crisp 1-3 line pitfall guide
    let pitfalls = [];
    if (Array.isArray(args.lessonsLearned)) {
      pitfalls = args.lessonsLearned.map((s) => String(s || "").trim()).filter(Boolean);
    } else if (typeof args.lessonsLearned === "string" && args.lessonsLearned.trim()) {
      pitfalls = args.lessonsLearned
        .split(/\n+/)
        .map((s) => s.replace(/^[-*•\d.)\s]+/, "").trim())
        .filter(Boolean);
    } else if (oldMonitor.failureSignals.length > 0) {
      const candidates = buildCandidateLessonsFromSignals(oldMonitor.failureSignals);
      pitfalls = candidates
        .slice(0, 3)
        .map((c) => c.suggestedRule || c.mistake)
        .filter(Boolean);
    }
    pitfalls = pitfalls.slice(0, 4);

    // Optional: also persist pitfalls to project Harness
    const recordedLessons = [];
    if (args.recordToHarness && pitfalls.length > 0) {
      const scopeCwd = oldMonitor.worktreeInfo?.repoRoot || oldMonitor.cwd;
      for (const rule of pitfalls) {
        const rec = await this.recordHarnessLesson({
          scope: "project",
          cwd: scopeCwd,
          category: "pitfall",
          rule,
          severity: "medium",
          source: "handoff",
          injectLive: false,
        });
        recordedLessons.push(rec.lesson);
      }
    }

    // Snapshot inherited settings before detaching old monitor
    const inherited = {
      cwd: oldMonitor.cwd,
      worktreeInfo: oldMonitor.worktreeInfo,
      model: args.model || oldMonitor.model,
      sandbox: args.sandbox || oldMonitor.sandbox,
      mode: args.mode || oldMonitor.mode,
      heartbeatSec: oldMonitor.heartbeatSec,
      stallSec: oldMonitor.stallSec,
      allowedPaths: Array.isArray(args.allowedPaths)
        ? args.allowedPaths
        : [...oldMonitor.allowedPaths],
      requirePlanApproval:
        args.requirePlanApproval ?? oldMonitor.requirePlanApproval,
      verifyCommands: Array.isArray(args.verifyCommands)
        ? args.verifyCommands
        : [...oldMonitor.verifyCommands],
      maxVerifyRetries: args.maxVerifyRetries ?? oldMonitor.maxVerifyRetries,
      structuredDelivery:
        args.structuredDelivery ?? oldMonitor.structuredDelivery,
      autoCompact: oldMonitor.autoCompact,
      autoCompactPercent: oldMonitor.autoCompactPercent,
      autoCompactMaxTokens: oldMonitor.autoCompactMaxTokens,
      rotateAfterCompactions: oldMonitor.rotateAfterCompactions,
      serviceTier: args.serviceTier !== undefined ? args.serviceTier : oldMonitor.serviceTier,
      shortPollThresholdMs: oldMonitor.shortPollThresholdMs,
      shortPollWindowMs: oldMonitor.shortPollWindowMs,
      maxShortPollsInWindow: oldMonitor.maxShortPollsInWindow,
      baseName: oldMonitor.name || threadId.slice(0, 8),
      fallbackPrompt: oldMonitor.lastUserPrompt || "",
    };

    // 3. Close polluted thread (never delete its worktree so the fresh worker inherits it cleanly!)
    const closedOld = await this.closeSession({
      threadId,
      interruptIfRunning: false,
      archive: archiveOld,
      removeWorktree: false,
    });

    const pitfallBlock =
      pitfalls.length > 0
        ? [
            "## Clean Handoff Pitfall Guide (Previous Attempt Failed — Do NOT Repeat):",
            ...pitfalls.map((p, i) => `${i + 1}. ${p}`),
          ].join("\n")
        : "";

    const newName = args.name
      ? String(args.name).trim()
      : inherited.baseName.endsWith(" (handoff)")
        ? inherited.baseName
        : `${inherited.baseName} (handoff)`;

    const taskPrompt = String(args.prompt ?? inherited.fallbackPrompt ?? "").trim();

    // 4. Spin up a brand-new clean supervised thread
    const session = await this.startSession({
      cwd: inherited.cwd,
      _inheritWorktreeInfo: inherited.worktreeInfo,
      name: newName,
      model: inherited.model || undefined,
      sandbox: inherited.sandbox,
      mode: inherited.mode,
      heartbeatSec: inherited.heartbeatSec,
      stallSec: inherited.stallSec,
      allowedPaths: inherited.allowedPaths,
      requirePlanApproval: inherited.requirePlanApproval,
      verifyCommands: inherited.verifyCommands,
      maxVerifyRetries: inherited.maxVerifyRetries,
      structuredDelivery: inherited.structuredDelivery,
      autoCompact: inherited.autoCompact,
      autoCompactPercent: inherited.autoCompactPercent,
      autoCompactMaxTokens: inherited.autoCompactMaxTokens,
      rotateAfterCompactions: inherited.rotateAfterCompactions,
      serviceTier: inherited.serviceTier,
      shortPollThresholdMs: inherited.shortPollThresholdMs,
      shortPollWindowMs: inherited.shortPollWindowMs,
      maxShortPollsInWindow: inherited.maxShortPollsInWindow,
      initialPrompt: taskPrompt,
      extraInstructions: [pitfallBlock, args.extraInstructions || ""]
        .filter(Boolean)
        .join("\n\n"),
    });

    const newThreadId = session.threadId;
    const newMonitor = this.monitors.get(newThreadId);
    if (newMonitor) {
      newMonitor.recordEvent("clean_handoff_created", {
        oldThreadId: threadId,
        restoredFiles: Boolean(filesRestored?.restored),
        pitfallCount: pitfalls.length,
      });
    }

    // 5. Immediately dispatch the clean prompt (with concise pitfall reminder) if available
    let dispatched = null;
    if (taskPrompt) {
      const dispatchPrompt =
        pitfalls.length > 0
          ? `${taskPrompt}\n\nAvoid these pitfalls from the prior failed attempt:\n${pitfalls.map((p) => `- ${p}`).join("\n")}`
          : taskPrompt;
      dispatched = await this.dispatch({
        threadId: newThreadId,
        prompt: dispatchPrompt,
        verifyCommands: inherited.verifyCommands,
        maxVerifyRetries: inherited.maxVerifyRetries,
        structuredDelivery: inherited.structuredDelivery,
        outputSchema: args.outputSchema,
      });
    }

    return {
      oldThreadId: threadId,
      archivedOld: Boolean(closedOld?.archived),
      newThreadId,
      threadId: newThreadId,
      name: newName,
      filesRestored,
      pitfalls,
      recordedLessonsCount: recordedLessons.length,
      session,
      dispatched,
      nextStep: dispatched
        ? `Clean handoff active on ${newThreadId} (turnId=${dispatched.turnId}). Call codex_watch(threadId="${newThreadId}").`
        : `Clean handoff thread ${newThreadId} ready. Call codex_dispatch(threadId="${newThreadId}", prompt=...).`,
    };
  }

  /**
   * Compact thread context in-place via native `thread/compact/start`, optionally
   * re-anchoring active plan, allowedPaths, and top Harness guardrails via `thread/inject_items`.
   */
  async compactSession(args = {}) {
    const { threadId, reanchor = true } = args;
    if (!threadId) throw new Error("threadId is required");
    await this.client.ensureConnected();

    const monitor = this.monitors.get(threadId) || null;
    if (monitor?.compactionInFlight) {
      return {
        threadId,
        compacted: false,
        alreadyInProgress: true,
        reanchored: false,
        reanchorError: null,
        result: null,
      };
    }

    if (monitor) monitor.compactionInFlight = true;
    try {
      const compactResp = await this.client.request("thread/compact/start", {
        threadId,
      });

      let reanchorError = null;
      let reanchored = false;
      if (reanchor && monitor) {
        const anchorLines = [
          "[Supervisor Context Re-Anchor after Compaction]",
        ];
        if (monitor.allowedPaths?.length > 0) {
          anchorLines.push(`Allowed edit scope: ${monitor.allowedPaths.join(", ")}`);
        }
        if (monitor.plan?.explanation || monitor.plan?.steps?.length) {
          anchorLines.push(
            `Active plan: ${monitor.plan.explanation || ""} ${monitor.plan.steps.map((s) => `[${s.status}] ${s.step}`).join("; ")}`.trim(),
          );
        }
        const compiled = this.harness.compileForSession(
          monitor.worktreeInfo?.repoRoot || monitor.cwd,
          { maxRules: 8, maxChars: 1200, allowedPaths: monitor.allowedPaths },
        );
        if (compiled.promptBlock) {
          anchorLines.push(compiled.promptBlock);
        }
        if (anchorLines.length > 1) {
          try {
            await this.client.request("thread/inject_items", {
              threadId,
              items: [
                {
                  type: "message",
                  role: "developer",
                  content: [{ type: "input_text", text: anchorLines.join("\n") }],
                },
              ],
            });
            reanchored = true;
          } catch (err) {
            reanchorError = err.message;
          }
        }
      }
      if (monitor) {
        monitor.contextPressureAlerted = false;
        if (monitor.tokenUsage) {
          monitor.tokenUsage = {
            ...monitor.tokenUsage,
            staleAfterCompaction: true,
          };
        }
        monitor.recordEvent("context_compact_requested", { reanchored });
      }

      return {
        threadId,
        compacted: true,
        reanchored,
        reanchorError,
        result: compactResp,
      };
    } finally {
      if (monitor) monitor.compactionInFlight = false;
    }
  }

  /**
   * Spawn a clean, unbiased read-only Reviewer thread to audit changes with structured
   * JSON `outputSchema` (default) or native `review/start`.
   */
  async reviewSession(args = {}) {
    await this.client.ensureConnected();

    const sourceThreadId = args.threadId || null;
    const sourceMonitor = sourceThreadId ? this.monitors.get(sourceThreadId) || null : null;
    let cwd = args.cwd ? path.resolve(args.cwd) : sourceMonitor?.cwd || null;
    let sourceName = sourceMonitor?.name || null;

    if (!cwd && sourceThreadId) {
      const readRes = await this.client
        .request("thread/read", { threadId: sourceThreadId, includeTurns: false });
      cwd = readRes?.thread?.cwd || process.cwd();
      sourceName = sourceName || readRes?.thread?.name || null;
    }
    cwd = path.resolve(cwd || process.cwd());

    const targetType = args.target || "uncommittedChanges";
    const engine = args.engine || (args.structured === false ? "native_review" : "structured");
    if (targetType === "commit" && !args.commitSha) {
      throw new Error("commitSha is required for target='commit'");
    }
    const waitForResult = args.waitForResult ?? false;
    const requestedAutoArchive = args.autoArchive ?? true;
    const effectiveAutoArchive = Boolean(
      requestedAutoArchive && (waitForResult || sourceMonitor),
    );
    const allowedPaths = Array.isArray(args.allowedPaths)
      ? args.allowedPaths
      : sourceMonitor?.allowedPaths || [];

    const reviewerName = `🔍 Blind Review${sourceName ? `: ${sourceName}` : ""}`;
    const reviewerSession = await this.startSession({
      cwd,
      name: reviewerName,
      model: args.model || undefined,
      serviceTier: args.serviceTier !== undefined ? args.serviceTier : "default",
      sandbox: "read-only",
      mode: "autonomous",
      approvalPolicy: "never",
      enableAskSupervisor: false,
      useHarness: false,
      autoArchiveOnComplete: Boolean(effectiveAutoArchive && !waitForResult && sourceMonitor),
      reviewSourceThreadId: sourceThreadId,
      extraInstructions:
        "You are an independent, skeptical senior code reviewer in a read-only sandbox. Do NOT trust implementation assumptions. Inspect the actual diff and code carefully, report only concrete blocking bugs, missing edge cases, and scope violations.",
    });

    const reviewerThreadId = reviewerSession.threadId;
    const reviewerMonitor = this.monitors.get(reviewerThreadId);
    let turnId = null;

    try {
      if (engine === "native_review") {
        let targetObj;
        if (targetType === "baseBranch") {
          targetObj = { type: "baseBranch", branch: args.baseBranch || "main" };
        } else if (targetType === "commit") {
          targetObj = { type: "commit", sha: args.commitSha, title: args.commitTitle || null };
        } else if (targetType === "custom") {
          targetObj = {
            type: "custom",
            instructions:
              args.customInstructions || "Review all recent changes for bugs and edge cases.",
          };
        } else {
          targetObj = { type: "uncommittedChanges" };
        }

        const revResp = await this.client.request("review/start", {
          threadId: reviewerThreadId,
          delivery: "inline",
          target: targetObj,
        });
        turnId = revResp?.turn?.id || null;
        if (turnId && reviewerMonitor) {
          reviewerMonitor.resetTurnTelemetry(turnId);
        }
      } else {
        const scopeHint =
          allowedPaths.length > 0
            ? `Allowed edit scope for this task: ${allowedPaths.join(", ")}. Flag any edits outside these paths in scopeViolations.`
            : "Flag any unrelated refactors, debug leftovers, or accidental edits in scopeViolations.";
        let targetDesc;
        if (targetType === "baseBranch") {
          targetDesc = `Inspect git diff against base branch "${args.baseBranch || "main"}" (e.g., \`git diff ${args.baseBranch || "main"}...HEAD\` plus working tree changes).`;
        } else if (targetType === "commit") {
          targetDesc = `Inspect commit "${args.commitSha}" (e.g., \`git show ${args.commitSha}\`).`;
        } else if (targetType === "custom") {
          targetDesc = String(args.customInstructions || "Inspect the workspace changes.");
        } else {
          targetDesc = "Inspect all uncommitted changes (`git status` and `git diff`, plus any newly added untracked files).";
        }

        const reviewPrompt = [
          "Perform an independent blind code review.",
          targetDesc,
          scopeHint,
          args.customInstructions && targetType !== "custom"
            ? `Additional focus: ${args.customInstructions}`
            : "",
          "Return ONLY valid JSON conforming strictly to the provided outputSchema.",
        ]
          .filter(Boolean)
          .join("\n");

        const dispatched = await this.dispatch({
          threadId: reviewerThreadId,
          prompt: reviewPrompt,
          cwd,
          outputSchema: BLIND_REVIEW_OUTPUT_SCHEMA,
          snapshot: false,
        });
        turnId = dispatched.turnId;
      }
    } catch (err) {
      await this.closeSession({
        threadId: reviewerThreadId,
        interruptIfRunning: false,
        archive: requestedAutoArchive,
        removeWorktree: false,
      }).catch((cleanupErr) => {
        sourceMonitor?.recordEvent("blind_review_cleanup_failed", {
          reviewerThreadId,
          error: cleanupErr?.message || String(cleanupErr),
        });
      });
      throw err;
    }

    if (sourceMonitor) {
      sourceMonitor.recordEvent("blind_review_started", {
        reviewerThreadId,
        engine,
        targetType,
      });
    }

    let report = null;
    let archived = false;
    let watchTimedOut = false;
    if (waitForResult && reviewerMonitor) {
      const waitSeconds = Math.max(5, Math.min(300, Number(args.waitSeconds) || 120));
      try {
        await reviewerMonitor.watch({
          waitSeconds,
          wakeOn: ["turn_completed", "turn_failed", "turn_interrupted", "error"],
        });
      } catch (err) {
        // Ensure a thrown watch never leaks an unsupervised dangling reviewer thread
        if (effectiveAutoArchive && sourceMonitor) {
          reviewerMonitor.autoArchiveOnComplete = true;
        }
        throw err;
      }

      if (reviewerMonitor.turnStatus === "inProgress") {
        watchTimedOut = true;
        // Arm deferred auto-archive so the reviewer thread cleans up when it eventually completes
        if (effectiveAutoArchive && sourceMonitor) {
          reviewerMonitor.autoArchiveOnComplete = true;
        }
      } else {
        report = reviewerMonitor.lastReviewReport || {
          reviewerThreadId,
          sourceThreadId,
          status: reviewerMonitor.turnStatus,
          structured: tryParseStructuredReview(
            reviewerMonitor.agentMessages[reviewerMonitor.agentMessages.length - 1]?.text || "",
          ),
          rawText:
            reviewerMonitor.agentMessages[reviewerMonitor.agentMessages.length - 1]?.text || "",
        };
        if (effectiveAutoArchive && !reviewerMonitor._autoArchived) {
          reviewerMonitor._autoArchived = true;
          try {
            const closeRes = await this.closeSession({
              threadId: reviewerThreadId,
              interruptIfRunning: false,
              archive: true,
              removeWorktree: false,
            });
            archived = Boolean(closeRes?.archived);
          } catch (err) {
            reviewerMonitor._autoArchived = false;
            sourceMonitor?.recordEvent("blind_review_archive_failed", {
              reviewerThreadId,
              error: err?.message || String(err),
            });
          }
        }
      }
    }

    const finalStatus = reviewerMonitor?.turnStatus || "inProgress";
    const reportedAutoArchive =
      watchTimedOut && !sourceMonitor ? false : effectiveAutoArchive;
    const nextStep = waitForResult
      ? watchTimedOut
        ? `Blind review is still inProgress after waitSeconds on ${reviewerThreadId}. Call codex_watch(threadId="${reviewerThreadId}") to continue waiting${effectiveAutoArchive && sourceMonitor ? ` (will auto-archive after attaching report to ${sourceThreadId})` : ` and close with codex_session_close(threadId="${reviewerThreadId}", archive=true) once done`}.`
        : "Review finished. Inspect `report` and send blocking findings back to the original thread if needed."
      : effectiveAutoArchive && sourceMonitor
        ? `Blind review running in read-only thread ${reviewerThreadId} (will auto-archive after attaching report to ${sourceThreadId}).`
        : `Blind review running in read-only thread ${reviewerThreadId}. Call codex_watch(threadId="${reviewerThreadId}") and close with codex_session_close(threadId="${reviewerThreadId}", archive=true) once done.`;

    return {
      sourceThreadId,
      reviewerThreadId,
      turnId,
      engine,
      target: targetType,
      cwd,
      status: finalStatus,
      autoArchive: reportedAutoArchive,
      archived,
      report,
      nextStep,
    };
  }

  async sendReviewFeedback(args = {}) {
    const { threadId, customNote = "" } = args;
    if (!threadId) throw new Error("threadId is required");
    const monitor = this._getMonitorOrThrow(threadId);
    const report = monitor.lastReviewReport;
    if (!report) {
      throw new Error(`No blind review report found for thread ${threadId}.`);
    }

    const lines = ["Independent blind code review found issues to fix:"];
    const s = report.structured;
    if (s) {
      if (s.summary) lines.push(`Summary: ${s.summary}`);
      if (s.blockingBugs?.length) {
        lines.push("Blocking bugs:");
        for (const b of s.blockingBugs) {
          lines.push(`- ${b.file}${b.line ? `:${b.line}` : ""}: ${b.issue} -> Fix: ${b.fix}`);
        }
      }
      if (s.missingEdgeCases?.length) {
        lines.push("Missing edge cases:");
        for (const e of s.missingEdgeCases) {
          lines.push(`- ${e.area}: ${e.detail}`);
        }
      }
      if (s.scopeViolations?.length) {
        lines.push("Scope violations:");
        for (const v of s.scopeViolations) {
          lines.push(`- ${v.file}: ${v.reason}`);
        }
      }
    } else if (report.rawText) {
      lines.push(report.rawText.slice(0, 3000));
    }
    if (customNote && String(customNote).trim()) {
      lines.push(`Supervisor note: ${String(customNote).trim()}`);
    }
    lines.push("Fix these issues directly and re-run verification tests.");

    return this.steer({
      threadId,
      message: lines.join("\n"),
      strategy: "interrupt",
    });
  }

  async manageWorktree(args = {}) {
    const { threadId, action = "diff" } = args;
    if (!threadId) throw new Error("threadId is required");
    const monitor = this._getMonitorOrThrow(threadId);
    const wt = monitor.worktreeInfo;
    if (!wt) {
      throw new Error(`Thread ${threadId} was not started with worktree isolation.`);
    }

    if (monitor.turnStatus === "inProgress" && ["merge", "remove"].includes(action)) throw new Error("Stop the running turn before worktree " + action);

    if (action === "diff") {
      return inspectWorktreeDiff({
        worktreePath: wt.worktreePath,
        baseSha: wt.baseSha,
        baseRef: wt.baseRef,
      });
    }

    if (action === "merge") {
      const res = await mergeWorktree({
        repoRoot: wt.repoRoot,
        worktreePath: wt.worktreePath,
        branch: wt.branch,
        targetBranch: wt.targetBranch || null,
        allowBranchMismatch: Boolean(args.allowBranchMismatch),
        commitMessage: args.commitMessage || null,
        autoCommitDirty: args.autoCommitDirty ?? true,
        cleanup: args.cleanup ?? true,
      });
      if (res.merged) {
        monitor.worktreeInfo = { ...wt, merged: true, cleanedUp: res.cleanedUp };
      }
      monitor.recordEvent("worktree_merged", res);
      return res;
    }

    if (action === "remove") {
      const res = await removeWorktree({
        repoRoot: wt.repoRoot,
        worktreePath: wt.worktreePath,
        branch: wt.branch,
        force: args.force === true,
      });
      monitor.worktreeInfo = { ...wt, cleanedUp: !res.branchError };
      monitor.recordEvent("worktree_removed", res);
      return res;
    }

    throw new Error(`Unsupported worktree action "${action}". Expected diff, merge, or remove.`);
  }

  async inspect(args = {}) {
    const {
      threadId,
      section = "all",
      maxChars = 12000,
      itemId = null,
    } = args;
    if (!threadId) throw new Error("threadId is required");
    const monitor = this._getMonitorOrThrow(threadId);

    const inspection = monitor.getInspection(section, maxChars, itemId);

    if (section === "thread_history") {
      const readResp = await this.client.request("thread/read", {
        threadId,
        includeTurns: true,
      });
      inspection.threadHistory = readResp?.thread || readResp;
    }

    return inspection;
  }

  async closeSession(args = {}) {
    const {
      threadId,
      interruptIfRunning = false,
      archive = false,
      removeWorktree: shouldRemoveWorktree = false,
    } = args;
    if (!threadId) throw new Error("threadId is required");
    const monitor = this.monitors.get(threadId);

    if (monitor && interruptIfRunning && monitor.turnStatus === "inProgress") {
      const stopped = await this.interrupt({ threadId });
      if (!stopped.stoppedConfirmed) throw new Error("Cannot close: turn stop has not been confirmed");
    }

    let worktreeRemoved = null;
    if (shouldRemoveWorktree && monitor?.worktreeInfo && !monitor.worktreeInfo.cleanedUp) {
      worktreeRemoved = await this.manageWorktree({ threadId, action: "remove", force: args.force === true });
      if (worktreeRemoved.branchError) throw new Error(worktreeRemoved.branchError);
    }
    if (archive) await this.client.request("thread/archive", { threadId });

    if (monitor) {
      for (const reqKey of monitor.pendingRequests.keys()) {
        this.requestIndex.delete(reqKey);
      }
      this.monitors.delete(threadId);
    }

    this._invalidateDaemonListCache();
    this._persistRuntimeState();

    return {
      threadId,
      detached: true,
      archived: archive,
      worktreeRemoved,
    };
  }

  _refreshHarnessGuardsForScope({ scope = "all", cwd = null } = {}) {
    const hotUpdatedThreads = [];
    for (const monitor of this.monitors.values()) {
      const monitorScopeDir = monitor.worktreeInfo?.repoRoot || monitor.cwd;
      const matches =
        scope === "global" ||
        scope === "all" ||
        !cwd ||
        path.relative(monitorScopeDir, cwd) === "" ||
        path.relative(monitor.cwd, cwd) === "";
      if (matches) {
        const compiled = this.harness.compileForSession(monitorScopeDir, {
          allowedPaths: monitor.allowedPaths,
        });
        monitor.harnessGuards = compiled.runtimeGuards;
        monitor.injectedLessonIds = compiled.selectedLessons.map((l) => l.id);
        monitor.recordEvent("harness_guards_refreshed", {
          lessonCount: compiled.selectedLessons.length,
          commandGuardCount: compiled.runtimeGuards.commandGuards.length,
          forbidPathGuardCount: compiled.runtimeGuards.forbidPathGuards.length,
          forbidDiffGuardCount: compiled.runtimeGuards.forbidDiffGuards?.length || 0,
        });
        hotUpdatedThreads.push(monitor.threadId);
      }
    }
    return hotUpdatedThreads;
  }

  async recordHarnessLesson(args = {}) {
    const scope = args.scope || "project";
    let cwd = args.cwd ? path.resolve(args.cwd) : null;
    if (!cwd && args.threadId && this.monitors.has(args.threadId)) {
      const m = this.monitors.get(args.threadId);
      cwd = m.worktreeInfo?.repoRoot || m.cwd;
    }

    const recorded = this.harness.recordLesson({
      scope,
      cwd,
      category: args.category || "pitfall",
      mistake: args.mistake || null,
      rule: args.rule,
      trigger: args.trigger || null,
      guard: args.guard || null,
      severity: args.severity || "medium",
      tags: args.tags || [],
      source: args.source || "supervisor",
    });

    const hotUpdatedThreads = this._refreshHarnessGuardsForScope({ scope, cwd });

    // Best-effort live injection of newly learned rule into matching active sessions via `thread/inject_items`
    const liveInjectedThreads = [];
    const injectionErrors = [];
    if (args.injectLive !== false && this.client.getConnectionInfo().connected) {
      const injectText = `[Supervisor Live Guardrail Update] New verified rule (${recorded.lesson.severity}/${recorded.lesson.category}): ${recorded.lesson.rule}`;
      for (const tid of hotUpdatedThreads) {
        const m = this.monitors.get(tid);
        if (!m || m.turnStatus !== "inProgress") continue;
        try {
          await this.client.request("thread/inject_items", {
            threadId: tid,
            items: [
              {
                type: "message",
                role: "developer",
                content: [{ type: "input_text", text: injectText }],
              },
            ],
          });
          m.recordEvent("harness_rule_live_injected", {
            lessonId: recorded.lesson.id,
          });
          liveInjectedThreads.push(tid);
        } catch (err) {
          injectionErrors.push({ threadId: tid, error: err.message });
        }
      }
    }

    return {
      ...recorded,
      hotUpdatedThreads,
      liveInjectedThreads,
      injectionErrors,
      note:
        "Lesson saved to persistent failure harness. Future Codex sessions in this scope will automatically receive it in developerInstructions, executable guard rules are active immediately on matching sessions, and active sessions received live rule injection when supported.",
    };
  }

  async manageHarness(args = {}) {
    const action = args.action || "list";
    let cwd = args.cwd ? path.resolve(args.cwd) : null;
    if (!cwd && args.threadId && this.monitors.has(args.threadId)) {
      const m = this.monitors.get(args.threadId);
      cwd = m.worktreeInfo?.repoRoot || m.cwd;
    }

    if (action === "candidates") {
      if (!args.threadId) {
        throw new Error("threadId is required for action='candidates'");
      }
      const monitor = this._getMonitorOrThrow(args.threadId);
      const candidates = buildCandidateLessonsFromSignals(monitor.failureSignals);
      return {
        threadId: monitor.threadId,
        cwd: monitor.cwd,
        signalCount: monitor.failureSignals.length,
        candidates,
        rawSignals: monitor.failureSignals.slice(-20),
        nextStep:
          candidates.length > 0
            ? "Review these failure candidates, distill any recurring or repo-specific ones into concise rules, and save them via codex_harness_record."
            : "No failure signals recorded in this session — Codex ran cleanly.",
      };
    }

    if (action === "list") {
      const lessons = this.harness
        .listLessons({
          cwd,
          scope: args.scope || "all",
          includeDisabled: Boolean(args.includeDisabled),
          category: args.category || null,
        })
        .map(({ _filePath, ...rest }) => ({
          ...rest,
          isStale: isLessonStale(rest),
        }));
      return {
        count: lessons.length,
        cwd,
        globalHarnessPath: this.harness.globalPath,
        roi: this.harness.getRoiSummary({ cwd }),
        lessons,
      };
    }

    if (action === "sync_agents_md") {
      if (!cwd) {
        throw new Error("cwd (or threadId) is required for action='sync_agents_md'");
      }
      return this.harness.syncToAgentsMd({
        cwd,
        minSeverity: args.minSeverity || "medium",
        minOccurrences: args.minOccurrences ?? 1,
        includeGlobal: Boolean(args.includeGlobal),
      });
    }

    if (action === "delete") {
      const res = this.harness.deleteLesson({ lessonId: args.lessonId, cwd });
      if (res.deleted) {
        const affectedScope =
          res.filePath === this.harness.globalPath ? "global" : "project";
        res.hotUpdatedThreads = this._refreshHarnessGuardsForScope({
          scope: affectedScope,
          cwd,
        });
      } else {
        res.hotUpdatedThreads = [];
      }
      return res;
    }

    if (action === "enable" || action === "disable") {
      const res = this.harness.setLessonEnabled({
        lessonId: args.lessonId,
        enabled: action === "enable",
        cwd,
      });
      if (res.updated) {
        const affectedScope =
          res.filePath === this.harness.globalPath ? "global" : "project";
        res.hotUpdatedThreads = this._refreshHarnessGuardsForScope({
          scope: affectedScope,
          cwd,
        });
      } else {
        res.hotUpdatedThreads = [];
      }
      return res;
    }

    if (action === "promote") {
      const res = this.harness.promoteLesson({ lessonId: args.lessonId, cwd });
      res.hotUpdatedThreads = this._refreshHarnessGuardsForScope({
        scope: "global",
        cwd,
      });
      return res;
    }

    throw new Error(
      `Unsupported harness action "${action}". Expected one of: list, candidates, delete, enable, disable, promote, sync_agents_md.`,
    );
  }

  /**
   * Fork any existing daemon thread (including one writer-locked by Codex Desktop)
   * onto the shared daemon as a fresh supervised thread preserving full conversation context.
   */
  async forkSession(args = {}) {
    const sourceThreadId = args.threadId;
    if (!sourceThreadId) throw new Error("threadId is required to fork");
    await this.client.ensureConnected();

    const existingMonitor = this.monitors.get(sourceThreadId) || null;
    let sourceThread = {};
    if (!existingMonitor) {
      const readRes = await this.client
        .request("thread/read", { threadId: sourceThreadId, includeTurns: false });
      sourceThread = readRes?.thread || {};
    }

    const mode = args.mode || existingMonitor?.mode || this.defaultMode || "balanced";
    const heartbeatSec =
      Number(args.heartbeatSec) ||
      existingMonitor?.heartbeatSec ||
      this.defaultHeartbeatSec ||
      120;
    const stallSec =
      args.stallSec !== undefined
        ? Number(args.stallSec)
        : existingMonitor?.stallSec !== undefined
          ? existingMonitor.stallSec
          : this.defaultStallSec;
    const sandbox = args.sandbox || existingMonitor?.sandbox || "workspace-write";
    const approvalPolicy = args.approvalPolicy || defaultApprovalPolicyForMode(mode);
    const allowedPaths = Array.isArray(args.allowedPaths)
      ? args.allowedPaths.filter(Boolean)
      : existingMonitor
        ? [...existingMonitor.allowedPaths]
        : [];
    // Quick Win: thread/fork cannot register new dynamicTools; only advertise ask_supervisor if source thread already had it!
    const effectiveAskSupervisor = Boolean(existingMonitor?.askSupervisorEnabled);
    const useHarness = args.useHarness ?? true;
    const rawCwd = args.cwd || existingMonitor?.cwd || sourceThread.cwd || process.cwd();
    const cwd = path.resolve(rawCwd);
    const model = args.model || existingMonitor?.model || sourceThread.model || null;

    const compiledHarness = useHarness
      ? this.harness.compileForSession(cwd, {
          maxRules: args.harnessMaxRules ?? 15,
          maxChars: args.harnessMaxChars ?? 2400,
          allowedPaths,
          prompt: String(args.prompt ?? args.message ?? ""),
        })
      : {
          selectedLessons: [],
          promptBlock: "",
          runtimeGuards: {
            commandGuards: [],
            forbidPathGuards: [],
            forbidDiffGuards: [],
          },
          paths: { globalHarnessPath: this.harness.globalPath, projectHarnessPath: null },
        };

    const developerInstructions = buildSupervisorDeveloperInstructions({
      mode,
      allowedPaths,
      enableAskSupervisor: effectiveAskSupervisor,
      harnessPromptBlock: compiledHarness.promptBlock,
      extraInstructions: args.extraInstructions || "",
    });

    const forkServiceTier =
      args.serviceTier !== undefined
        ? normalizeServiceTier(args.serviceTier)
        : existingMonitor?.serviceTier ??
          this.defaultServiceTier ??
          (mode === "autonomous" ? "default" : null);

    const forkParams = {
      threadId: sourceThreadId,
      cwd,
      model,
      sandbox,
      approvalPolicy,
      developerInstructions,
      ephemeral: args.ephemeral ?? false,
      excludeTurns: true,
      threadSource: args.threadSource ?? "user",
    };
    if (forkServiceTier) {
      forkParams.serviceTier = forkServiceTier;
    }
    const forkResp = await this.client.request("thread/fork", forkParams);

    const forkedThread = forkResp?.thread || {};
    const forkedId = forkedThread.id;
    if (!forkedId) {
      throw new Error("codex app-server did not return a forked thread.id");
    }

    const sourceName =
      args.name ||
      existingMonitor?.name ||
      sourceThread.name ||
      forkedThread.name ||
      null;
    const resolvedName = args.name
      ? String(args.name)
      : sourceName
        ? sourceName.endsWith(" (fork)")
          ? sourceName
          : `${sourceName} (fork)`
        : null;

    if (resolvedName) {
      await this.client.request("thread/name/set", {
        threadId: forkedId,
        name: resolvedName,
      });
    }

    const resolvedCwd = forkResp?.cwd || forkedThread.cwd || cwd;
    const prevOverride = this.threadConfigOverrides.get(sourceThreadId) || null;
    const resolvedModel =
      args.model || prevOverride?.model || forkResp?.model || model || null;
    const resolvedEffort =
      args.effort ||
      prevOverride?.effort ||
      existingMonitor?.effort ||
      null;

    // P1-10: Share unified _createThreadMonitor factory with startSession (wiring onCompletionGateReject + onRequestResolved!)
    const monitor = this._createThreadMonitor({
      threadId: forkedId,
      name: resolvedName || forkedThread.name || null,
      cwd: resolvedCwd,
      model: resolvedModel,
      effort: resolvedEffort,
      serviceTier: forkServiceTier,
      sandbox,
      mode,
      heartbeatSec,
      stallSec,
      allowedPaths,
      maxDiffLines: args.maxDiffLines ?? existingMonitor?.maxDiffLines,
      maxConsecutiveCmdFailures:
        args.maxConsecutiveCmdFailures ?? existingMonitor?.maxConsecutiveCmdFailures,
      harnessGuards: compiledHarness.runtimeGuards,
      injectedLessonIds: compiledHarness.selectedLessons.map((l) => l.id),
      autoInterruptOn:
        args.autoInterruptOn ??
        (existingMonitor ? [...existingMonitor.autoInterruptOn] : undefined),
      askSupervisorEnabled: effectiveAskSupervisor,
      verifyCommands: existingMonitor ? [...existingMonitor.verifyCommands] : [],
      maxVerifyRetries: existingMonitor?.maxVerifyRetries ?? 2,
      structuredDelivery: Boolean(
        args.structuredDelivery ?? existingMonitor?.structuredDelivery,
      ),
      autoCompact: Boolean(args.autoCompact ?? existingMonitor?.autoCompact),
      autoCompactPercent: parseThresholdSetting(
        args.autoCompactPercent ?? existingMonitor?.autoCompactPercent,
        this.defaultAutoCompactPercent,
        { min: 10, max: 95, allowZero: true },
      ),
      autoCompactMaxTokens: parseThresholdSetting(
        args.autoCompactMaxTokens ?? existingMonitor?.autoCompactMaxTokens,
        this.defaultAutoCompactMaxTokens,
        { min: 1000, max: 2000000, allowZero: true },
      ),
      rotateAfterCompactions: parseThresholdSetting(
        args.rotateAfterCompactions ?? existingMonitor?.rotateAfterCompactions,
        this.defaultRotateAfterCompactions,
        { min: 1, max: 100, allowZero: true },
      ),
    });
    monitor.approvalPolicy = approvalPolicy;
    monitor.originator = forkedThread.originator || "codex-supervisor";
    monitor.forkedFromId = forkedThread.forkedFromId || sourceThreadId;
    this.monitors.set(forkedId, monitor);
    this.writerLockedThreads.delete(forkedId);
    this._invalidateDaemonListCache();
    this._persistRuntimeState();

    // Hydrate the most recent persisted turn so prior reply/commands remain visible in UI
    try {
      const turnsRes = await this.client.request("thread/turns/list", {
        threadId: forkedId,
        limit: 1,
        itemsView: "full",
        sortDirection: "desc",
      });
      const latestTurn = Array.isArray(turnsRes?.data) ? turnsRes.data[0] : null;
      if (latestTurn) {
        monitor.hydrateTurn(latestTurn);
      }
    } catch (err) {
          monitor.recordEvent("turn_history_unavailable", { error: err.message });
    }

    monitor.recordEvent("thread_forked", {
      originalThreadId: sourceThreadId,
      forkedThreadId: forkedId,
    });

    const initialPrompt = String(args.prompt ?? args.message ?? "").trim();
    let dispatched = null;
    if (initialPrompt) {
      dispatched = await this.dispatch({
        threadId: forkedId,
        mentions: args.mentions,
        prompt: initialPrompt,
        cwd: resolvedCwd,
        model: resolvedModel || undefined,
        effort: resolvedEffort || undefined,
      });
    }

    return {
      originalThreadId: sourceThreadId,
      forkedThreadId: forkedId,
      threadId: forkedId,
      name: monitor.name,
      cwd: resolvedCwd,
      model: resolvedModel,
      sandbox,
      mode,
      dispatched,
      note: initialPrompt
        ? "Forked thread and dispatched your message."
        : "Forked thread and attached supervision.",
    };
  }

  /**
   * Build a rich, bounded snapshot for the embedded Antigravity "Codex Live" MCP App.
   * Combines in-memory supervised monitors with live shared-daemon thread discovery
   * so users can monitor BOTH supervised threads AND any active CLI/daemon thread.
   */
  async getMonitorSnapshot(args = {}) {
    const limit = Math.max(5, Math.min(40, Number(args.limit) || 25));
    const includeDiff = args.includeDiff ?? true;
    const lastDiffHash = args.lastDiffHash || null;
    const forceRefresh = Boolean(args.forceRefresh);

    let connection = this.client.getConnectionInfo();
    let connectError = null;
    if (!connection.connected) {
      try {
        await this.client.ensureConnected();
        connection = this.client.getConnectionInfo();
      } catch (err) {
        connectError = err?.message || String(err);
      }
    }

    let loadedIds = new Set();
    let daemonThreadsRaw = [];

    if (connection.connected) {
      const now = Date.now();
      const cacheValid =
        !forceRefresh &&
        this.daemonListCacheTtlMs > 0 &&
        now < this._daemonListCache.expiresAt &&
        this._daemonListCache.limit >= limit;

      if (cacheValid) {
        loadedIds = new Set(this._daemonListCache.loadedIds);
        daemonThreadsRaw = this._daemonListCache.daemonThreadsRaw;
      } else {
        const [loadedRes, listRes] = await Promise.all([
          this.client.request("thread/loaded/list", {}),
          this.client
            .request("thread/list", { limit }),
        ]);
        loadedIds = new Set(Array.isArray(loadedRes?.data) ? loadedRes.data : []);
        daemonThreadsRaw = Array.isArray(listRes?.data) ? listRes.data : [];
        this._daemonListCache = {
          expiresAt: now + this.daemonListCacheTtlMs,
          limit,
          loadedIds: new Set(loadedIds),
          daemonThreadsRaw,
        };
      }
    }

    // Merge supervised monitors + loaded/recent daemon threads (deduplicated by threadId)
    const threadMap = new Map();

    for (const raw of daemonThreadsRaw) {
      if (!raw?.id || threadMap.has(raw.id)) continue;
      const statusType =
        typeof raw.status === "object" ? raw.status?.type : raw.status;
      const isLoaded = loadedIds.has(raw.id);
      if (isLoaded) {
        this.writerLockedThreads.delete(raw.id);
      }
      const originator = raw.originator || null;
      threadMap.set(raw.id, {
        id: raw.id,
        name: raw.name || null,
        preview: raw.preview ? String(raw.preview).slice(0, 140) : null,
        cwd: raw.cwd || null,
        repoRoot: null,
        worktreeBranch: null,
        model: raw.model || null,
        originator,
        forkedFromId: raw.forkedFromId || null,
        status: isLoaded && statusType === "active" ? "inProgress" : statusType || "idle",
        updatedAt: raw.updatedAt || raw.createdAt || 0,
        supervised: false,
        loadedOnDaemon: isLoaded,
        desktopOwned: originator === "Codex Desktop" && !isLoaded,
        writerLocked: this.writerLockedThreads.has(raw.id),
        pendingCount: 0,
        diffStats: null,
        mode: null,
      });
    }

    // Ensure any loaded thread not in top `limit` also appears
    for (const lid of loadedIds) {
      this.writerLockedThreads.delete(lid);
      if (!threadMap.has(lid)) {
        threadMap.set(lid, {
          id: lid,
          name: null,
          preview: null,
          cwd: null,
          repoRoot: null,
          worktreeBranch: null,
          model: null,
          originator: null,
          forkedFromId: null,
          status: "inProgress",
          updatedAt: Math.floor(Date.now() / 1000),
          supervised: false,
          loadedOnDaemon: true,
          desktopOwned: false,
          writerLocked: false,
          pendingCount: 0,
          diffStats: null,
          mode: null,
        });
      }
    }

    // Overlay live in-memory supervised monitors
    for (const m of this.monitors.values()) {
      const existing = threadMap.get(m.threadId) || {};
      this.writerLockedThreads.delete(m.threadId);
      threadMap.set(m.threadId, {
        ...existing,
        id: m.threadId,
        name: m.name || existing.name || null,
        preview: existing.preview || null,
        cwd: m.cwd || existing.cwd || null,
        repoRoot: m.worktreeInfo?.repoRoot || existing.repoRoot || null,
        worktreeBranch:
          m.worktreeInfo && !m.worktreeInfo.cleanedUp
            ? m.worktreeInfo.branch || null
            : null,
        model: m.model || existing.model || null,
        originator: m.originator || existing.originator || "codex-supervisor",
        forkedFromId: m.forkedFromId || existing.forkedFromId || null,
        status: m.turnStatus || existing.status || "idle",
        updatedAt: Math.max(
          existing.updatedAt || 0,
          Math.floor((m.lastActivityAt || m.createdAt) / 1000),
        ),
        supervised: true,
        loadedOnDaemon: loadedIds.has(m.threadId) || m.turnStatus === "inProgress",
        desktopOwned: false,
        writerLocked: false,
        pendingCount: m.pendingRequests.size,
        diffStats: m.diffStats,
        mode: m.mode,
      });
    }

    const threads = [...threadMap.values()].sort((a, b) => {
      if ((b.pendingCount > 0) !== (a.pendingCount > 0)) {
        return b.pendingCount - a.pendingCount;
      }
      const aRunning = a.status === "inProgress" || a.status === "active";
      const bRunning = b.status === "inProgress" || b.status === "active";
      if (bRunning !== aRunning) return bRunning ? 1 : -1;
      if (b.supervised !== a.supervised) return b.supervised ? 1 : -1;
      if (b.loadedOnDaemon !== a.loadedOnDaemon) return b.loadedOnDaemon ? 1 : -1;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });

    const requestedId = args.threadId || null;
    const selectedId =
      requestedId && (threadMap.has(requestedId) || this.monitors.has(requestedId))
        ? requestedId
        : requestedId || threads[0]?.id || null;

    let selected = null;
    if (selectedId) {
      if (this.monitors.has(selectedId)) {
        selected = this._projectSupervisedMonitor(
          this.monitors.get(selectedId),
          { includeDiff, lastDiffHash },
        );
      } else if (connection.connected) {
        selected = await this._projectPassiveDaemonThread(
          selectedId,
          threadMap.get(selectedId) || null,
          { includeDiff, lastDiffHash },
        );
      }
    }

    // Harness summary for selected thread's cwd (or global)
    const harnessCwd = selected?.worktree?.repoRoot || selected?.cwd || null;
    const harnessLessons = this.harness
      .listLessons({ cwd: harnessCwd, scope: "all", includeDisabled: true })
      .slice(0, 25)
      .map(({ _filePath, ...rest }) => ({
        ...rest,
        isStale: isLessonStale(rest),
      }));
    const harnessRoi = this.harness.getRoiSummary({ cwd: harnessCwd });

    // Recent workspace directories to pre-populate the "+ 新建会话" drawer
    const recentCwds = [];
    const seenCwds = new Set();
    const pushCwd = (dir) => {
      if (!dir || typeof dir !== "string") return;
      const trimmed = dir.trim();
      const key = process.platform === "win32" ? path.normalize(trimmed).toLowerCase() : trimmed;
      if (!trimmed || seenCwds.has(key)) return;
      seenCwds.add(key);
      recentCwds.push(trimmed);
    };
    pushCwd(selected?.cwd);
    for (const t of threads) {
      pushCwd(t.cwd);
      if (recentCwds.length >= 10) break;
    }
    pushCwd(process.cwd());

    const refreshMeta = Boolean(args.refreshMeta);
    const [modelCatalog, accountQuota] = connection.connected
      ? await Promise.all([
          this._getModelCatalog({ force: refreshMeta }),
          this._getAccountQuota({ force: refreshMeta }),
        ])
      : [
          this._modelCatalogCache.data || {
            defaultModel: null,
            defaultEffort: null,
            models: [],
          },
          this._accountQuotaCache.data || null,
        ];

    return {
      generatedAt: Date.now(),
      daemon: {
        connected: Boolean(connection.connected),
        activeTransport: connection.activeTransport || this.client.transportMode,
        daemonVersion: connection.daemonVersion || null,
        cliVersion: connection.cliVersion || null,
        socketPath: connection.socketPath || null,
        connectError,
      },
      counts: {
        totalThreads: threads.length,
        supervised: this.monitors.size,
        running: threads.filter(
          (t) => t.status === "inProgress" || t.status === "active",
        ).length,
        pendingApprovals: threads.reduce((acc, t) => acc + (t.pendingCount || 0), 0),
      },
      workspaceDefaults: {
        defaultCwd: selected?.cwd || recentCwds[0] || process.cwd(),
        recentCwds,
        defaultMode: this.defaultMode,
      },
      modelCatalog,
      accountQuota,
      threads,
      selectedThreadId: selectedId,
      selected,
      harness: {
        cwd: harnessCwd,
        globalHarnessPath: this.harness.globalPath,
        roi: harnessRoi,
        lessons: harnessLessons,
      },
    };
  }

  async _getModelCatalog({ force = false } = {}) {
    const now = Date.now();
    if (!force && this._modelCatalogCache.data && this._modelCatalogCache.expiresAt > now) {
      return this._modelCatalogCache.data;
    }

    let defaultModel = null;
    let defaultEffort = null;
    const models = [];

    const [listRes, cfgRes] = await Promise.all([
      this.client.request("model/list", {}),
      this.client.request("config/read", {}),
    ]);
    const cfg = cfgRes?.config || {};
    if (cfg.model) defaultModel = String(cfg.model);
    if (cfg.model_reasoning_effort) {
      defaultEffort = String(cfg.model_reasoning_effort);
    }

    const rawList = Array.isArray(listRes?.data) ? listRes.data : [];
    for (const item of rawList) {
      const id = String(item?.id || item?.model || "").trim();
      if (!id || item?.hidden) continue;
      const supportedEfforts = Array.isArray(item.supportedReasoningEfforts)
        ? item.supportedReasoningEfforts
            .map((e) =>
              typeof e === "string" ? e : String(e?.reasoningEffort || "").trim(),
            )
            .filter(Boolean)
        : ["low", "medium", "high", "xhigh"];
      models.push({
        id,
        displayName: String(item.displayName || id),
        description: item.description ? String(item.description) : "",
        isDefault: Boolean(item.isDefault),
        defaultEffort: item.defaultReasoningEffort
          ? String(item.defaultReasoningEffort)
          : supportedEfforts[0] || "medium",
        supportedEfforts,
      });
    }
    if (!defaultModel) {
      const defEntry = models.find((m) => m.isDefault) || models[0];
      if (defEntry) defaultModel = defEntry.id;
    }
    if (!defaultEffort) {
      const matched = models.find((m) => m.id === defaultModel) || models[0];
      if (matched) defaultEffort = matched.defaultEffort;
    }

    const catalog = {
      defaultModel,
      defaultEffort,
      models,
    };
    this._modelCatalogCache = {
      expiresAt: now + 60_000,
      data: catalog,
    };
    return catalog;
  }

  _normalizeQuotaWindow(win) {
    if (win?.usedPercent == null || !Number.isFinite(Number(win.usedPercent))) return null;
    const used = Math.max(0, Math.min(100, Number(win.usedPercent) || 0));
    const durationMins =
      win.windowDurationMins != null && Number.isFinite(Number(win.windowDurationMins))
        ? Number(win.windowDurationMins)
        : null;
    const resetsAt =
      win.resetsAt != null && Number.isFinite(Number(win.resetsAt))
        ? Number(win.resetsAt)
        : null;
    return {
      usedPercent: used,
      remainingPercent: Math.max(0, Math.min(100, 100 - used)),
      windowDurationMins: durationMins,
      resetsAt,
    };
  }

  _normalizeAccountQuota(raw, fetchedAt = Date.now()) {
    if (!raw || typeof raw !== "object") return null;
    const rl = { ...raw.rateLimitsByLimitId?.codex, ...(raw.rateLimits ?? raw) };
    const primary = this._normalizeQuotaWindow(rl.primary);
    const secondary = this._normalizeQuotaWindow(rl.secondary);
    const rawCredits = rl.credits && typeof rl.credits === "object" ? rl.credits : null;
    const hasAnyData = Boolean(primary || secondary || rawCredits || rl.planType);

    const balanceStr =
      rawCredits?.balance != null ? String(rawCredits.balance).trim() : null;
    const balanceNum =
      balanceStr != null && balanceStr !== "" && Number.isFinite(Number(balanceStr))
        ? Number(balanceStr)
        : null;

    const credits = rawCredits
      ? {
          hasCredits: Boolean(rawCredits.hasCredits),
          unlimited: Boolean(rawCredits.unlimited),
          balance: balanceStr,
          balanceNumber: balanceNum,
        }
      : null;

    const primaryId = rl.limitId || "codex";
    const extraLimits = [];
    if (raw.rateLimitsByLimitId && typeof raw.rateLimitsByLimitId === "object") {
      for (const [key, entry] of Object.entries(raw.rateLimitsByLimitId)) {
        if (!entry || typeof entry !== "object") continue;
        const id = entry.limitId || key;
        if (id === primaryId) continue;
        const p = this._normalizeQuotaWindow(entry.primary);
        const s = this._normalizeQuotaWindow(entry.secondary);
        if (!p && !s) continue;
        extraLimits.push({
          limitId: id,
          limitName: entry.limitName || id,
          primary: p,
          secondary: s,
        });
      }
    }

    if (!hasAnyData && !extraLimits.length) return null;
    const resetCreditsCount = Number(raw?.rateLimitResetCredits?.availableCount) || 0;

    return {
      available: true,
      limitId: primaryId,
      planType: rl.planType ? String(rl.planType) : null,
      ordinaryUsageAllowed: raw.ordinaryUsageAllowed !== false,
      spendControlReached: Boolean(rl.spendControlReached),
      rateLimitReachedType: rl.rateLimitReachedType ? String(rl.rateLimitReachedType) : null,
      primary,
      secondary,
      extraLimits,
      credits,
      resetCreditsCount,
      fetchedAt,
    };
  }

  async _getAccountQuota({ force = false } = {}) {
    const now = Date.now();
    if (!force && this._accountQuotaCache.data && this._accountQuotaCache.expiresAt > now) {
      return this._accountQuotaCache.data;
    }

    try {
      const res = await this.client.request("account/rateLimits/read", {});
      const normalized = this._normalizeAccountQuota(res, now);
      this._accountQuotaCache = { data: normalized, expiresAt: now + 30_000 };
      return normalized;
    } catch (err) {
      if (force) throw err;
      return { ...this._accountQuotaCache.data, stale: true, error: err.message };
    }
  }

  _projectSupervisedMonitor(m, { includeDiff = true, lastDiffHash = null } = {}) {
    const now = Date.now();
    const elapsedSec = m.turnStartedAt
      ? Math.max(0, Math.round(((m.turnCompletedAt || now) - m.turnStartedAt) / 1000))
      : 0;
    const silentSec = m.lastActivityAt
      ? Math.max(0, Math.round((now - m.lastActivityAt) / 1000))
      : 0;

    const activeItem = m.activeItemId ? m.itemsById.get(m.activeItemId) : null;
    const recentAnomalies = m.events
      .filter((e) => String(e.type || "").startsWith("anomaly_"))
      .slice(-8);

    const revertTurnId = m.activeTurnId || m.lastCompletedTurnId || m.turnHistory.at(-1)?.turnId;
    const revertSnapshot = m.turnSnapshots.get(revertTurnId);
    const worktreePath = m.worktreeInfo?.cleanedUp ? null : m.worktreeInfo?.worktreePath;
    const diffHash = m.diffHash || computeDiffHash(m.diffText);
    const diffUnchanged = Boolean(includeDiff && lastDiffHash && diffHash && lastDiffHash === diffHash);

    return {
      source: "supervised",
      canAttach: false,
      canFork: true,
      originator: m.originator || "codex-supervisor",
      forkedFromId: m.forkedFromId || null,
      desktopOwned: false,
      writerLocked: false,
      threadId: m.threadId,
      seq: m.seq,
      name: m.name || m.threadId.slice(0, 8),
      cwd: m.cwd,
      diffRepoRoot: m.turnWorkspaces.get(m.diffTurnId)?.repoRoot,
      model: m.model,
      effort: m.effort || null,
      serviceTier: m.serviceTier || null,
      sandbox: m.sandbox,
      mode: m.mode,
      turnId: m.activeTurnId || m.lastCompletedTurnId,
      turnStatus: m.turnStatus,
      elapsedSec,
      silentSec,
      heartbeatSec: m.heartbeatSec,
      stallSec: m.stallSec,
      allowedPaths: m.allowedPaths,
      autoInterruptOn: [...m.autoInterruptOn],
      autoCompact: m.autoCompact,
      autoCompactPercent: m.autoCompactPercent,
      autoCompactMaxTokens: m.autoCompactMaxTokens,
      compactionCount: m.compactionCount,
      suggestRotate:
        m.rotateAfterCompactions > 0 &&
        m.compactionCount >= m.rotateAfterCompactions,
      requirePlanApproval: m.requirePlanApproval,
      verifyCommands: [...m.verifyCommands],
      completionGate: m.getCompletionGateStatus(),
      structuredDelivery: m.structuredDelivery,
      lastStructuredDelivery: m.lastStructuredDelivery || null,
      suggestHandoff: m.failureSignals.length >= 2,
      canRevertFiles: Boolean(revertSnapshot?.available && (matchesSnapshotWorktree(revertSnapshot, worktreePath) || m.getTouchedFilesForTurn(revertTurnId).length)),
      worktree: m.worktreeInfo || null,
      reviewSourceThreadId: m.reviewSourceThreadId || null,
      lastReviewReport: m.lastReviewReport || null,
      contextUsage: m.tokenUsage,
      autoApprovedCount: m.autoApprovedLog.length,
      injectedLessonCount: m.injectedLessonIds.length,
      failureSignalCount: m.failureSignals.length,
      plan: m.plan
        ? {
            explanation: m.plan.explanation,
            steps: m.plan.steps,
            completedSteps: m.plan.steps.filter((s) => s.status === "completed").length,
            totalSteps: m.plan.steps.length,
          }
        : null,
      activeItem: activeItem
        ? {
            id: activeItem.id,
            type: activeItem.type,
            command: activeItem.command
              ? normalizeCommandSignature(activeItem.command)
              : null,
            elapsedSec: m.activeItemStartedAt
              ? Math.max(0, Math.round((now - m.activeItemStartedAt) / 1000))
              : 0,
          }
        : null,
      pendingRequests: [...m.pendingRequests.values()].map((r) => ({
        requestId: r.requestId,
        kind: r.kind,
        summary: r.summary,
        riskReasons: r.riskReasons || [],
        details: r.details,
        createdAt: r.createdAt,
      })),
      anomalies: recentAnomalies,
      streamingReasoning: m.currentReasoningText
        ? m.currentReasoningText.slice(-3000)
        : "",
      reasoningSummaries: m.reasoningSummaries.slice(-5).map((r) => ({
        itemId: r.itemId,
        ts: r.ts,
        text: String(r.text || "").slice(-1500),
      })),
      streamingAgentMessage: m.currentAgentMessage
        ? m.currentAgentMessage.slice(-32000)
        : "",
      agentMessages: m.agentMessages.slice(-40).map((msg) => ({
        itemId: msg.itemId,
        phase: msg.phase,
        turnId: msg.turnId || null,
        ts: msg.ts,
        text: String(msg.text || "").slice(0, 32000),
      })),
      conversationMessages: (m.conversationMessages || []).slice(-60).map((msg) => ({
        id: msg.id,
        role: msg.role,
        phase: msg.phase || null,
        turnId: msg.turnId || null,
        ts: msg.ts,
        text: String(msg.text || "").slice(0, 32000),
      })),
      commands: m.commands.slice(-40).map((c) => ({
        itemId: c.itemId,
        command: normalizeCommandSignature(c.command),
        cwd: c.cwd,
        status: c.status,
        exitCode: c.exitCode,
        durationMs: c.durationMs,
        outputTail: String(c.outputTail || "").slice(-2500),
        startedAt: c.startedAt,
        completedAt: c.completedAt,
      })),
      diffStats: m.diffStats,
      diffHash,
      diffIncluded: Boolean(includeDiff),
      diffUnchanged,
      // P1-12: Return null when diff body was NOT requested (includeDiff: false)
      // so the frontend NEVER overwrites cached diff text with ""!
      diff: includeDiff
        ? diffUnchanged
          ? ""
          : String(m.diffText || "").slice(0, 40000)
        : null,
      events: m.events.slice(-40),
      turnError: m.turnError,
    };
  }

  async _projectPassiveDaemonThread(
    threadId,
    meta,
    { includeDiff = true, lastDiffHash = null } = {},
  ) {
    const [readRes, turnsRes] = await Promise.all([
      this.client
        .request("thread/read", { threadId, includeTurns: false }),
      this.client
        .request("thread/turns/list", {
          threadId,
          limit: 12,
          itemsView: "full",
          sortDirection: "desc",
        }),
    ]);

    const t = readRes?.thread || {};
    const turnsDesc = Array.isArray(turnsRes?.data) ? turnsRes.data : [];
    const turns = [...turnsDesc].reverse(); // oldest -> newest of recent 12 turns
    const latestTurn = turns[turns.length - 1] || null;

    const commands = [];
    const reasoningSummaries = [];
    const agentMessages = [];
    const conversationMessages = [];
    let plan = null;
    let activeItem = null;
    const diffChunks = [];
    const touchedFiles = new Set();

    for (const turn of turns) {
      const items = Array.isArray(turn?.items) ? turn.items : [];
      for (const item of items) {
        if (!item?.type) continue;
        if (item.status === "inProgress") {
          activeItem = {
            id: item.id,
            type: item.type,
            command: item.command ? normalizeCommandSignature(item.command) : null,
            elapsedSec: null,
          };
        }
        if (item.type === "commandExecution") {
          commands.push({
            itemId: item.id,
            command: normalizeCommandSignature(item.command),
            cwd: item.cwd || t.cwd || null,
            status: item.status || "completed",
            exitCode: item.exitCode ?? null,
            durationMs: item.durationMs ?? null,
            outputTail: String(item.aggregatedOutput || "").slice(-2500),
            startedAt: null,
            completedAt: null,
          });
        } else if (item.type === "reasoning") {
          const text = Array.isArray(item.summary)
            ? item.summary.join("\n")
            : String(item.summary || "");
          if (text.trim()) {
            reasoningSummaries.push({
              itemId: item.id,
              ts: null,
              text: text.trim().slice(-1500),
            });
          }
        } else if (item.type === "plan" && item.text) {
          plan = {
            explanation: String(item.text).trim(),
            steps: [],
            completedSteps: 0,
            totalSteps: 0,
          };
        } else if (item.type === "userMessage") {
          const rawText = Array.isArray(item.content)
            ? item.content
                .filter((c) => c?.type === "text" && c.text)
                .map((c) => c.text)
                .join("\n")
            : String(item.text || "");
          if (rawText.trim()) {
            conversationMessages.push({
              id: item.id || `u_${turn?.id || conversationMessages.length}`,
              role: "user",
              phase: "user",
              turnId: turn?.id || null,
              ts: turn?.startedAt ? turn.startedAt * 1000 : null,
              text: rawText.trim().slice(0, 16000),
            });
          }
        } else if (item.type === "agentMessage" && item.text) {
          const cleanText = String(item.text).trim().slice(0, 32000);
          agentMessages.push({
            itemId: item.id,
            phase: item.phase || null,
            turnId: turn?.id || null,
            ts: turn?.completedAt ? turn.completedAt * 1000 : null,
            text: cleanText,
          });
          conversationMessages.push({
            id: item.id || `a_${turn?.id || conversationMessages.length}`,
            role: "assistant",
            phase: item.phase || null,
            turnId: turn?.id || null,
            ts: turn?.completedAt ? turn.completedAt * 1000 : null,
            text: cleanText,
          });
        } else if (item.type === "fileChange" && Array.isArray(item.changes)) {
          const baseDir = t.cwd || "";
          for (const ch of item.changes) {
            let fileLabel = String(ch?.path || "file").trim();
            if (baseDir && path.isAbsolute(fileLabel)) {
              const rel = path.relative(baseDir, fileLabel);
              if (rel && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)) {
                fileLabel = rel;
              }
            }
            fileLabel = fileLabel.split(path.sep).join("/");
            if (fileLabel) touchedFiles.add(fileLabel);
            if (ch?.diff) {
              const rawDiff = String(ch.diff).replace(/\r\n/g, "\n");
              const kindType =
                typeof ch.kind === "object" ? ch.kind?.type : ch.kind;
              const looksUnified =
                /^(?:diff --git |--- |\+\+\+ |@@ )/m.test(rawDiff);
              if (looksUnified) {
                if (rawDiff.startsWith("diff --git ")) {
                  diffChunks.push(rawDiff);
                } else {
                  const hasHeaders = /^--- |\+\+\+ /m.test(rawDiff);
                  diffChunks.push(
                    hasHeaders
                      ? `diff --git a/${fileLabel} b/${fileLabel}\n${rawDiff}`
                      : `diff --git a/${fileLabel} b/${fileLabel}\n--- a/${fileLabel}\n+++ b/${fileLabel}\n${rawDiff}`,
                  );
                }
              } else {
                // Codex emits raw file content (without +/- prefixes) for `add` / `delete` fileChange items
                const rawLines = rawDiff.endsWith("\n")
                  ? rawDiff.slice(0, -1).split("\n")
                  : rawDiff.split("\n");
                if (kindType === "delete") {
                  const body = rawLines.map((l) => `-${l}`).join("\n");
                  diffChunks.push(
                    `diff --git a/${fileLabel} b/${fileLabel}\n--- a/${fileLabel}\n+++ /dev/null\n@@ -1,${rawLines.length} +0,0 @@\n${body}`,
                  );
                } else {
                  const body = rawLines.map((l) => `+${l}`).join("\n");
                  diffChunks.push(
                    `diff --git a/${fileLabel} b/${fileLabel}\n--- /dev/null\n+++ b/${fileLabel}\n@@ -0,0 +1,${rawLines.length} @@\n${body}`,
                  );
                }
              }
            }
          }
        }
      }
    }

    const combinedDiff = diffChunks.join("\n").slice(0, 80000);
    const diffHash = computeDiffHash(combinedDiff);
    const diffUnchanged = Boolean(
      includeDiff && lastDiffHash && diffHash && lastDiffHash === diffHash,
    );
    const parsedStats = parseUnifiedDiffStats(combinedDiff);
    const mergedFiles = [...new Set([...parsedStats.files, ...touchedFiles])];
    const statusType =
      latestTurn?.status ||
      (typeof t.status === "object" ? t.status?.type : t.status) ||
      meta?.status ||
      "idle";

    const originator = t.originator || meta?.originator || null;
    const isLoaded = Boolean(meta?.loadedOnDaemon);
    const writerLocked = this.writerLockedThreads.has(threadId);
    const desktopOwned = originator === "Codex Desktop" && !isLoaded;

    return {
      source: "daemon_passive",
      canAttach: true,
      canFork: true,
      originator,
      forkedFromId: t.forkedFromId || meta?.forkedFromId || null,
      desktopOwned,
      writerLocked,
      threadId,
      seq: 0,
      name: t.name || meta?.name || threadId.slice(0, 8),
      cwd: t.cwd || meta?.cwd || null,
      model:
        this.threadConfigOverrides.get(threadId)?.model ||
        t.model ||
        meta?.model ||
        null,
      effort: this.threadConfigOverrides.get(threadId)?.effort || null,
      sandbox: null,
      mode: null,
      turnId: latestTurn?.id || null,
      turnStatus: statusType === "active" ? "inProgress" : statusType,
      elapsedSec:
        latestTurn?.durationMs != null
          ? Math.round(latestTurn.durationMs / 1000)
          : latestTurn?.startedAt
            ? Math.max(0, Math.round(Date.now() / 1000 - latestTurn.startedAt))
            : 0,
      silentSec: 0,
      heartbeatSec: this.defaultHeartbeatSec,
      stallSec: this.defaultStallSec,
      allowedPaths: [],
      autoInterruptOn: DEFAULT_AUTO_INTERRUPT_ANOMALIES,
      autoCompact: false,
      compactionCount: 0,
      canRevertFiles: false,
      worktree: null,
      reviewSourceThreadId: null,
      lastReviewReport: null,
      contextUsage: null,
      autoApprovedCount: 0,
      injectedLessonCount: 0,
      failureSignalCount: 0,
      plan,
      activeItem,
      pendingRequests: [],
      anomalies: [],
      streamingReasoning: "",
      reasoningSummaries: reasoningSummaries.slice(-5),
      streamingAgentMessage: "",
      agentMessages: agentMessages.slice(-40),
      conversationMessages: conversationMessages.slice(-60),
      commands: commands.slice(-40),
      diffStats: {
        files: mergedFiles,
        addedLines: parsedStats.addedLines,
        removedLines: parsedStats.removedLines,
        totalChangedLines: parsedStats.totalChangedLines,
      },
      diffHash,
      diffIncluded: Boolean(includeDiff),
      diffUnchanged,
      diff: includeDiff ? (diffUnchanged ? "" : combinedDiff) : null,
      events: [],
      turnError: latestTurn?.error || null,
    };
  }

  _buildWriterLockedUiResult(action, threadId, pendingMessage = null) {
    this.writerLockedThreads.add(threadId);
    return {
      ok: false,
      code: "WRITER_LOCKED",
      writerLocked: true,
      canFork: true,
      action,
      threadId,
      pendingMessage: pendingMessage || null,
      error:
        "该会话正被 Codex Desktop 占用写锁，无法直接写入。点击「Fork 并发送」或「Fork 接管」即可基于完整上下文在共享守护进程中继续。",
    };
  }

  async executeUiAction(args = {}) {
    const { action, threadId } = args;
    if (!action) throw new Error("action is required");

    switch (action) {
      case "create_session": {
        const chosenModel = args.model ? String(args.model).trim() : undefined;
        const chosenEffort = args.effort ? String(args.effort).trim() : undefined;
        const session = await this.startSession({
          cwd: args.cwd || undefined,
          name: args.name ? String(args.name).trim() : undefined,
          model: chosenModel,
          effort: chosenEffort,
          sandbox: args.sandbox || "workspace-write",
          mode: args.mode || this.defaultMode,
          allowedPaths: Array.isArray(args.allowedPaths)
            ? args.allowedPaths
            : undefined,
          worktree: Boolean(args.worktree),
          worktreeSlug: args.worktreeSlug || undefined,
          baseRef: args.baseRef || undefined,
          autoCompact: Boolean(args.autoCompact),
          requirePlanApproval: Boolean(args.requirePlanApproval),
          verifyCommands: Array.isArray(args.verifyCommands)
            ? args.verifyCommands
            : undefined,
          structuredDelivery: Boolean(args.structuredDelivery),
          initialPrompt: String(args.prompt ?? args.message ?? "").trim(),
        });
        const initialPrompt = String(args.prompt ?? args.message ?? "").trim();
        let dispatched = null;
        if (initialPrompt) {
          dispatched = await this.dispatch({
            threadId: session.threadId,
            prompt: initialPrompt,
            model: chosenModel,
            effort: chosenEffort,
            verifyCommands: Array.isArray(args.verifyCommands)
              ? args.verifyCommands
              : undefined,
            structuredDelivery: Boolean(args.structuredDelivery),
            images: args.images,
            mentions: args.mentions,
          });
        }
        return {
          ok: true,
          action,
          threadId: session.threadId,
          result: { session, dispatched },
        };
      }

      case "handoff": {
        if (!threadId) throw new Error("threadId is required");
        const res = await this.handoffSession({
          threadId,
          restoreFiles: args.restoreFiles ?? true,
          lessonsLearned: args.lessonsLearned || args.message || undefined,
          prompt: args.prompt || undefined,
          recordToHarness: Boolean(args.recordToHarness),
        });
        return {
          ok: true,
          action,
          threadId: res.newThreadId,
          result: res,
        };
      }

      case "fork": {
        if (!threadId) throw new Error("threadId is required");
        const forked = await this.forkSession({
          threadId,
          name: args.name ? String(args.name).trim() : undefined,
          cwd: args.cwd || undefined,
          model: args.model ? String(args.model).trim() : undefined,
          effort: args.effort ? String(args.effort).trim() : undefined,
          sandbox: args.sandbox || undefined,
          mode: args.mode || this.defaultMode,
          prompt: args.prompt,
          message: args.message,
          mentions: args.mentions,
        });
        return {
          ok: true,
          action,
          threadId: forked.forkedThreadId,
          result: forked,
        };
      }

      case "revert": {
        if (!threadId) throw new Error("threadId is required");
        const res = await this.revert({
          threadId,
          beforeTurnId: args.turnId || args.beforeTurnId || undefined,
          restoreFiles: Boolean(args.restoreFiles),
          reason: args.reason || "User reverted turn from Codex Live panel",
        });
        return { ok: res.threadReverted && !res.partialFailure, error: res.warning, action, threadId, result: res };
      }

      case "compact": {
        if (!threadId) throw new Error("threadId is required");
        const res = await this.compactSession({
          threadId,
          reanchor: args.reanchor ?? true,
        });
        return { ok: true, action, threadId, result: res };
      }

      case "review": {
        const res = await this.reviewSession({
          threadId: threadId || null,
          cwd: args.cwd || undefined,
          target: args.target || "uncommittedChanges",
          baseBranch: args.baseBranch || undefined,
          commitSha: args.commitSha || undefined,
          customInstructions: args.customInstructions || undefined,
          engine: args.engine || "structured",
          waitForResult: false,
        });
        return {
          ok: true,
          action,
          threadId: res.reviewerThreadId,
          result: res,
        };
      }

      case "review_reject": {
        if (!threadId) throw new Error("threadId is required");
        const res = await this.sendReviewFeedback({
          threadId,
          customNote: args.message || "",
        });
        return { ok: true, action, threadId, result: res };
      }

      case "worktree_merge": {
        if (!threadId) throw new Error("threadId is required");
        const res = await this.manageWorktree({
          threadId,
          action: "merge",
          commitMessage: args.message || null,
          cleanup: args.cleanup ?? true,
        });
        return { ok: res.merged && !res.cleanupError, action, threadId, error: res.error || res.cleanupError, result: res };
      }

      case "worktree_remove": {
        if (!threadId) throw new Error("threadId is required");
        const res = await this.manageWorktree({
          threadId,
          action: "remove",
          force: Boolean(args.force),
        });
        return { error: res.branchError, ok: !res.branchError, action, threadId, result: res };
      }

      case "attach": {
        if (!threadId) throw new Error("threadId is required");
        try {
          const attached = await this.startSession({
            threadId,
            mode: args.mode || this.defaultMode,
          });
          return { ok: true, action, threadId, result: attached };
        } catch (err) {
          if (isWriterLockError(err)) {
            return this._buildWriterLockedUiResult(action, threadId, null);
          }
          throw err;
        }
      }

      case "detach": {
        if (!threadId) throw new Error("threadId is required");
        const closed = await this.closeSession({
          threadId,
          interruptIfRunning: false,
          archive: false,
        });
        return { ok: true, action, threadId, result: closed };
      }

      case "interrupt": {
        if (!threadId) throw new Error("threadId is required");
        if (this.monitors.has(threadId)) {
          const res = await this.interrupt({
            threadId,
            turnId: args.turnId || undefined,
            followUpPrompt: args.followUpPrompt,
          });
          return { ok: true, action, threadId, result: res };
        }
        // Passive daemon thread: prefer explicit turnId from UI, else look up active turn
        await this.client.ensureConnected();
        let targetTurnId = args.turnId || null;
        if (!targetTurnId) {
          const turnsRes = await this.client.request("thread/turns/list", {
            threadId,
            limit: 1,
            itemsView: "notLoaded",
            sortDirection: "desc",
          });
          targetTurnId = turnsRes?.data?.[0]?.id || null;
        }
        if (!targetTurnId) {
          throw new Error(`No active turn found on thread ${threadId}`);
        }
        try {
          await this.client.request("turn/interrupt", {
            threadId,
            turnId: targetTurnId,
          });
        } catch (err) {
          if (isWriterLockError(err)) {
            return this._buildWriterLockedUiResult(action, threadId, null);
          }
          throw err;
        }
        return {
          ok: true,
          action,
          threadId,
          result: { threadId, interruptedTurnId: targetTurnId, stoppedConfirmed: false },
        };
      }

      case "steer": {
        if (!threadId) throw new Error("threadId is required");
        if (!args.message || !String(args.message).trim()) {
          throw new Error("message is required");
        }
        const chosenModel = args.model ? String(args.model).trim() : undefined;
        const chosenEffort = args.effort ? String(args.effort).trim() : undefined;
        if (!this.monitors.has(threadId)) {
          try {
            await this.startSession({
              threadId,
              mode: this.defaultMode,
              model: chosenModel,
              effort: chosenEffort,
            });
          } catch (err) {
            if (isWriterLockError(err)) {
              return this._buildWriterLockedUiResult(
                action,
                threadId,
                String(args.message).trim(),
              );
            }
            throw err;
          }
        }
        try {
          const res = await this.steer({
            threadId,
            turnId: args.turnId || undefined,
            message: args.message,
            images: args.images,
            mentions: args.mentions,
            model: chosenModel,
            effort: chosenEffort,
            strategy: args.strategy || "interrupt",
          });
          return { ok: true, action, threadId, result: res };
        } catch (err) {
          if (isWriterLockError(err)) {
            return this._buildWriterLockedUiResult(
              action,
              threadId,
              String(args.message).trim(),
            );
          }
          throw err;
        }
      }

      case "set_model_config": {
        if (!threadId) throw new Error("threadId is required");
        const nextModel = args.model ? String(args.model).trim() : null;
        const nextEffort = args.effort ? String(args.effort).trim() : null;
        const existing = this.threadConfigOverrides.get(threadId) || {};
        const merged = {
          model: nextModel || existing.model || null,
          effort: nextEffort || existing.effort || null,
        };
        this.threadConfigOverrides.set(threadId, merged);

        const mon = this.monitors.get(threadId);
        if (mon) {
          if (merged.model) mon.model = merged.model;
          if (merged.effort) mon.effort = merged.effort;
          mon.recordEvent("model_config_updated", {
            model: mon.model,
            effort: mon.effort,
          });
          mon._emitStateChange("model_config_updated");
          this._persistRuntimeState();
        }
        return {
          ok: true,
          action,
          threadId,
          result: {
            threadId,
            model: mon ? mon.model : merged.model,
            effort: mon ? mon.effort : merged.effort,
          },
        };
      }

      case "respond": {
        const res = await this.respond({
          threadId,
          requestId: args.requestId,
          decision: args.decision,
          reply: args.reply,
          steerAfter: args.steerAfter,
        });
        return { ok: true, action, threadId, result: res };
      }

      case "refresh_quota": {
        await this.client.ensureConnected();
        const quota = await this._getAccountQuota({ force: true });
        return {
          ok: true,
          action,
          threadId: threadId || null,
          result: { accountQuota: quota },
        };
      }

      case "harness_toggle": {
        const res = await this.manageHarness({
          action: args.enabled ? "enable" : "disable",
          lessonId: args.lessonId,
          cwd: args.cwd || null,
          threadId: threadId || null,
        });
        return { ok: true, action, threadId, result: res };
      }

      case "harness_delete": {
        const res = await this.manageHarness({
          action: "delete",
          lessonId: args.lessonId,
          cwd: args.cwd || null,
          threadId: threadId || null,
        });
        return { ok: true, action, threadId, result: res };
      }

      case "harness_sync_agents": {
        const res = await this.manageHarness({
          action: "sync_agents_md",
          cwd: args.cwd || null,
          threadId: threadId || null,
          includeGlobal: Boolean(args.includeGlobal),
        });
        return { ok: true, action, threadId, result: res };
      }

      default:
        throw new Error(`Unsupported UI action: ${action}`);
    }
  }

  shutdown() {
    this.monitors.clear();
    this.requestIndex.clear();
    this._removeOwnRuntimeStateFile();
    this.client.close();
  }
}
