# Codex Supervisor 0.4.0 · Antigravity 插件

在 Antigravity 中给本机 Codex 下发任务、审阅计划、批准或拒绝操作、查看实时进度，也可以中断任务并改派。Windows 11 默认使用独立的 `stdio` 进程，macOS 和 Linux 优先连接共享守护进程。

## macOS 安装与升级

在仓库目录运行 `./scripts/install-global.sh`，然后重启 Antigravity。从旧版升级时也请运行一次。安装器会在 `.macos-plugin/` 生成启动配置，让从 Dock 打开的 Antigravity 也能找到本地和 Homebrew 安装的 Node。修改仓库根目录的 `mcp_config.json` 后请重新运行安装器。

**从旧版迁移（所有平台）**　插件名和工具短名不变。为符合 Antigravity 的工具全名长度限制，MCP 服务键从 `codex-supervisor` 缩短为 `cli`。自定义启动参数和环境变量请迁移到 `mcpServers.cli`。如果脚本或权限规则引用了完整工具名，请将前缀 `mcp_codex-supervisor_codex-supervisor_` 更新为 `mcp_codex-supervisor_cli_`。

## Windows 11 快速安装

请使用 Windows 原生的 **Node.js 20 或更高版本**（推荐 24 LTS）、**Git for Windows** 和 **Codex CLI**。确保 Antigravity 能从 PATH 找到 `node` 和 `git`。无需 WSL、Git Bash 或管理员权限来创建插件目录联接。已提交构建好的 Codex Live，使用插件无需安装前端依赖。

在 PowerShell 中执行以下命令。缺少 Codex CLI 时先运行 `npm.cmd install -g @openai/codex` 和 `codex.cmd login`。已通过其他方式安装 `codex.exe` 的用户可以直接使用现有 CLI。

```powershell
node --version
git --version
where.exe codex
git clone https://github.com/leonardHONG/fkpt.git
Set-Location .\fkpt
node .\scripts\smoke-test.mjs
node .\scripts\install-global.mjs
```

自检会通过 MCP 创建并关闭一个临时只读会话，看到 `PASS` 表示与本机 Codex 通信正常。它不会向模型发送任务，也不验证账号额度。安装脚本把 `%USERPROFILE%\.gemini\config\plugins\codex-supervisor` 联接到当前仓库。请保留仓库目录，重复安装不会覆盖其他版本。

1. 完全退出并重新打开 Antigravity，确认 **Codex Supervisor** 已启用。
2. 在项目中发送“调用 `codex_status` 检查连接”，检查 `connection.connected` 为 `true`，Windows 默认 `activeTransport` 为 `stdio`。
3. 输入 `/codex-live` 打开实时侧栏。新建会话时请核对工作目录，例如 `D:\项目\示例工程`。可按 `Ctrl+Enter` 提交。首次使用建议选择 `read-only`，让 Codex 先查看项目并汇报。

**连接方式**　Windows 默认由插件启动独立的 `codex app-server --listen stdio://`。实时控制请使用 Antigravity 的 Codex Live。历史会话可能来自同一个 Codex 数据目录，但无法保证与 Codex Desktop 或 `codex agents` 共享实时状态。请等正在执行的任务结束后再重启插件。

**更新与卸载**　在原仓库目录运行 `git pull --ff-only` 后重启 Antigravity 即可更新。卸载请运行 `node .\scripts\install-global.mjs --uninstall`，它只解除指向当前仓库的联接，保留源码和用户数据。也可直接把含 `plugin.json` 的完整文件夹放入 [Antigravity 插件目录](https://antigravity.google/docs/customization-discovery/)，这种方式无需再运行安装脚本。

### 常见问题

| 现象 | 处理方法 |
| --- | --- |
| Antigravity 找不到 `node` | 在新开的 PowerShell 运行 `where.exe node`，确认 Node 已加入用户 PATH，重启 Antigravity。 |
| 终端有 Codex，插件却找不到 | 用 `where.exe codex` 确认实际位置。可把用户环境变量 `CODEX_BIN` 设为 `codex.exe` 或 `codex.cmd` 的完整路径，重启后再自检。路径中的空格无需额外包裹引号。 |
| PowerShell 禁止执行 `npm.ps1` 或 `codex.ps1` | 使用 `npm.cmd`、`codex.cmd` 和上面的 `node` 命令，无需修改执行策略。 |
| 安装提示目标目录已存在 | 先确认旧插件来源并手动备份，避免同时启用两个同名插件。 |
| Git 回滚提示冲突 | 检查是否有其他窗口更改了同一文件。保护机制会阻止覆盖其他编辑。恢复时遵循仓库的 Git 换行规则。 |

## Overview

An Antigravity plugin that turns your local OpenAI **Codex CLI** (`codex app-server`) into a real-time supervised execution agent directed by Antigravity — with **quiet non-intrusive monitoring** and a **self-learning failure harness** that teaches Codex from past mistakes.

Antigravity acts as the **Architect & Supervisor** (requirement breakdown, plan review, approval gating, mid-turn steering, hard interruption, final code review, and distilling recurring pitfalls), while Codex acts as the **Implementation Agent** (code generation, refactoring, running tests, and iterative debugging inside its own context window).

## Architecture

```text
Antigravity (Architect & Supervisor)
   │  MCP stdio (17 model tools + 2 UI endpoints)
   ▼
┌─────────────────────────────────────────────────────────────┐
│  codex-supervisor MCP Server (Zero-dependency Node.js ESM)  │
│  • Per-thread state machine & bounded event ring buffer     │
│  • Balanced-mode smart approval classifier (<1ms auto-pass  │
│    for safe in-scope edits/commands; gates risky actions)   │
│  • Zero-token watchdog: loops, scope drift, large diff,     │
│    120s stall detector, >=85% context window pressure       │
│  • Quiet 120s heartbeat ("do not disturb when healthy")     │
│  • Self-learning Failure Harness:                           │
│    - Auto-captures failure/intervention signals per session │
│    - Persists deduplicated project & global rules           │
│    - Auto-injects prompt guardrails + live runtime blockers │
└─────────────────────────────────────────────────────────────┘
   │  Windows 11 · stdio:// child process
   │  macOS/Linux · Unix socket with stdio fallback
   │  Optional · configured WebSocket endpoint
   ▼
codex app-server (JSON-RPC 2.0)
   • Native turn/steer (mid-turn course correction)
   • Native turn/interrupt (hard stop preserving history)
   • Native thread/revert & thread/fork
   • Native ServerRequests (command/file approval, user input)
   • Native dynamicTools (`ask_supervisor` proactive escalation)
```

Windows starts its own [Codex app-server](https://developers.openai.com/codex/app-server/) over stdio. Use Codex Live for real-time control. Desktop visibility depends on sharing a compatible daemon. On macOS and Linux the plugin tries the shared daemon first.

## Supervision Modes

| Mode | Plan Review | Normal File Edits / Safe Cmds | Dangerous / Out-of-Scope / Harness-Blocked | Anomaly & Stall Watchdog | Quiet Heartbeat |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **`balanced` (default)** | Wake (`plan_ready`) | Auto-approve (<1ms) | Pause & Gate (`approval_required`) | Enabled (120s stall) | 120s (silent when healthy) |
| **`strict`** | Wake (`plan_ready`) | Pause & Gate | Pause & Gate | Enabled (120s stall) | 120s |
| **`autonomous`** | Silent | Auto-approve | Pause & Gate (high-risk / harness) | Enabled (120s stall) | 120s |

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

Runs from a single bundled zero-emoji UI (`ui/dist/monitor.html`, monochrome stroke SVG icons, Linear/Raycast-inspired visual hierarchy) in **both** Antigravity host modes:
- **Zero-Token One-Click Conversation Pill (SessionStart Hook)**: [hooks.json](hooks.json) + [scripts/session-start-hook.mjs](scripts/session-start-hook.mjs) injects a high-contrast callout card with `[打开 Codex Live 实时监控侧边栏 →](sidecar://codex-supervisor/live/)` via `metadata.user_markdown` (`systemMessage: ""`, 0 model tokens) at the top of every new Antigravity conversation (auto-elevating to `IMPORTANT` with live running/pending counts when tasks are active).
- **Native Auxiliary Sidecar** ([sidecars/live/sidecar.json](sidecars/live/sidecar.json) + [sidecars/live/main.mjs](sidecars/live/main.mjs)) opens in Antigravity's right pane and shares supervisor state with the running MCP server over an authenticated [loopback bridge](server/ui-bridge.mjs). It uses the platform's Codex connection when the MCP server hasn't started yet.
- **MCP App** (`ui://codex-supervisor/monitor.html`): also opens via `/codex-live`, side pane **`+` → Codex Live**, or `codex_open_monitor`.
- **Project-Based Session Clustering**: collapsible project folders (wide sidebar) and `<optgroup>` project clusters (narrow side pane) with instant search, 4-way status filter (`全部` / `运行` / `监工` / `Desktop`), automatic `.codex-supervisor/worktrees/*` parent-repo rollup, and indented fork child hierarchy.
- **Decluttered Action Bar**: shows 1–2 primary actions in the header (`硬打断`, `Fork 接管`, `接管实时流`) plus a sleek `···` popover menu housing secondary actions (`独立盲审`, `原子回滚本轮`, `干净换人接力`, `原地压缩上下文`, `交由架构师接管`, `解除监工`).
- **Full v0.3 Execution Controls**: `+ 新建会话` drawer (Git Worktree isolation, synchronous `submit_plan` Phase Gate, `verifyCommands` Completion Gate, Typed Delivery Contract, Auto-Compact at ≥85%), Desktop writer-lock detection + 1-click Fork, `@文件 / 截图` composer attachments, incremental `lastDiffHash` + copy-safe DOM updates, and conversation-isolated **Stop Hook** ([scripts/stop-hook.mjs](scripts/stop-hook.mjs)).

Rebuild the single-file UI bundle after editing `ui/src/*`:

```bash
npm run build:ui
```

## Installation

Install Node.js 20+, Git and a signed-in Codex CLI on the host PATH. The prebuilt UI is included. Run these commands from the checkout, then restart Antigravity and enable Codex Supervisor. The installer creates a Windows directory junction or a Unix symlink at `~/.gemini/config/plugins/codex-supervisor`. Keep the checkout in place.

```bash
node scripts/smoke-test.mjs
node scripts/install-global.mjs
```

On macOS, rerun the installer when upgrading from 0.3 or changing `mcp_config.json`. It links the live sources into `.macos-plugin/` and generates a local MCP launcher that searches the Homebrew and user bin directories. Windows keeps the native Node launcher and directory junction.

To remove only this checkout's link, run `node scripts/install-global.mjs --uninstall`.

## Environment Variables (configured in `mcp_config.json`)

- `CODEX_SUPERVISOR_TRANSPORT`: `stdio` (Windows default), `daemon` (macOS/Linux default), or `ws` (requires a Node runtime with global WebSocket, e.g. Node 24). A legacy Windows `daemon` setting falls back to stdio.
- `CODEX_SUPERVISOR_MODE`: `balanced` (default), `strict`, or `autonomous`
- `CODEX_SUPERVISOR_HEARTBEAT_SEC`: default `120` (quiet 2-min heartbeat, safely under Antigravity's 180s MCP timeout)
- `CODEX_SUPERVISOR_STALL_SEC`: default `120` (wake on 2-min zero-activity stall; `0` disables)
- `CODEX_SUPERVISOR_GLOBAL_HARNESS`: optional override path for global `harness.json`
- `CODEX_APP_SERVER_SOCK`: optional custom Unix socket path
- `CODEX_APP_SERVER_WS_URL`: remote WebSocket URL when `CODEX_SUPERVISOR_TRANSPORT=ws`
- `CODEX_BIN`: path to the CLI executable or npm shim, e.g. `C:\Tools\codex.exe`. Set it in the host environment for both the MCP server and sidecar.

## Testing

```bash
# Unit & integration tests (WebSocket framing, watchdog, learning harness, MCP protocol)
npm test

# Exercise MCP and a local Codex CLI over stdio without sending a model turn
npm run test:smoke

# Optional live tests send real prompts and consume model quota
npm run test:live
```
