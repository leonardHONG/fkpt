#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpStdioServer } from "./mcp-protocol.mjs";
import { SupervisorService } from "./supervisor-service.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const MONITOR_APP_URI = "ui://codex-supervisor/monitor.html";
export const MONITOR_APP_MIME = "text/html;profile=mcp-app";

export const RESOURCE_DEFINITIONS = [
  {
    uri: MONITOR_APP_URI,
    name: "Codex Live Monitor",
    description:
      "Real-time embedded UI panel for monitoring and controlling Codex threads on the local codex app-server daemon.",
    mimeType: MONITOR_APP_MIME,
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
];

export function resolveMonitorHtmlPath() {
  if (process.env.CODEX_SUPERVISOR_APP_HTML) {
    return path.resolve(process.env.CODEX_SUPERVISOR_APP_HTML);
  }
  return path.resolve(__dirname, "../ui/dist/monitor.html");
}

export function readMonitorResource(uri) {
  if (uri !== MONITOR_APP_URI) return null;
  const htmlPath = resolveMonitorHtmlPath();
  if (!fs.existsSync(htmlPath)) {
    throw new Error(
      `Codex Live UI bundle not found at ${htmlPath}. Run 'npm run build:ui' in the codex-supervisor plugin directory.`,
    );
  }
  const text = fs.readFileSync(htmlPath, "utf8");
  return {
    uri: MONITOR_APP_URI,
    mimeType: MONITOR_APP_MIME,
    text,
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  };
}

export const TOOL_DEFINITIONS = [
  {
    name: "codex_status",
    description:
      "Check connection to the local codex app-server daemon, list currently supervised Codex sessions, and optionally list recent threads on the shared daemon.",
    inputSchema: {
      type: "object",
      properties: {
        includeDaemonThreads: {
          type: "boolean",
          description: "If true, also list recent threads from the shared local Codex daemon.",
          default: false,
        },
        limit: {
          type: "integer",
          description: "Max number of daemon threads to return when includeDaemonThreads is true.",
          default: 10,
        },
      },
    },
  },
  {
    name: "codex_session_start",
    description:
      "Start a new supervised Codex thread (or attach to an existing threadId on the shared daemon). Automatically loads learned failure-harness rules (both prompt guardrails and runtime watchdog blockers). Defaults to quiet balanced mode: plan review, dangerous/out-of-scope approval gating, anomaly & stall watchdog, ask_supervisor tool, and 180s quiet heartbeat.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Workspace root directory for Codex (required for new threads).",
        },
        threadId: {
          type: "string",
          description: "Optional existing Codex thread UUID to resume and attach supervision to.",
        },
        name: {
          type: "string",
          description: "Human-readable session name (visible in Codex Desktop and `codex agents`).",
        },
        model: {
          type: "string",
          description: "Optional model override for Codex (omit to use local Codex default).",
        },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write", "danger-full-access"],
          description: "Codex sandbox policy. Defaults to workspace-write.",
          default: "workspace-write",
        },
        mode: {
          type: "string",
          enum: ["balanced", "strict", "autonomous"],
          description:
            "Supervision mode. balanced (default): plan review + dangerous/out-of-scope approval gates + anomaly/stall watchdog + 180s quiet heartbeat, ordinary in-scope edits auto-approved. strict: gate all commands and file changes. autonomous: gate only critical risks and ask_supervisor.",
          default: "balanced",
        },
        approvalPolicy: {
          type: "string",
          enum: ["untrusted", "on-request", "never"],
          description: "Optional override of Codex approvalPolicy.",
        },
        allowedPaths: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional list of workspace-relative paths/directories Codex is permitted to modify. Edits outside these trigger approval/anomaly alerts.",
        },
        heartbeatSec: {
          type: "integer",
          description: "Quiet heartbeat interval in seconds for codex_watch (default: 180, non-intrusive when healthy).",
          default: 180,
        },
        stallSec: {
          type: "integer",
          description: "Wake immediately with stall_detected anomaly if Codex emits zero progress for this many seconds (default: 120; set 0 to disable).",
          default: 120,
        },
        maxDiffLines: {
          type: "integer",
          description: "Trigger large_diff anomaly when turn diff churn reaches this line count (default: 400).",
          default: 400,
        },
        maxConsecutiveCmdFailures: {
          type: "integer",
          description: "Trigger loop_detected anomaly after this many consecutive failed command runs (default: 3).",
          default: 3,
        },
        enableAskSupervisor: {
          type: "boolean",
          description: "Register the `ask_supervisor` dynamic tool so Codex can pause and ask you for guidance (default: true).",
          default: true,
        },
        useHarness: {
          type: "boolean",
          description: "Automatically load project + global learned failure-harness rules and runtime guards into this session (default: true).",
          default: true,
        },
        autoInterruptOn: {
          type: "array",
          items: {
            type: "string",
            enum: [
              "code_smell",
              "scope_violation",
              "loop_detected",
              "redundant_check_spam",
              "stall_detected",
              "large_diff",
            ],
          },
          description:
            "Anomalies that trigger an immediate <5ms Watchdog hard brake (turn/interrupt) before waking you. Defaults to ['code_smell', 'scope_violation', 'loop_detected', 'redundant_check_spam', 'stall_detected'] in balanced/strict mode. Pass [] to disable auto-interrupt.",
        },
        extraInstructions: {
          type: "string",
          description: "Extra architectural or scope instructions appended to Codex developerInstructions.",
        },
      },
    },
  },
  {
    name: "codex_dispatch",
    description:
      "Send a task prompt to a supervised Codex thread (non-blocking). Returns immediately with threadId and turnId; call codex_watch next to supervise execution.",
    inputSchema: {
      type: "object",
      required: ["threadId", "prompt"],
      properties: {
        threadId: {
          type: "string",
          description: "Target supervised Codex thread ID.",
        },
        prompt: {
          type: "string",
          description: "Clear task instructions, constraints, and acceptance criteria for Codex.",
        },
        cwd: {
          type: "string",
          description: "Optional working directory override for this turn.",
        },
        model: {
          type: "string",
          description: "Optional model override for this turn.",
        },
        effort: {
          type: "string",
          description: "Optional reasoning effort for this turn (e.g., low, medium, high, xhigh, max).",
        },
        allowedPaths: {
          type: "array",
          items: { type: "string" },
          description: "Optional updated allowedPaths scope for this turn.",
        },
      },
    },
  },
  {
    name: "codex_watch",
    description:
      "Wait quietly for the next supervision checkpoint on a running Codex thread. Returns immediately on approvals, ask_supervisor, plan_ready, anomalies/stalls, or turn completion; otherwise waits up to waitSeconds (default 180s) before returning a quiet heartbeat digest (does NOT disturb Codex when healthy).",
    inputSchema: {
      type: "object",
      required: ["threadId"],
      properties: {
        threadId: {
          type: "string",
          description: "Supervised Codex thread ID to watch.",
        },
        waitSeconds: {
          type: "integer",
          description: "Max seconds to wait before returning a quiet heartbeat digest (1-600, default: session heartbeatSec = 180).",
        },
        wakeOn: {
          type: "array",
          items: {
            type: "string",
            enum: [
              "plan_ready",
              "approval_required",
              "ask_supervisor",
              "user_input",
              "anomaly",
              "turn_completed",
              "turn_interrupted",
              "turn_failed",
              "error",
            ],
          },
          description: "Optional subset of trigger reasons to wake on (defaults to all triggers).",
        },
      },
    },
  },
  {
    name: "codex_steer",
    description:
      "Immediate interrupt-and-redirect course correction (default strategy='interrupt'): immediately kills any in-flight shell command/turn via turn/interrupt and dispatches your terse correction as the next turn on the same thread (preserving history). Pass strategy='queue' ONLY when you explicitly want an expensive in-flight command (e.g., GPU benchmark/build) to finish first before Codex reads your note.",
    inputSchema: {
      type: "object",
      required: ["threadId", "message"],
      properties: {
        threadId: {
          type: "string",
          description: "Supervised Codex thread ID.",
        },
        message: {
          type: "string",
          description: "Terse 1-3 sentence guidance: (1) why it is wrong, (2) what to do next.",
        },
        strategy: {
          type: "string",
          enum: ["interrupt", "queue"],
          description:
            "'interrupt' (default): immediately abort running command/turn via turn/interrupt and start a new turn with your message. 'queue': use native turn/steer, which waits until the current exec command completes.",
          default: "interrupt",
        },
        turnId: {
          type: "string",
          description: "Optional active turnId (defaults to the thread's current active turn).",
        },
      },
    },
  },
  {
    name: "codex_interrupt",
    description:
      "Hard interrupt: immediately stop Codex's active turn and running commands via native turn/interrupt while preserving thread context. Optionally dispatch a corrected followUpPrompt right away.",
    inputSchema: {
      type: "object",
      required: ["threadId"],
      properties: {
        threadId: {
          type: "string",
          description: "Supervised Codex thread ID.",
        },
        turnId: {
          type: "string",
          description: "Optional active turnId (defaults to the current active turn).",
        },
        followUpPrompt: {
          type: "string",
          description: "Optional corrected task prompt to dispatch immediately after interruption completes.",
        },
      },
    },
  },
  {
    name: "codex_respond",
    description:
      "Respond to a pending Codex request returned by codex_watch: approve/decline dangerous commands or out-of-scope file changes, answer an `ask_supervisor` tool call, or answer `requestUserInput`.",
    inputSchema: {
      type: "object",
      required: ["requestId"],
      properties: {
        requestId: {
          type: "string",
          description: "Pending requestId from codex_watch (e.g., req_1).",
        },
        threadId: {
          type: "string",
          description: "Optional threadId (inferred automatically from requestId).",
        },
        decision: {
          type: "string",
          enum: ["accept", "acceptForSession", "decline", "cancel"],
          description: "Decision for command_approval, file_approval, or permissions_approval.",
        },
        reply: {
          type: "string",
          description: "Supervisor answer text for ask_supervisor or user_input requests.",
        },
        answers: {
          type: "object",
          description: "Structured questionId -> answer(s) map for multi-question user_input requests.",
        },
        success: {
          type: "boolean",
          description: "Optional success flag for dynamic tool responses (default: true).",
          default: true,
        },
        steerAfter: {
          type: "string",
          description: "Optional mid-turn steer message sent right after responding (great for explaining WHY an approval was declined).",
        },
      },
    },
  },
  {
    name: "codex_revert",
    description:
      "Roll back Codex thread conversation history before a bad turn (thread/revert) or fork a clean branch (thread/fork). Note: thread/revert does not revert local disk files.",
    inputSchema: {
      type: "object",
      required: ["threadId"],
      properties: {
        threadId: {
          type: "string",
          description: "Supervised Codex thread ID.",
        },
        beforeTurnId: {
          type: "string",
          description: "Turn ID to exclude together with all later turns (defaults to latest turn).",
        },
        fork: {
          type: "boolean",
          description: "If true, fork the thread into a new supervised thread instead of mutating history in place.",
          default: false,
        },
      },
    },
  },
  {
    name: "codex_inspect",
    description:
      "On-demand deep inspection of a supervised Codex thread: full live diff, full command output logs, reasoning summaries, agent messages, watchdog events, or persisted daemon thread history.",
    inputSchema: {
      type: "object",
      required: ["threadId"],
      properties: {
        threadId: {
          type: "string",
          description: "Supervised Codex thread ID.",
        },
        section: {
          type: "string",
          enum: ["all", "diff", "commands", "messages", "reasoning", "events", "thread_history"],
          default: "all",
        },
        maxChars: {
          type: "integer",
          description: "Maximum characters returned per text section (default: 12000).",
          default: 12000,
        },
        itemId: {
          type: "string",
          description: "Optional specific Codex itemId to inspect in full.",
        },
      },
    },
  },
  {
    name: "codex_session_close",
    description:
      "Detach supervision from a Codex thread (optionally interrupting active work or archiving the thread on the daemon).",
    inputSchema: {
      type: "object",
      required: ["threadId"],
      properties: {
        threadId: {
          type: "string",
          description: "Supervised Codex thread ID.",
        },
        interruptIfRunning: {
          type: "boolean",
          default: false,
        },
        archive: {
          type: "boolean",
          default: false,
        },
      },
    },
  },
  {
    name: "codex_harness_record",
    description:
      "Persist a distilled failure lesson into the self-learning Codex harness (project `.codex-supervisor/harness.json` or global store). Automatically deduplicates similar rules, increments occurrence counts, injects into future Codex developerInstructions, and hot-enforces optional executable watchdog guards immediately.",
    inputSchema: {
      type: "object",
      required: ["rule"],
      properties: {
        rule: {
          type: "string",
          description: "Concise, actionable rule telling Codex what to do or avoid next time.",
        },
        mistake: {
          type: "string",
          description: "Brief description of the mistake Codex made that motivated this rule.",
        },
        trigger: {
          type: "string",
          description: "When this rule applies (e.g., 'Running Python tests in this repo').",
        },
        scope: {
          type: "string",
          enum: ["project", "global"],
          description: "Save to project-level harness (default, git-shareable) or global cross-project harness.",
          default: "project",
        },
        cwd: {
          type: "string",
          description: "Project root path (required for scope='project' unless threadId is given).",
        },
        threadId: {
          type: "string",
          description: "Optional supervised threadId to infer cwd automatically.",
        },
        category: {
          type: "string",
          enum: ["architecture", "command", "scope", "testing", "pitfall", "style"],
          default: "pitfall",
        },
        severity: {
          type: "string",
          enum: ["low", "medium", "high"],
          default: "medium",
        },
        guard: {
          type: "object",
          description: "Optional hard runtime guard enforced automatically by Watchdog.",
          properties: {
            blockCommandRegex: {
              type: "string",
              description: "Regex pattern for commands Watchdog should pause & gate before Codex runs them.",
            },
            forbidPaths: {
              type: "array",
              items: { type: "string" },
              description: "Relative path prefixes or filenames Watchdog should gate/flag if Codex attempts to modify them.",
            },
          },
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Optional keyword tags.",
        },
      },
    },
  },
  {
    name: "codex_harness_manage",
    description:
      "Inspect and manage the self-learning Codex failure harness: extract candidate failure lessons from a session (`candidates`), list active rules (`list`), disable/enable or delete stale rules, or promote a project rule to global (`promote`).",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["list", "candidates", "delete", "enable", "disable", "promote"],
          description: "Operation to perform on the harness store.",
        },
        threadId: {
          type: "string",
          description: "Required for action='candidates'; optional for inferring cwd.",
        },
        cwd: {
          type: "string",
          description: "Project root path for project-level harness rules.",
        },
        scope: {
          type: "string",
          enum: ["all", "project", "global"],
          default: "all",
        },
        category: {
          type: "string",
          enum: ["architecture", "command", "scope", "testing", "pitfall", "style"],
        },
        lessonId: {
          type: "string",
          description: "Target lesson ID for delete, enable, disable, or promote.",
        },
        includeDisabled: {
          type: "boolean",
          default: false,
        },
      },
    },
  },
  {
    name: "codex_open_monitor",
    title: "Codex Live",
    description:
      "Open or focus the embedded Codex Live monitor panel inside Antigravity (side pane or left sidebar) to watch live Codex reasoning, commands, diffs, approvals, and Watchdog status in real time.",
    _meta: {
      ui: {
        resourceUri: MONITOR_APP_URI,
        visibility: ["model", "app"],
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Codex Live" },
          { type: "global", title: "Codex Live" },
        ],
      },
    },
    inputSchema: {
      type: "object",
      properties: {
        threadId: {
          type: "string",
          description: "Optional Codex threadId to focus immediately in the live panel.",
        },
      },
    },
  },
  {
    name: "codex_ui_snapshot",
    title: "Codex Live Snapshot",
    description:
      "App-only polling endpoint returning real-time state of supervised and shared-daemon Codex threads for the embedded Codex Live UI.",
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
    inputSchema: {
      type: "object",
      properties: {
        threadId: {
          type: "string",
        },
        limit: {
          type: "integer",
          default: 25,
        },
        includeDiff: {
          type: "boolean",
          default: true,
        },
      },
    },
  },
  {
    name: "codex_ui_action",
    title: "Codex Live UI Action",
    description:
      "App-only endpoint allowing the embedded Codex Live panel to create supervised sessions, fork desktop-locked threads, interrupt, steer, attach, respond to approvals/ask_supervisor, or manage harness rules directly.",
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: [
            "create_session",
            "fork",
            "attach",
            "detach",
            "interrupt",
            "steer",
            "respond",
            "harness_toggle",
            "harness_delete",
          ],
        },
        threadId: { type: "string" },
        turnId: { type: "string" },
        name: { type: "string" },
        prompt: { type: "string" },
        message: { type: "string" },
        strategy: { type: "string", enum: ["interrupt", "queue"] },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write", "danger-full-access"],
        },
        model: { type: "string" },
        allowedPaths: {
          type: "array",
          items: { type: "string" },
        },
        requestId: { type: "string" },
        decision: {
          type: "string",
          enum: ["accept", "acceptForSession", "decline", "cancel"],
        },
        reply: { type: "string" },
        steerAfter: { type: "string" },
        followUpPrompt: { type: "string" },
        mode: { type: "string", enum: ["balanced", "strict", "autonomous"] },
        lessonId: { type: "string" },
        enabled: { type: "boolean" },
        cwd: { type: "string" },
      },
    },
  },
];

export async function dispatchToolCall(service, name, args) {
  switch (name) {
    case "codex_status":
      return service.status(args);
    case "codex_session_start":
      return service.startSession(args);
    case "codex_dispatch":
      return service.dispatch(args);
    case "codex_watch":
      return service.watch(args);
    case "codex_steer":
      return service.steer(args);
    case "codex_interrupt":
      return service.interrupt(args);
    case "codex_respond":
      return service.respond(args);
    case "codex_revert":
      return service.revert(args);
    case "codex_inspect":
      return service.inspect(args);
    case "codex_session_close":
      return service.closeSession(args);
    case "codex_harness_record":
      return service.recordHarnessLesson(args);
    case "codex_harness_manage":
      return service.manageHarness(args);
    case "codex_open_monitor": {
      const snapshot = await service.getMonitorSnapshot({
        threadId: args?.threadId || null,
      });
      const sel = snapshot.selected;
      const summary = sel
        ? `Codex Live opened on thread ${sel.threadId} (${sel.name || "unnamed"}, status=${sel.turnStatus}, running=${snapshot.counts.running}, pendingApprovals=${snapshot.counts.pendingApprovals}).`
        : `Codex Live opened (daemonConnected=${snapshot.daemon.connected}, threads=${snapshot.counts.totalThreads}).`;
      return {
        __mcpResult: true,
        text: summary,
        structuredContent: snapshot,
      };
    }
    case "codex_ui_snapshot": {
      const snapshot = await service.getMonitorSnapshot(args);
      return {
        __mcpResult: true,
        text: "ok",
        structuredContent: snapshot,
      };
    }
    case "codex_ui_action": {
      const actionResult = await service.executeUiAction(args);
      const snapshot = await service.getMonitorSnapshot({
        threadId: actionResult?.threadId || args?.threadId || null,
      });
      return {
        __mcpResult: true,
        text: JSON.stringify(actionResult),
        structuredContent: {
          actionResult,
          snapshot,
        },
      };
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

export function startMcpServer() {
  const service = new SupervisorService();
  const server = new McpStdioServer({
    serverInfo: {
      name: "codex-supervisor",
      version: "0.2.0",
    },
    tools: TOOL_DEFINITIONS,
    resources: RESOURCE_DEFINITIONS,
    onCallTool: (name, args) => dispatchToolCall(service, name, args),
    onReadResource: (uri) => readMonitorResource(uri),
  });

  const cleanup = () => {
    service.shutdown();
  };

  process.on("SIGINT", () => {
    cleanup();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(0);
  });
  process.stdin.on("end", () => {
    cleanup();
  });

  server.start();
  return { server, service };
}

// Run when invoked directly as CLI entry point (handles relative paths and symlinks)
function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    const entryReal = fs.realpathSync(path.resolve(process.argv[1]));
    const selfReal = fs.realpathSync(fileURLToPath(import.meta.url));
    return entryReal === selfReal;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  startMcpServer();
}
