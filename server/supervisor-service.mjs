import path from "node:path";
import { CodexAppServerClient, probeDaemonInfo } from "./codex-client.mjs";
import {
  HarnessStore,
  buildCandidateLessonsFromSignals,
} from "./harness.mjs";
import {
  DEFAULT_AUTO_INTERRUPT_ANOMALIES,
  ThreadMonitor,
  normalizeCommandSignature,
  parseUnifiedDiffStats,
} from "./watchdog.mjs";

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

export function buildSupervisorDeveloperInstructions({
  mode = "balanced",
  allowedPaths = [],
  enableAskSupervisor = true,
  harnessPromptBlock = "",
  extraInstructions = "",
} = {}) {
  const lines = [
    "You are working as an engineering execution agent supervised in real time by a senior architect (Antigravity).",
    "Follow these collaboration rules:",
    "1. For any non-trivial task, publish a clear, concise plan before editing files so your supervisor can review the approach early.",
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

  if (mode === "strict") {
    lines.push(
      "8. Strict supervision mode is active: keep edits atomic and explain intent clearly before running commands.",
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

export class SupervisorService {
  constructor(options = {}) {
    this.defaultMode =
      options.defaultMode || process.env.CODEX_SUPERVISOR_MODE || "balanced";
    this.defaultHeartbeatSec =
      Number(
        options.defaultHeartbeatSec ??
          process.env.CODEX_SUPERVISOR_HEARTBEAT_SEC,
      ) || 180;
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
    this.requestCounter = 1;
    this.requestIndex = new Map(); // requestId -> threadId

    this._bindClientEvents();
  }

  _bindClientEvents() {
    this.client.on("notification", ({ method, params }) => {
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
        this.requestIndex.set(requestKey, threadId);
      }
    });

    this.client.on("disconnected", (reason) => {
      for (const monitor of this.monitors.values()) {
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
    const daemonProbe = await probeDaemonInfo(this.client.codexBin);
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

    const result = {
      connection,
      connectError,
      localDaemonProbe: daemonProbe,
      defaults: {
        mode: this.defaultMode,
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

    const mode = args.mode || this.defaultMode || "balanced";
    const heartbeatSec = Number(args.heartbeatSec) || this.defaultHeartbeatSec || 180;
    const stallSec =
      args.stallSec !== undefined ? Number(args.stallSec) : this.defaultStallSec;
    const sandbox = args.sandbox || "workspace-write";
    const approvalPolicy = args.approvalPolicy || defaultApprovalPolicyForMode(mode);
    const allowedPaths = Array.isArray(args.allowedPaths)
      ? args.allowedPaths.filter(Boolean)
      : [];
    const enableAskSupervisor = args.enableAskSupervisor ?? true;
    const useHarness = args.useHarness ?? true;
    const cwd = args.cwd ? path.resolve(args.cwd) : process.cwd();

    const compiledHarness = useHarness
      ? this.harness.compileForSession(cwd, {
          maxRules: args.harnessMaxRules ?? 15,
          maxChars: args.harnessMaxChars ?? 2400,
        })
      : {
          selectedLessons: [],
          promptBlock: "",
          runtimeGuards: { commandGuards: [], forbidPathGuards: [] },
          paths: { globalHarnessPath: this.harness.globalPath, projectHarnessPath: null },
        };

    const developerInstructions = buildSupervisorDeveloperInstructions({
      mode,
      allowedPaths,
      enableAskSupervisor,
      harnessPromptBlock: compiledHarness.promptBlock,
      extraInstructions: args.extraInstructions || "",
    });

    let threadResp;
    let attached = false;

    if (args.threadId) {
      attached = true;
      const resumeParams = {
        threadId: args.threadId,
        cwd: args.cwd ? cwd : null,
        model: args.model || null,
        sandbox,
        approvalPolicy,
        developerInstructions,
      };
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
        dynamicTools: enableAskSupervisor ? [ASK_SUPERVISOR_TOOL_SPEC] : null,
        ephemeral: args.ephemeral ?? false,
        threadSource: args.threadSource ?? "user",
        sessionStartSource: args.sessionStartSource ?? "startup",
        projectId: args.projectId || null,
        serviceName: "antigravity-codex-supervisor",
      };
      threadResp = await this.client.request("thread/start", startParams);
    }

    const thread = threadResp?.thread || {};
    const threadId = thread.id || args.threadId;
    if (!threadId) {
      throw new Error("codex app-server did not return a thread.id");
    }

    if (args.name) {
      try {
        await this.client.request("thread/name/set", {
          threadId,
          name: String(args.name),
        });
      } catch {
        // Non-fatal if thread naming fails
      }
    }

    const resolvedCwd = threadResp?.cwd || thread.cwd || cwd;
    const resolvedModel = threadResp?.model || args.model || null;

    const monitor = new ThreadMonitor({
      threadId,
      name: args.name || thread.name || null,
      cwd: resolvedCwd,
      model: resolvedModel,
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
      onAutoInterrupt: ({ threadId: tid, turnId: activeTid }) => {
        this._fireAutoInterrupt(tid, activeTid);
      },
    });
    monitor.originator = thread.originator || (attached ? null : "codex-supervisor");
    monitor.forkedFromId = thread.forkedFromId || null;
    this.monitors.set(threadId, monitor);
    this.writerLockedThreads.delete(threadId);

    // When attaching to an existing daemon thread, hydrate any currently running turn
    // so turnStatus, activeTurnId, and active commandExecution are known immediately.
    if (attached) {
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
        } catch {
          // Non-fatal if daemon doesn't support paginated turns list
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
      sandbox,
      approvalPolicy: threadResp?.approvalPolicy || approvalPolicy,
      mode,
      heartbeatSec,
      stallSec,
      turnStatus: monitor.turnStatus,
      activeTurnId: monitor.activeTurnId,
      allowedPaths,
      autoInterruptOn: [...monitor.autoInterruptOn],
      askSupervisorEnabled: enableAskSupervisor && !attached,
      harnessApplied: {
        enabled: useHarness,
        lessonCount: compiledHarness.selectedLessons.length,
        injectedLessonIds: compiledHarness.selectedLessons.map((l) => l.id),
        commandGuardCount: compiledHarness.runtimeGuards.commandGuards.length,
        forbidPathGuardCount: compiledHarness.runtimeGuards.forbidPathGuards.length,
        ...compiledHarness.paths,
      },
      transport: this.client.getConnectionInfo().activeTransport,
      viewCommands: {
        liveBoard: "codex agents",
        attachThread: `codex resume ${threadId}`,
      },
      note: attached
        ? "Attached to existing daemon thread. Note: dynamicTools only apply to newly created threads."
        : "Session started on shared codex app-server with auto-loaded failure harness. Use codex_dispatch to send a task, then codex_watch to supervise.",
    };
  }

  async dispatch(args = {}) {
    const { threadId, prompt } = args;
    if (!threadId) throw new Error("threadId is required");
    if (!prompt || !String(prompt).trim()) throw new Error("prompt is required");

    const monitor = this._getMonitorOrThrow(threadId);
    if (Array.isArray(args.allowedPaths)) {
      monitor.allowedPaths = args.allowedPaths.filter(Boolean);
    }
    if (args.mode) {
      monitor.mode = args.mode;
    }

    const turnParams = {
      threadId,
      input: [{ type: "text", text: String(prompt) }],
      cwd: args.cwd ? path.resolve(args.cwd) : monitor.cwd,
      model: args.model || null,
      effort: args.effort || null,
    };

    const resp = await this.client.request("turn/start", turnParams);
    const turnId = resp?.turn?.id || null;
    if (turnId) {
      monitor.resetTurnTelemetry(turnId);
    } else {
      monitor.turnStatus = "inProgress";
      monitor.turnStartedAt = Date.now();
    }

    monitor.recordEvent("dispatched", {
      turnId,
      promptPreview: String(prompt).slice(0, 200),
    });

    return {
      threadId,
      turnId,
      status: resp?.turn?.status || "inProgress",
      mode: monitor.mode,
      heartbeatSec: monitor.heartbeatSec,
      stallSec: monitor.stallSec,
      nextStep: `Call codex_watch(threadId="${threadId}") to wait quietly until plan_ready, approvals, anomalies/stalls, completion, or ${monitor.heartbeatSec}s quiet heartbeat.`,
    };
  }

  async watch(args = {}) {
    const { threadId, waitSeconds, wakeOn } = args;
    if (!threadId) throw new Error("threadId is required");
    const monitor = this._getMonitorOrThrow(threadId);
    return monitor.watch({ waitSeconds, wakeOn });
  }

  _fireAutoInterrupt(threadId, turnId) {
    const monitor = this.monitors.get(threadId);
    if (monitor) {
      for (const [reqKey, pending] of [...monitor.pendingRequests.entries()]) {
        if (pending.turnId === turnId) {
          this._cancelPendingRequest(monitor, reqKey, pending);
        }
      }
    }
    this.client
      .request("turn/interrupt", { threadId, turnId })
      .catch(() => {
        // Ignore if turn already finished before interrupt arrived
      });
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

      const resp = await this.client.request("turn/steer", {
        threadId,
        expectedTurnId,
        input: [{ type: "text", text: String(message) }],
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
          this._cancelPendingRequest(monitor, reqKey, pending);
        }
      }

      const endPromise = monitor.waitForTurnEnd(targetTurnId, 5000);
      await this.client.request("turn/interrupt", {
        threadId,
        turnId: targetTurnId,
      });
      await endPromise;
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
        this._cancelPendingRequest(monitor, reqKey, pending);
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
    await endPromise;

    const result = {
      threadId,
      interruptedTurnId: targetTurnId,
      turnStatus: monitor.turnStatus,
    };

    if (followUpPrompt && String(followUpPrompt).trim()) {
      result.followUp = await this.dispatch({
        threadId,
        prompt: followUpPrompt,
      });
    }

    return result;
  }

  _cancelPendingRequest(monitor, reqKey, pending) {
    monitor.consumePendingRequest(reqKey);
    this.requestIndex.delete(reqKey);
    try {
      if (
        pending.kind === "command_approval" ||
        pending.kind === "file_approval"
      ) {
        this.client.respondServerRequest(pending.rpcId, { decision: "cancel" });
      } else if (
        pending.kind === "ask_supervisor" ||
        pending.kind === "dynamic_tool"
      ) {
        this.client.respondServerRequest(pending.rpcId, {
          success: false,
          contentItems: [
            {
              type: "inputText",
              text: "Turn interrupted by supervisor.",
            },
          ],
        });
      } else {
        this.client.failServerRequest(
          pending.rpcId,
          -32000,
          "Turn interrupted by supervisor",
        );
      }
    } catch {
      // Ignore if socket already closed
    }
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
    const pending = monitor.consumePendingRequest(requestId);
    this.requestIndex.delete(requestId);
    if (!pending) {
      throw new Error(`Request "${requestId}" is no longer pending on thread ${threadId}.`);
    }

    let responsePayload;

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
      responsePayload = { decision };
      this.client.respondServerRequest(pending.rpcId, responsePayload);
    } else if (pending.kind === "permissions_approval") {
      const allow = args.decision === "accept" || args.decision === "acceptForSession";
      responsePayload = {
        permissions: allow ? pending.details?.permissions || {} : {},
        scope: args.decision === "acceptForSession" ? "session" : "turn",
      };
      this.client.respondServerRequest(pending.rpcId, responsePayload);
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
      this.client.respondServerRequest(pending.rpcId, responsePayload);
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
      this.client.respondServerRequest(pending.rpcId, responsePayload);
    } else {
      responsePayload = args.rawResponse ?? { ok: true };
      this.client.respondServerRequest(pending.rpcId, responsePayload);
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
    const { threadId, beforeTurnId, fork = false } = args;
    if (!threadId) throw new Error("threadId is required");
    const monitor = this._getMonitorOrThrow(threadId);

    if (monitor.turnStatus === "inProgress" && monitor.activeTurnId) {
      await this.interrupt({ threadId, turnId: monitor.activeTurnId });
    }

    if (fork) {
      const forkResp = await this.client.request("thread/fork", {
        threadId,
        cwd: monitor.cwd,
        model: monitor.model,
        sandbox: monitor.sandbox,
      });
      const forkedId = forkResp?.thread?.id;
      if (forkedId) {
        const forkedMonitor = new ThreadMonitor({
          threadId: forkedId,
          name: monitor.name ? `${monitor.name} (fork)` : null,
          cwd: monitor.cwd,
          model: monitor.model,
          sandbox: monitor.sandbox,
          mode: monitor.mode,
          heartbeatSec: monitor.heartbeatSec,
          allowedPaths: [...monitor.allowedPaths],
          maxDiffLines: monitor.maxDiffLines,
          maxConsecutiveCmdFailures: monitor.maxConsecutiveCmdFailures,
          harnessGuards: monitor.harnessGuards,
          injectedLessonIds: [...monitor.injectedLessonIds],
          autoInterruptOn: [...monitor.autoInterruptOn],
          onAutoInterrupt: ({ threadId: tid, turnId: activeTid }) => {
            this._fireAutoInterrupt(tid, activeTid);
          },
        });
        this.monitors.set(forkedId, forkedMonitor);
      }
      return {
        originalThreadId: threadId,
        forkedThreadId: forkedId,
        note: "Forked thread created and attached to supervisor.",
      };
    }

    const targetBeforeTurnId =
      beforeTurnId ||
      monitor.lastCompletedTurnId ||
      monitor.activeTurnId ||
      monitor.turnHistory[monitor.turnHistory.length - 1]?.turnId;

    if (!targetBeforeTurnId) {
      throw new Error(
        `No turnId known to revert on thread ${threadId}. Pass beforeTurnId explicitly or inspect history first.`,
      );
    }

    const revertResp = await this.client.request("thread/revert", {
      threadId,
      beforeTurnId: targetBeforeTurnId,
    });

    monitor.turnStatus = "idle";
    monitor.activeTurnId = null;
    monitor.recordEvent("supervisor_reverted", {
      beforeTurnId: targetBeforeTurnId,
    });
    monitor.recordFailureSignal("supervisor_reverted", {
      beforeTurnId: targetBeforeTurnId,
      reason: args.reason || "Supervisor reverted bad turn",
    });

    return {
      threadId,
      revertedBeforeTurnId: targetBeforeTurnId,
      result: revertResp,
      warning:
        "thread/revert rolls back Codex's persisted conversation history only — it does NOT revert local filesystem edits. Run git checkout/restore if you also want to discard file changes.",
    };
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
    const { threadId, interruptIfRunning = false, archive = false } = args;
    if (!threadId) throw new Error("threadId is required");
    const monitor = this.monitors.get(threadId);

    if (monitor && interruptIfRunning && monitor.turnStatus === "inProgress") {
      await this.interrupt({ threadId });
    }

    if (archive) {
      await this.client.request("thread/archive", { threadId });
    }

    if (monitor) {
      for (const reqKey of monitor.pendingRequests.keys()) {
        this.requestIndex.delete(reqKey);
      }
      this.monitors.delete(threadId);
    }

    return {
      threadId,
      detached: true,
      archived: archive,
    };
  }

  _refreshHarnessGuardsForScope({ scope = "all", cwd = null } = {}) {
    const hotUpdatedThreads = [];
    for (const monitor of this.monitors.values()) {
      const matches =
        scope === "global" ||
        scope === "all" ||
        !cwd ||
        path.resolve(monitor.cwd) === path.resolve(cwd);
      if (matches) {
        const compiled = this.harness.compileForSession(monitor.cwd);
        monitor.harnessGuards = compiled.runtimeGuards;
        monitor.injectedLessonIds = compiled.selectedLessons.map((l) => l.id);
        monitor.recordEvent("harness_guards_refreshed", {
          lessonCount: compiled.selectedLessons.length,
          commandGuardCount: compiled.runtimeGuards.commandGuards.length,
          forbidPathGuardCount: compiled.runtimeGuards.forbidPathGuards.length,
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
      cwd = this.monitors.get(args.threadId).cwd;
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

    return {
      ...recorded,
      hotUpdatedThreads,
      note:
        "Lesson saved to persistent failure harness. Future Codex sessions in this scope will automatically receive it in developerInstructions, and any executable guard rules are now active immediately on matching running sessions.",
    };
  }

  async manageHarness(args = {}) {
    const action = args.action || "list";
    let cwd = args.cwd ? path.resolve(args.cwd) : null;
    if (!cwd && args.threadId && this.monitors.has(args.threadId)) {
      cwd = this.monitors.get(args.threadId).cwd;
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
        .map(({ _filePath, ...rest }) => rest);
      return {
        count: lessons.length,
        cwd,
        globalHarnessPath: this.harness.globalPath,
        lessons,
      };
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
      `Unsupported harness action "${action}". Expected one of: list, candidates, delete, enable, disable, promote.`,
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
        .request("thread/read", { threadId: sourceThreadId, includeTurns: false })
        .catch(() => null);
      sourceThread = readRes?.thread || {};
    }

    const mode = args.mode || existingMonitor?.mode || this.defaultMode || "balanced";
    const heartbeatSec =
      Number(args.heartbeatSec) ||
      existingMonitor?.heartbeatSec ||
      this.defaultHeartbeatSec ||
      180;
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
    const enableAskSupervisor = args.enableAskSupervisor ?? true;
    const useHarness = args.useHarness ?? true;
    const rawCwd = args.cwd || existingMonitor?.cwd || sourceThread.cwd || process.cwd();
    const cwd = path.resolve(rawCwd);
    const model = args.model || existingMonitor?.model || sourceThread.model || null;

    const compiledHarness = useHarness
      ? this.harness.compileForSession(cwd, {
          maxRules: args.harnessMaxRules ?? 15,
          maxChars: args.harnessMaxChars ?? 2400,
        })
      : {
          selectedLessons: [],
          promptBlock: "",
          runtimeGuards: { commandGuards: [], forbidPathGuards: [] },
          paths: { globalHarnessPath: this.harness.globalPath, projectHarnessPath: null },
        };

    const developerInstructions = buildSupervisorDeveloperInstructions({
      mode,
      allowedPaths,
      enableAskSupervisor,
      harnessPromptBlock: compiledHarness.promptBlock,
      extraInstructions: args.extraInstructions || "",
    });

    const forkResp = await this.client.request("thread/fork", {
      threadId: sourceThreadId,
      cwd,
      model,
      sandbox,
      approvalPolicy,
      developerInstructions,
      ephemeral: args.ephemeral ?? false,
      excludeTurns: true,
      threadSource: args.threadSource ?? "user",
    });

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
      try {
        await this.client.request("thread/name/set", {
          threadId: forkedId,
          name: resolvedName,
        });
      } catch {
        // Non-fatal if thread naming fails
      }
    }

    const resolvedCwd = forkResp?.cwd || forkedThread.cwd || cwd;
    const resolvedModel = forkResp?.model || model || null;

    const monitor = new ThreadMonitor({
      threadId: forkedId,
      name: resolvedName || forkedThread.name || null,
      cwd: resolvedCwd,
      model: resolvedModel,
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
      onAutoInterrupt: ({ threadId: tid, turnId: activeTid }) => {
        this._fireAutoInterrupt(tid, activeTid);
      },
    });
    monitor.originator = forkedThread.originator || "codex-supervisor";
    monitor.forkedFromId = forkedThread.forkedFromId || sourceThreadId;
    this.monitors.set(forkedId, monitor);
    this.writerLockedThreads.delete(forkedId);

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
    } catch {
      // Non-fatal if daemon doesn't support turns list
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
        prompt: initialPrompt,
        cwd: resolvedCwd,
        model: resolvedModel || undefined,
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
        ? "Forked thread onto shared daemon and dispatched your message."
        : "Forked thread onto shared daemon and attached supervision.",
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
      const [loadedRes, listRes] = await Promise.all([
        this.client.request("thread/loaded/list", {}).catch(() => ({ data: [] })),
        this.client
          .request("thread/list", { limit })
          .catch(() => ({ data: [] })),
      ]);
      loadedIds = new Set(Array.isArray(loadedRes?.data) ? loadedRes.data : []);
      daemonThreadsRaw = Array.isArray(listRes?.data) ? listRes.data : [];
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
          { includeDiff },
        );
      } else if (connection.connected) {
        selected = await this._projectPassiveDaemonThread(
          selectedId,
          threadMap.get(selectedId) || null,
          { includeDiff },
        );
      }
    }

    // Harness summary for selected thread's cwd (or global)
    const harnessCwd = selected?.cwd || null;
    const harnessLessons = this.harness
      .listLessons({ cwd: harnessCwd, scope: "all", includeDisabled: true })
      .slice(0, 20)
      .map(({ _filePath, ...rest }) => rest);

    // Recent workspace directories to pre-populate the "+ 新建会话" drawer
    const recentCwds = [];
    const seenCwds = new Set();
    const pushCwd = (dir) => {
      if (!dir || typeof dir !== "string") return;
      const trimmed = dir.trim();
      if (!trimmed || seenCwds.has(trimmed)) return;
      seenCwds.add(trimmed);
      recentCwds.push(trimmed);
    };
    pushCwd(selected?.cwd);
    for (const t of threads) {
      pushCwd(t.cwd);
      if (recentCwds.length >= 10) break;
    }
    pushCwd(process.cwd());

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
      threads,
      selectedThreadId: selectedId,
      selected,
      harness: {
        cwd: harnessCwd,
        globalHarnessPath: this.harness.globalPath,
        lessons: harnessLessons,
      },
    };
  }

  _projectSupervisedMonitor(m, { includeDiff = true } = {}) {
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

    return {
      source: "supervised",
      canAttach: false,
      canFork: true,
      originator: m.originator || "codex-supervisor",
      forkedFromId: m.forkedFromId || null,
      desktopOwned: false,
      writerLocked: false,
      threadId: m.threadId,
      name: m.name || m.threadId.slice(0, 8),
      cwd: m.cwd,
      model: m.model,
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
        ? m.currentAgentMessage.slice(-6000)
        : "",
      agentMessages: m.agentMessages.slice(-8).map((msg) => ({
        itemId: msg.itemId,
        phase: msg.phase,
        ts: msg.ts,
        text: String(msg.text || "").slice(-4000),
      })),
      commands: m.commands.slice(-20).map((c) => ({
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
      diff: includeDiff ? String(m.diffText || "").slice(0, 40000) : "",
      events: m.events.slice(-40),
      turnError: m.turnError,
    };
  }

  async _projectPassiveDaemonThread(threadId, meta, { includeDiff = true } = {}) {
    const [readRes, turnsRes] = await Promise.all([
      this.client
        .request("thread/read", { threadId, includeTurns: false })
        .catch(() => null),
      this.client
        .request("thread/turns/list", {
          threadId,
          limit: 4,
          itemsView: "full",
          sortDirection: "desc",
        })
        .catch(() => ({ data: [] })),
    ]);

    const t = readRes?.thread || {};
    const turnsDesc = Array.isArray(turnsRes?.data) ? turnsRes.data : [];
    const turns = [...turnsDesc].reverse(); // oldest -> newest of recent 4 turns
    const latestTurn = turns[turns.length - 1] || null;

    const commands = [];
    const reasoningSummaries = [];
    const agentMessages = [];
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
        } else if (item.type === "agentMessage" && item.text) {
          agentMessages.push({
            itemId: item.id,
            phase: item.phase || null,
            ts: null,
            text: String(item.text).trim().slice(-4000),
          });
        } else if (item.type === "fileChange" && Array.isArray(item.changes)) {
          for (const ch of item.changes) {
            if (ch?.path) touchedFiles.add(ch.path);
            if (ch?.diff) {
              diffChunks.push(
                `diff --git a/${ch.path || "file"} b/${ch.path || "file"}\n+++ b/${ch.path || "file"}\n${ch.diff}`,
              );
            }
          }
        }
      }
    }

    const combinedDiff = diffChunks.join("\n").slice(0, 40000);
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
      name: t.name || meta?.name || threadId.slice(0, 8),
      cwd: t.cwd || meta?.cwd || null,
      model: t.model || meta?.model || null,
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
      agentMessages: agentMessages.slice(-8),
      commands: commands.slice(-20),
      diffStats: {
        files: mergedFiles,
        addedLines: parsedStats.addedLines,
        removedLines: parsedStats.removedLines,
        totalChangedLines: parsedStats.totalChangedLines,
      },
      diff: includeDiff ? combinedDiff : "",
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
        const session = await this.startSession({
          cwd: args.cwd || undefined,
          name: args.name ? String(args.name).trim() : undefined,
          model: args.model ? String(args.model).trim() : undefined,
          sandbox: args.sandbox || "workspace-write",
          mode: args.mode || this.defaultMode,
          allowedPaths: Array.isArray(args.allowedPaths)
            ? args.allowedPaths
            : undefined,
        });
        const initialPrompt = String(args.prompt ?? args.message ?? "").trim();
        let dispatched = null;
        if (initialPrompt) {
          dispatched = await this.dispatch({
            threadId: session.threadId,
            prompt: initialPrompt,
          });
        }
        return {
          ok: true,
          action,
          threadId: session.threadId,
          result: { session, dispatched },
        };
      }

      case "fork": {
        if (!threadId) throw new Error("threadId is required");
        const forked = await this.forkSession({
          threadId,
          name: args.name ? String(args.name).trim() : undefined,
          cwd: args.cwd || undefined,
          model: args.model ? String(args.model).trim() : undefined,
          sandbox: args.sandbox || undefined,
          mode: args.mode || this.defaultMode,
          prompt: args.prompt,
          message: args.message,
        });
        return {
          ok: true,
          action,
          threadId: forked.forkedThreadId,
          result: forked,
        };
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
          result: { threadId, interruptedTurnId: targetTurnId },
        };
      }

      case "steer": {
        if (!threadId) throw new Error("threadId is required");
        if (!args.message || !String(args.message).trim()) {
          throw new Error("message is required");
        }
        if (!this.monitors.has(threadId)) {
          try {
            await this.startSession({ threadId, mode: this.defaultMode });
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

      case "respond": {
        const res = await this.respond({
          threadId,
          requestId: args.requestId,
          decision: args.decision,
          reply: args.reply,
          steerAfter: args.steerAfter,
        });
        return { ok: true, action, result: res };
      }

      case "harness_toggle": {
        const res = await this.manageHarness({
          action: args.enabled ? "enable" : "disable",
          lessonId: args.lessonId,
          cwd: args.cwd || null,
          threadId: threadId || null,
        });
        return { ok: true, action, result: res };
      }

      case "harness_delete": {
        const res = await this.manageHarness({
          action: "delete",
          lessonId: args.lessonId,
          cwd: args.cwd || null,
          threadId: threadId || null,
        });
        return { ok: true, action, result: res };
      }

      default:
        throw new Error(`Unsupported UI action: ${action}`);
    }
  }

  shutdown() {
    this.client.close();
  }
}
