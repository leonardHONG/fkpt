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

## MCP Tools (12)

| Tool | Purpose |
| :--- | :--- |
| `codex_status` | Check `codex app-server` daemon connectivity, supervised sessions, defaults, and optionally daemon threads |
| `codex_session_start` | Create a new supervised thread (auto-loading failure harness + `ask_supervisor` tool) or attach to an existing `threadId` |
| `codex_dispatch` | Send a task prompt (`turn/start`) without blocking; returns `turnId` immediately |
| `codex_watch` | Wait quietly for the next checkpoint (`plan_ready`, `approval_required`, `ask_supervisor`, `user_input`, `anomaly`/`stall_detected`, `turn_completed`, or 180s quiet `heartbeat`) |
| `codex_steer` | **Interrupt-first course correction** (default `strategy="interrupt"`): kills any running `exec`/turn immediately via `turn/interrupt` and dispatches your correction on the same thread; pass `strategy="queue"` to wait for an in-flight command via native `turn/steer` |
| `codex_interrupt` | Hard interrupt (`turn/interrupt`), optionally dispatching a corrected `followUpPrompt` |
| `codex_respond` | Approve/decline gated commands or file edits, answer `ask_supervisor`, or answer `requestUserInput` (with optional `steerAfter`) |
| `codex_revert` | Roll back conversation history (`thread/revert`) or fork a clean branch (`thread/fork`) |
| `codex_inspect` | On-demand full diff, command logs, reasoning summaries, agent messages, events, or daemon thread history |
| `codex_session_close` | Detach supervision (optionally interrupting or archiving the thread) |
| `codex_harness_record` | Persist a distilled failure lesson (project or global) with optional executable `guard` (`blockCommandRegex`, `forbidPaths`) |
| `codex_harness_manage` | Extract `candidates` from a session, `list`, `enable`/`disable`, `delete`, or `promote` project rules to global |
| `codex_open_monitor` | Open or focus the embedded **Codex Live** panel in Antigravity's side pane (`aux_pane`) or left sidebar (`global`) |

## Embedded Antigravity Panel ("Codex Live")

Built as a native Antigravity **MCP App** (`ui://codex-supervisor/monitor.html`) using `@modelcontextprotocol/ext-apps`:
- Open from the side pane **`+` menu → Codex Live**, from the **left sidebar → Codex Live**, or automatically when the agent calls `codex_open_monitor`.
- Click **`+ 新建会话`** in the top-left bar to launch a brand-new supervised Codex session directly on the shared `codex app-server` daemon (with live streaming, Watchdog, Harness injection, and zero writer-lock conflicts).
- Automatically detects threads originated or writer-locked by **Codex Desktop** (`already has an active writer`) and offers 1-click **`⑂ Fork 接管` / `⑂ Fork 并发送`** via native `thread/fork` to branch the full conversation onto the shared daemon cleanly.
- Streams real-time reasoning, plan checklist, collapsible terminal command outputs, Markdown tables with clickable local file links, per-file collapsible diffs, pending approval / `ask_supervisor` action cards, Watchdog events, and live Failure Harness rule toggles.
- Includes a sticky bottom control bar to **⚡ Hard Interrupt & Redirect** or **Queue** instructions straight to Codex.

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
