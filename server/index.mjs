#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpStdioServer } from "./mcp-protocol.mjs";
import { SupervisorService } from "./supervisor-service.mjs";
import { UiBridgeServer } from "./ui-bridge.mjs";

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
      "Start a new supervised Codex thread (or attach to an existing threadId on the shared daemon). Automatically loads learned failure-harness rules (both prompt guardrails and runtime watchdog blockers). Defaults to quiet balanced mode: plan review, dangerous/out-of-scope approval gating, anomaly & stall watchdog, ask_supervisor tool, and 120s quiet heartbeat.",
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
        effort: {
          type: "string",
          description: "Optional baseline reasoning effort for this session (e.g., low, medium, high, xhigh, max). Individual `codex_dispatch` turns can override effort temporarily and automatically revert to this baseline.",
        },
        serviceTier: {
          type: ["string", "null"],
          enum: ["default", "flex", "priority", null],
          description:
            "Optional Codex service tier override (`default` = standard 1x quota, `flex`, `priority` = Fast Mode, or `null` to opt out and inherit `~/.codex/config.toml`). Autonomous sessions default to `default` (standard 1x) unless explicitly overridden.",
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
            "Supervision mode. balanced (default): plan review + dangerous/out-of-scope approval gates + anomaly/stall watchdog + 120s quiet heartbeat, ordinary in-scope edits auto-approved. strict: gate all commands and file changes. autonomous: gate only critical risks and ask_supervisor.",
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
          description: "Quiet heartbeat interval in seconds for codex_watch (default: 120, safely under Antigravity's 180s MCP tool timeout).",
          default: 120,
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
              "short_poll_spam",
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
        worktree: {
          type: "boolean",
          description:
            "If true (new sessions only), create an isolated git worktree under `.codex-supervisor/worktrees/<slug>` on branch `codex/<slug>` so parallel Codex threads never collide.",
          default: false,
        },
        worktreeSlug: {
          type: "string",
          description: "Optional custom slug for the isolated git worktree branch.",
        },
        baseRef: {
          type: "string",
          description: "Base git ref for the worktree (default: HEAD).",
          default: "HEAD",
        },
        autoCompact: {
          type: "boolean",
          description:
            "If true, automatically run `thread/compact/start` at turn boundaries when context usage hits either `autoCompactPercent` (default 70%) or `autoCompactMaxTokens` (default 180000).",
          default: false,
        },
        autoCompactPercent: {
          type: "integer",
          description:
            "Context window fill percentage threshold (10-95, default: 70; set 0 to disable percentage trigger) for context_pressure alerts and autoCompact.",
          default: 70,
        },
        autoCompactMaxTokens: {
          type: "integer",
          description:
            "Absolute token cap (default: 180000; set 0 to disable) for context_pressure alerts and autoCompact, preventing 500K-window models from cruising at 350K-450K per call.",
          default: 180000,
        },
        rotateAfterCompactions: {
          type: "integer",
          description:
            "Emit a non-interrupting `rotate_recommended` advisory once a thread has compacted this many times (default: 3; set 0 to disable).",
          default: 3,
        },
        shortPollThresholdMs: {
          type: "integer",
          description:
            "Duration threshold in ms below which repeated sleep/wait polls trigger `short_poll_spam` anomaly (default: 60000; set 0 to disable).",
          default: 60000,
        },
        maxShortPollsInWindow: {
          type: "integer",
          description:
            "Number of short sleep/wait polls within the rolling 5-minute window before alerting `short_poll_spam` (default: 6).",
          default: 6,
        },
        requirePlanApproval: {
          type: "boolean",
          description:
            "Opt-in synchronous Phase Gate (new sessions only, default: false): registers the `submit_plan` dynamic tool so Codex freezes at 0 file edits until you approve its blueprint via `codex_respond`.",
          default: false,
        },
        verifyCommands: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional Completion Gate verification commands (e.g. ['npm test']). If Codex finishes without passing all commands AFTER its final file edit, the server silently bounces it back (up to maxVerifyRetries=2) without waking you.",
        },
        maxVerifyRetries: {
          type: "integer",
          description: "Max silent Completion Gate auto-bounces before waking supervisor (0-3, default: 2).",
          default: 2,
        },
        structuredDelivery: {
          type: "boolean",
          description:
            "If true, automatically enforces the built-in typed delivery JSON outputSchema ({ summary, changedFiles, publicApiChanges, verificationCommandsRun, risks }) on dispatches.",
          default: false,
        },
        initialPrompt: {
          type: "string",
          description:
            "Optional preview of the upcoming task used for contextual Harness rule routing.",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Optional domain tags to boost relevant Harness rules during compilation.",
        },
      },
    },
  },
  {
    name: "codex_dispatch",
    description:
      "Send a task prompt (optionally with local screenshots via `images` and explicit file references via `mentions`, plus optional JSON `outputSchema`) to a supervised Codex thread. Automatically takes a zero-intrusion pre-turn git tree snapshot for atomic rollback.",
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
        images: {
          type: "array",
          items: { type: "string" },
          description: "Optional local image paths attached as native `localImage` inputs (e.g., UI bug screenshots).",
        },
        mentions: {
          type: "array",
          items: {
            oneOf: [
              { type: "string" },
              {
                type: "object",
                required: ["path"],
                properties: {
                  name: { type: "string" },
                  path: { type: "string" },
                },
              },
            ],
          },
          description: "Optional key files attached as native `mention` inputs to save Codex search turns.",
        },
        outputSchema: {
          type: "object",
          description: "Optional custom JSON Schema enforced on Codex's final response for this turn.",
        },
        structuredDelivery: {
          type: "boolean",
          description:
            "If true (and no custom outputSchema is passed), enforces the built-in typed delivery schema ({ summary, changedFiles, publicApiChanges, verificationCommandsRun, risks }).",
          default: false,
        },
        verifyCommands: {
          type: "array",
          items: { type: "string" },
          description:
            "Completion Gate commands (e.g. ['npm test']) that MUST exit 0 AFTER the final file edit before turn_completed wakes you (auto-bounces up to maxVerifyRetries=2 silently).",
        },
        maxVerifyRetries: {
          type: "integer",
          description: "Max silent Completion Gate auto-bounces (0-3, default: 2).",
          default: 2,
        },
        snapshot: {
          type: "boolean",
          description: "Capture a zero-intrusion pre-turn git tree snapshot for atomic rollback (default: true).",
          default: true,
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
        serviceTier: {
          type: ["string", "null"],
          enum: ["default", "flex", "priority", null],
          description:
            "Optional single-turn service tier override sent via `serviceTierForTurn` (`default` = standard 1x speed, `flex`, or `priority`). Pass `null` to omit per-turn overrides (inherits the thread's tier; to temporarily use Fast Mode on a `default` thread, pass `priority` explicitly).",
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
      "Wait quietly for the next supervision checkpoint on one thread (`threadId`) OR multiplex across multiple parallel threads (`threadIds: [...]` via Promise.race, returning immediately when ANY thread wakes). Does NOT disturb Codex when healthy.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: {
          type: "string",
          description: "Single supervised Codex thread ID to watch.",
        },
        threadIds: {
          type: "array",
          items: { type: "string" },
          description:
            "Multiple supervised Codex thread IDs to multiplex-watch concurrently; returns the first woken thread's digest plus brief status of all sibling threads.",
        },
        waitSeconds: {
          type: "integer",
          description: "Max seconds to wait before returning a quiet heartbeat digest (1-600, default: session heartbeatSec = 120).",
        },
        wakeOn: {
          type: "array",
          items: {
            type: "string",
            enum: [
              "plan_approval",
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
      "Immediate interrupt-and-redirect course correction (default strategy='interrupt'): immediately kills any in-flight shell command/turn via turn/interrupt and dispatches your terse correction as the next turn on the same thread (preserving history). Supports optional `images` and `mentions`. Pass strategy='queue' ONLY when you explicitly want an expensive in-flight command to finish first.",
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
        images: {
          type: "array",
          items: { type: "string" },
          description: "Optional local image paths attached to the steering message.",
        },
        mentions: {
          type: "array",
          items: { type: "string" },
          description: "Optional file paths attached as native mentions.",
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
      "Roll back Codex thread conversation history before a bad turn (`thread/revert`) — optionally restoring local workspace files atomically from the pre-turn zero-intrusion git tree snapshot (`restoreFiles: true`) — or fork a clean branch (`fork: true`).",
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
        restoreFiles: {
          type: "boolean",
          description:
            "If true, atomically restore local workspace files from the pre-turn git snapshot (removing newly created non-ignored files while preserving gitignored & pre-existing files).",
          default: false,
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
    name: "codex_handoff",
    description:
      "Clean dead-end handoff: atomically rolls back workspace files to the pre-attempt git snapshot (`restoreFiles: true`), closes the polluted Codex thread, spins up a fresh clean thread inheriting scope/worktree/verifyCommands/structuredDelivery, and feeds it ONLY the task prompt plus a terse 1-3 line pitfall guide.",
    inputSchema: {
      type: "object",
      required: ["threadId"],
      properties: {
        threadId: {
          type: "string",
          description: "Stuck/polluted supervised Codex thread ID to hand off from.",
        },
        prompt: {
          type: "string",
          description: "Optional refined task prompt for the fresh worker (defaults to the original prompt).",
        },
        lessonsLearned: {
          oneOf: [
            { type: "string" },
            { type: "array", items: { type: "string" } },
          ],
          description:
            "1-3 concise pitfall bullet points to avoid on the clean retry (auto-distilled from failureSignals if omitted).",
        },
        restoreFiles: {
          type: "boolean",
          description: "Atomically restore workspace files to the pre-attempt git snapshot before starting the clean worker (default: true).",
          default: true,
        },
        recordToHarness: {
          type: "boolean",
          description: "Also save `lessonsLearned` into the project Failure Harness (default: false).",
          default: false,
        },
        archiveOld: {
          type: "boolean",
          description: "Archive the polluted thread on the daemon after closing (default: true).",
          default: true,
        },
        serviceTier: {
          type: ["string", "null"],
          enum: ["default", "flex", "priority", null],
          description:
            "Optional service tier override for the replacement clean thread (defaults to inheriting the previous thread's tier).",
        },
        requirePlanApproval: { type: "boolean" },
        verifyCommands: { type: "array", items: { type: "string" } },
        structuredDelivery: { type: "boolean" },
        name: { type: "string" },
      },
    },
  },
  {
    name: "codex_compact",
    description:
      "Compact a high-context Codex thread in place via native `thread/compact/start`, optionally re-anchoring active plan, allowedPaths, and top Harness guardrails.",
    inputSchema: {
      type: "object",
      required: ["threadId"],
      properties: {
        threadId: {
          type: "string",
          description: "Target Codex thread ID to compact.",
        },
        reanchor: {
          type: "boolean",
          description: "Re-inject active plan, allowedPaths, and top Harness rules after compaction (default: true).",
          default: true,
        },
      },
    },
  },
  {
    name: "codex_review",
    description:
      "Run an independent, unbiased blind code review in a fresh read-only Codex thread using structured JSON `outputSchema` (default: blockingBugs, missingEdgeCases, scopeViolations) or native `review/start`.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: {
          type: "string",
          description: "Optional implementation threadId to link findings to (also infers cwd and allowedPaths).",
        },
        cwd: {
          type: "string",
          description: "Workspace directory to review (inferred from threadId if omitted).",
        },
        target: {
          type: "string",
          enum: ["uncommittedChanges", "baseBranch", "commit", "custom"],
          default: "uncommittedChanges",
        },
        baseBranch: {
          type: "string",
          description: "Base branch name when target='baseBranch' (default: main).",
        },
        commitSha: {
          type: "string",
          description: "Commit SHA when target='commit'.",
        },
        customInstructions: {
          type: "string",
          description: "Extra review focus or full instructions when target='custom'.",
        },
        engine: {
          type: "string",
          enum: ["structured", "native_review"],
          description: "'structured' (default): enforces JSON outputSchema. 'native_review': calls native `review/start`.",
          default: "structured",
        },
        waitForResult: {
          type: "boolean",
          description: "If true, wait for the blind review to finish and return the parsed JSON report immediately (default: false).",
          default: false,
        },
        waitSeconds: {
          type: "integer",
          default: 120,
        },
        model: {
          type: "string",
          description: "Optional model override for the blind reviewer thread.",
        },
        serviceTier: {
          type: ["string", "null"],
          enum: ["default", "flex", "priority", null],
          description: "Optional service tier override for the blind reviewer (`default` = standard 1x by default, or `null` to inherit daemon default).",
        },
        autoArchive: {
          type: "boolean",
          description:
            "Automatically detach and archive the ephemeral blind-review thread once its report is captured/attached to the source thread (default: true).",
          default: true,
        },
      },
    },
  },
  {
    name: "codex_worktree",
    description:
      "Inspect branch diff, merge back into the main repository, or remove an isolated git worktree created via `codex_session_start(worktree: true)`.",
    inputSchema: {
      type: "object",
      required: ["threadId", "action"],
      properties: {
        threadId: {
          type: "string",
          description: "Supervised threadId running inside an isolated worktree.",
        },
        action: {
          type: "string",
          enum: ["diff", "merge", "remove"],
          description: "'diff': inspect branch diff/status; 'merge': commit dirty changes (optional) and merge into main worktree; 'remove': remove worktree and branch.",
        },
        commitMessage: {
          type: "string",
        },
        autoCommitDirty: {
          type: "boolean",
          default: true,
        },
        cleanup: {
          type: "boolean",
          default: true,
        },
        force: {
          type: "boolean",
          default: false,
          description:
            "Force-discard uncommitted changes on remove and force-delete unmerged branch (-D). Defaults to false (safe removal).",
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
        removeWorktree: {
          type: "boolean",
          description: "If true and this thread owns an isolated worktree, remove the worktree and branch.",
          default: false,
        },
      },
    },
  },
  {
    name: "codex_harness_record",
    description:
      "Persist a distilled failure lesson into the self-learning Codex harness (project `.codex-supervisor/harness.json` or global store). Automatically deduplicates similar rules, increments occurrence counts, injects into future Codex developerInstructions, hot-enforces optional executable watchdog guards (`blockCommandRegex`, `forbidPaths`, `forbidDiffRegex`), and best-effort live-injects into matching running sessions via `thread/inject_items`.",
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
            forbidDiffRegex: {
              oneOf: [
                { type: "string" },
                { type: "array", items: { type: "string" } },
              ],
              description:
                "Regex pattern(s) matched against added lines in live diffs to trigger immediate <5ms Watchdog code_smell auto-brake.",
            },
          },
        },
        injectLive: {
          type: "boolean",
          description: "Attempt live injection into matching in-progress sessions via `thread/inject_items` (default: true).",
          default: true,
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Optional keyword tags used for contextual rule routing.",
        },
      },
    },
  },
  {
    name: "codex_harness_manage",
    description:
      "Inspect and manage the self-learning Codex failure harness: extract `candidates` from a session, `list` active rules with ROI blocked counts, `enable`/`disable`/`delete` stale rules, `promote` project rules to global, or `sync_agents_md` to export high-confidence rules into the repo's AGENTS.md managed block.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: [
            "list",
            "candidates",
            "delete",
            "enable",
            "disable",
            "promote",
            "sync_agents_md",
          ],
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
        minSeverity: {
          type: "string",
          enum: ["low", "medium", "high"],
          default: "medium",
        },
        minOccurrences: {
          type: "integer",
          default: 1,
        },
        includeGlobal: {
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
        lastDiffHash: {
          type: "string",
        },
        lastSeq: {
          type: "integer",
        },
        forceRefresh: {
          type: "boolean",
          default: false,
        },
        refreshMeta: {
          type: "boolean",
          default: false,
        },
      },
    },
  },
  {
    name: "codex_ui_action",
    title: "Codex Live UI Action",
    description:
      "App-only endpoint allowing the embedded Codex Live panel to create supervised/worktree sessions, fork desktop-locked threads, rollback code+history, compact context, launch blind reviews, merge/remove worktrees, interrupt, steer, attach, respond to approvals/ask_supervisor, or manage/sync harness rules.",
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
            "revert",
            "handoff",
            "compact",
            "review",
            "review_reject",
            "worktree_merge",
            "worktree_remove",
            "respond",
            "set_model_config",
            "refresh_quota",
            "harness_toggle",
            "harness_delete",
            "harness_sync_agents",
          ],
        },
        threadId: { type: "string" },
        turnId: { type: "string" },
        beforeTurnId: { type: "string" },
        restoreFiles: { type: "boolean" },
        requirePlanApproval: { type: "boolean" },
        verifyCommands: { type: "array", items: { type: "string" } },
        structuredDelivery: { type: "boolean" },
        lessonsLearned: { type: "string" },
        recordToHarness: { type: "boolean" },
        reanchor: { type: "boolean" },
        worktree: { type: "boolean" },
        worktreeSlug: { type: "string" },
        baseRef: { type: "string" },
        autoCompact: { type: "boolean" },
        cleanup: { type: "boolean" },
        name: { type: "string" },
        prompt: { type: "string" },
        message: { type: "string" },
        images: { type: "array", items: { type: "string" } },
        mentions: { type: "array", items: { type: "string" } },
        target: { type: "string" },
        baseBranch: { type: "string" },
        commitSha: { type: "string" },
        customInstructions: { type: "string" },
        engine: { type: "string" },
        includeGlobal: { type: "boolean" },
        strategy: { type: "string", enum: ["interrupt", "queue"] },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write", "danger-full-access"],
        },
        model: { type: "string" },
        effort: { type: "string" },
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
    case "codex_handoff":
      return service.handoffSession(args);
    case "codex_compact":
      return service.compactSession(args);
    case "codex_review":
      return service.reviewSession(args);
    case "codex_worktree":
      return service.manageWorktree(args);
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
        forceRefresh: true,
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
  const uiBridge =
    process.env.CODEX_SUPERVISOR_DISABLE_UI_BRIDGE === "1"
      ? null
      : new UiBridgeServer(service);

  const server = new McpStdioServer({
    serverInfo: {
      name: "codex-supervisor",
      version: "0.3.0",
    },
    tools: TOOL_DEFINITIONS,
    resources: RESOURCE_DEFINITIONS,
    onCallTool: (name, args) => dispatchToolCall(service, name, args),
    onReadResource: (uri) => readMonitorResource(uri),
  });

  if (uiBridge) {
    uiBridge.start().catch(() => {
      // Non-fatal: MCP stdio server continues working even if loopback port binding fails
    });
  }

  const cleanup = () => {
    uiBridge?.close().catch(() => {});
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
  return { server, service, uiBridge };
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
