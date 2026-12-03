# Codex Supervisor — Antigravity Plugin

An Antigravity plugin that turns your local OpenAI **Codex CLI** (`codex app-server`) into a real-time supervised execution agent directed by Antigravity — with **quiet non-intrusive monitoring** and a **self-learning failure harness** that teaches Codex from past mistakes.

Antigravity acts as the **Architect & Supervisor** (requirement breakdown, plan review, approval gating, mid-turn steering, hard interruption, final code review, and distilling recurring pitfalls), while Codex acts as the **Implementation Agent** (code generation, refactoring, running tests, and iterative debugging inside its own context window).

## Architecture

```text
Antigravity (Architect & Supervisor)
   │  MCP stdio (12 control & harness tools)
   ▼
┌─────────────────────────────────────────────────────────────┐
│  codex-supervisor MCP Server (Zero-dependency Node.js ESM)  │
│  • Per-thread state machine & bounded event ring buffer     │
│  • Balanced-mode smart approval classifier (<1ms auto-pass  │
│    for safe in-scope edits/commands; gates risky actions)   │
│  • Zero-token watchdog: loops, scope drift, large diff,     │
│    120s stall detector, >=85% context window pressure       │
│  • Quiet 180s heartbeat ("do not disturb when healthy")     │
│  • Self-learning Failure Harness:                           │
│    - Auto-captures failure/intervention signals per session │
│    - Persists deduplicated project & global rules           │
│    - Auto-injects prompt guardrails + live runtime blockers │
└─────────────────────────────────────────────────────────────┘
   │  RFC 6455 WebSocket over Unix Domain Socket (shared daemon)
   │  (or stdio:// / ws:// fallback)
   ▼
codex app-server daemon (JSON-RPC 2.0)
   • Native turn/steer (mid-turn course correction)
   • Native turn/interrupt (hard stop preserving history)
   • Native thread/revert & thread/fork
   • Native ServerRequests (command/file approval, user input)
   • Native dynamicTools (`ask_supervisor` proactive escalation)
```

Because the plugin connects to your **shared local `codex app-server` daemon** by default, every supervised thread is also visible live in **Codex Desktop** and `codex agents` — you can watch or step in anytime.

## Supervision Modes

| Mode | Plan Review | Normal File Edits / Safe Cmds | Dangerous / Out-of-Scope / Harness-Blocked | Anomaly & Stall Watchdog | Quiet Heartbeat |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **`balanced` (default)** | Wake (`plan_ready`) | Auto-approve (<1ms) | Pause & Gate (`approval_required`) | Enabled (120s stall) | 180s (silent when healthy) |
| **`strict`** | Wake (`plan_ready`) | Pause & Gate | Pause & Gate | Enabled (120s stall) | 180s |
| **`autonomous`** | Silent | Auto-approve | Pause & Gate (high-risk / harness) | Enabled (120s stall) | 180s |

## Self-Learning Failure Harness

Every time Codex hits a loop, violates scope, gets an approval declined, or needs steering/interruption:
1. **Auto-Capture**: Watchdog records structured `failureSignals` automatically throughout the session and attaches `learningSummary` on turn completion.
2. **Distill & Deduplicate (`codex_harness_manage(action: "candidates")` → `codex_harness_record`)**: Antigravity distills reusable root causes into crisp rules stored in:
   - **Project harness**: `<repo>/.codex-supervisor/harness.json` (git-shareable with your team)
   - **Global harness**: `~/.gemini/antigravity/plugin_data/codex-supervisor/harness.json`
   Similar rules (English & Chinese) automatically merge and increment `occurrences` rather than bloating the prompt.
3. **Dual Enforcement on Every Future Session (`useHarness: true` by default)**:
   - **Soft Harness (Prompt Injection)**: Top-ranked rules within a strict token/char budget are automatically injected into Codex's `developerInstructions`.
   - **Hard Harness (Runtime Watchdog Guard)**: Optional `guard: { blockCommandRegex, forbidPaths }` rules are compiled directly into Watchdog — physically intercepting Codex before it repeats a forbidden command or touches a forbidden path (and hot-applied to already running sessions!).

## MCP Tools (17 model tools + 2 app-only UI endpoints)

| Tool | Purpose |
| :--- | :--- |
| `codex_status` | Check `codex app-server` daemon connectivity, supervised sessions, defaults, and optionally daemon threads |
| `codex_session_start` | Create a new supervised thread (Harness 2.0 contextual routing, optional `worktree: true`, `requirePlanApproval: true` synchronous `submit_plan` Phase Gate, `verifyCommands` Completion Gate, `structuredDelivery: true`, `autoCompact`) or attach to an existing `threadId` |
| `codex_dispatch` | Send a task prompt with optional `images` (`localImage`), `mentions` (`mention`), `verifyCommands` (Completion Gate), `structuredDelivery: true` (built-in typed delivery schema) or custom `outputSchema`; automatically records a zero-intrusion pre-turn git snapshot |
| `codex_watch` | Wait quietly on a single `threadId` OR multiplex across multiple parallel `threadIds: [...]` via `Promise.race` |
| `codex_steer` | **Interrupt-first course correction** (default `strategy="interrupt"`): kills any running `exec`/turn immediately via `turn/interrupt` and dispatches your correction on the same thread (supports `images`/`mentions`); pass `strategy="queue"` to wait via native `turn/steer` |
| `codex_interrupt` | Hard interrupt (`turn/interrupt`), optionally dispatching a corrected `followUpPrompt` |
| `codex_respond` | Approve (`accept`/`acceptForSession`) or decline gated commands/file edits, approve/reject synchronous `submit_plan` blueprints, answer `ask_supervisor`, or answer `requestUserInput` |
| `codex_revert` | Roll back conversation history (`thread/revert`) with optional **atomic workspace rollback** (`restoreFiles: true` from pre-turn git snapshot), or fork a clean branch (`fork: true`) |
| `codex_handoff` | **Clean Dead-End Handoff**: atomically restore disk files to pre-attempt snapshot, close polluted thread, and launch a clean worker inheriting scope/worktree/gates with a terse 1-3 line pitfall guide |
| `codex_compact` | Compact high-context threads in place via native `thread/compact/start` and re-anchor active plan, `allowedPaths`, and Harness rules |
| `codex_review` | Launch an unbiased read-only blind reviewer (`structured` JSON `outputSchema` or native `review/start`) surfacing blocking bugs, missing edge cases, and scope violations |
| `codex_worktree` | Inspect branch `diff`, `merge` back to the main branch, or `remove` an isolated session worktree |
| `codex_inspect` | On-demand full diff, command logs, reasoning summaries, agent messages, events, or daemon thread history |
| `codex_session_close` | Detach supervision (optionally interrupting, archiving, or removing the worktree) |
| `codex_harness_record` | Persist a distilled failure lesson with optional executable guards (`blockCommandRegex`, `forbidPaths`, `forbidDiffRegex`) and live `thread/inject_items` injection |
| `codex_harness_manage` | Extract `candidates`, `list` rules with ROI blocked counts, `enable`/`disable`/`delete`/`promote`, or `sync_agents_md` into `<repo>/AGENTS.md` |
| `codex_open_monitor` | Open or focus the embedded **Codex Live** bidirectional cockpit panel (`aux_pane` or `global`) |

## Embedded Antigravity Panel ("Codex Live")

Built as a native Antigravity **MCP App** (`ui://codex-supervisor/monitor.html`) using `@modelcontextprotocol/ext-apps`:
- Open from the side pane **`+` menu → Codex Live**, from the **left sidebar → Codex Live**, or automatically when the agent calls `codex_open_monitor`.
- Click **`+ 新建会话`** in the top-left bar to launch a supervised Codex session on the shared daemon (with optional **🌿 Git Worktree isolation** and **🗜 Auto-Compact at ≥85%**).
- Automatically detects threads originated or writer-locked by **Codex Desktop** (`already has an active writer`) and offers 1-click **`⑂ Fork 接管` / `⑂ Fork 并发送`** via native `thread/fork`.
- **Bidirectional Antigravity Linkage**: attach diffs, command outputs, Watchdog alerts, or blind-review reports straight to your next chat message (`app.updateModelContext`), or hand off complex approvals/reviews to Antigravity in one click (`app.sendMessage`, automatically gated on `hostCapabilities`).
- **Incremental & Copy-Safe Rendering**: uses `lastDiffHash` diff deduplication, a 2s actively-invalidated daemon thread cache, and selection-aware DOM updates so you can smoothly copy live terminal logs without poll flicker.
- Includes one-click **`🔍 独立盲审`** (with structured findings & **`↩ 打回原线程修复`**), **`⏪ 回滚本轮`** (atomic code + conversation rollback), **`🗜 压缩`**, **`本会话放行` (`acceptForSession`)**, **`@文件 / 🖼 截图`** composer attachments, Worktree merge/cleanup controls, and a Harness 2.0 ROI bar with **`📄 同步到 AGENTS.md`**.
- Bundles a conversation-isolated Antigravity **Stop Hook** ([hooks.json](hooks.json) + [scripts/stop-hook.mjs](scripts/stop-hook.mjs)) that gently reminds the owning conversation if a supervised thread is still running, awaiting approval, or ready for lesson distillation — without nagging unrelated windows.

Rebuild the single-file UI bundle after editing `ui/src/*`:

```bash
npm run build:ui
```

## Installation

### Global symlink (recommended for local dev)
Links this Git repository directly into `~/.gemini/config/plugins/codex-supervisor`:

```bash
chmod +x ./scripts/install-global.sh
./scripts/install-global.sh
```

## Environment Variables (configured in `mcp_config.json`)

- `CODEX_SUPERVISOR_TRANSPORT`: `daemon` (default), `stdio`, or `ws`
- `CODEX_SUPERVISOR_MODE`: `balanced` (default), `strict`, or `autonomous`
- `CODEX_SUPERVISOR_HEARTBEAT_SEC`: default `180` (quiet 3-min heartbeat)
- `CODEX_SUPERVISOR_STALL_SEC`: default `120` (wake on 2-min zero-activity stall; `0` disables)
- `CODEX_SUPERVISOR_GLOBAL_HARNESS`: optional override path for global `harness.json`
- `CODEX_APP_SERVER_SOCK`: optional custom Unix socket path
- `CODEX_APP_SERVER_WS_URL`: remote WebSocket URL when `CODEX_SUPERVISOR_TRANSPORT=ws`
- `CODEX_BIN`: optional path to `codex` binary (default: `codex`)

## Testing

```bash
# Unit & integration tests (WebSocket framing, watchdog, learning harness, MCP protocol)
npm test

# Live end-to-end test against your local codex app-server daemon
npm run test:live
```
