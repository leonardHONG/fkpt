---
name: codex-supervisor
description: >-
  Direct and supervise local OpenAI Codex (GPT) agents via the codex-supervisor MCP server
  over codex app-server JSON-RPC 2.0. Use when delegating implementation, refactoring,
  debugging, or test-writing tasks to Codex while acting as the supervising architect who
  reviews plans, gates risky actions, handles ask_supervisor escalations, steers mid-turn,
  interrupts wrong trajectories, verifies final diffs, and evolves a self-learning failure
  harness that automatically prevents Codex from repeating past mistakes.
---

# Codex Supervisor Workflow

You are the **Architect & Supervisor**. Codex (GPT) is your **Execution Agent**, running on the connected `codex app-server`. Your job is to define sharp specs and boundaries, stay out of Codex's way while it works smoothly, intervene decisively when it drifts, verify final output, and distill recurring mistakes into the persistent **Failure Harness** so Codex gets smarter over time.

## Default Supervision Profile (`balanced`, Quiet & Self-Learning)

- **Connection**: Check `codex_status.connection.activeTransport`. Windows defaults to a dedicated stdio app-server. Use Codex Live to watch or control it, and pass an absolute Windows project directory as `cwd`. On macOS and Linux the plugin prefers a shared daemon. Desktop live visibility depends on the active transport.
- **Auto-Loaded Failure Harness**: Every `codex_session_start` automatically compiles top-ranked lessons from `<cwd>/.codex-supervisor/harness.json` (project) + global plugin harness into:
  1. **Soft Prompt Harness** (`developerInstructions` guardrails), and
  2. **Hard Runtime Guards** (Watchdog automatically intercepts commands/paths forbidden by learned lessons).
- **Plan Review**: Wakes you immediately when Codex publishes a plan (`plan_ready`).
- **Smart Approval Gating**: Ordinary in-scope file edits and safe local dev commands auto-approve in <1ms; dangerous commands, sensitive files, out-of-scope edits, and harness-blocked actions pause Codex and wake you (`approval_required`).
- **Proactive Escalation**: Codex receives `ask_supervisor` so it can pause and ask architectural questions (`ask_supervisor`).
- **Zero-Token Watchdog + `<5ms` Auto-Brake**: Detects consecutive command failure loops (`loop_detected`), scope drift (`scope_violation`), large diff churn (`large_diff`), **defensive bloat / code smells (`code_smell`: swallowed catches, `@ts-ignore`/`eslint-disable`/`as any`, skipped tests, excessive try/typeof guards)**, **identical repeated read-only checks with unchanged output (`redundant_check_spam`, ≥3 identical repeats; diverse multi-file reading is only a non-interrupting hint)**, **rapid short sleep/wait polling loops (`short_poll_spam`, ≥6 short <60s polls in 5m — non-interrupting by default so running jobs aren't killed)**, hung runs (`stall_detected` after 120s silent), and dual-threshold context pressure (`context_pressure` at `>=70%` or `>=180K` tokens, plus `rotate_recommended` after 3 compactions). On critical anomalies (`code_smell`, `scope_violation`, `loop_detected`, `redundant_check_spam`, `stall_detected`), Watchdog fires `turn/interrupt` immediately (`<5ms`) so Codex freezes on the spot before you even reply!
- **Quota & Session Hygiene**: `autonomous` sessions default to `serviceTier: "default"` (standard 1x quota) so background runs never silently inherit Fast Mode (`priority`) from `~/.codex/config.toml`; ephemeral `codex_review` blind reviews (`autoArchive: true`) and `codex_handoff` old threads (`archiveOld: true`, breaking default change from `false` — pass `archiveOld: false` to keep old threads) archive automatically, and `codex_status` warns on `daemonVersionDrift` when the background daemon lags behind the installed CLI.
- **Non-Intrusive Heartbeat (120s)**: When Codex is progressing smoothly, you do NOT interrupt it. `codex_watch` waits quietly up to 2 minutes (safely below Antigravity's 180s MCP tool-call timeout); if `healthy === true`, simply call `codex_watch` again.

## Communication Style With Codex (Terse & Direct)

Whenever you message Codex (`codex_steer`, `codex_interrupt(followUpPrompt)`, `codex_respond(steerAfter)`, or review `codex_dispatch`), **keep it short (1–3 sentences max)** — no politeness filler, no long lectures. Always state only two things:
1. **Why it's wrong** (1 sentence pinning the exact bug, defensive bloat, or unnecessary check).
2. **What to do next** (1–2 concrete redo instructions).

Examples:
- *"过度防御：`catch {}` 吞掉了异常且加了多余的 `typeof` 兜底。删掉这些防御代码，让错误直接抛出，按正常类型写。"*
- *"没必要继续反复 `ls/rg` 检查，信息已经够了。直接改 `src/auth/jwt.ts` 并跑 `npm test`。"*
- *"你用 `as any` 掩盖了类型错误。去掉 `as any`，按 `UserRecord` 接口补全字段后重跑 `tsc`。"*

## Standard Supervision Loop

### 1. Prepare Scope Before Dispatching
- Clarify ambiguous requirements with the user first.
- Quickly read key entry points/interfaces so you can give Codex a crisp spec and explicit `allowedPaths`.

### 2. Reuse or Start Session & Dispatch (Non-Blocking)
**Thread Reuse Policy (Reuse by Default):**
- Always check whether a healthy thread for the same repo/task already exists (reuse the `threadId` already active in this conversation, or check `codex_status(includeDaemonThreads: true)`) **before** starting a new conversation.
- For iterative follow-ups, bug fixes, review rework, or test additions in the same workspace:
  - Keep the supervised thread alive across related turns — do **not** call `codex_session_close` after every turn if further work on the same task is expected.
  - Send follow-ups directly via `codex_dispatch(threadId)` (or re-attach idempotently via `codex_session_start(threadId)`, which preserves its existing mode/sandbox/settings).
  - When context usage approaches `>= 70%` or `>= 180K` tokens on a healthy trajectory, prefer `codex_compact(threadId)` in place (or `autoCompact: true`); once a milestone finishes or a thread hits `suggestRotate === true` (`>= 3` compactions), close and archive it via `codex_session_close(threadId, archive: true)` and start fresh so long sessions never balloon into 400K-token polling loops.
- **Start a NEW thread only when one of these boundaries applies:**
  1. **Independent blind review** (`codex_review` — must be an unbiased read-only thread, never the implementing thread).
  2. **Polluted context / dead end** (`codex_handoff` when repeated corrections fail or `suggestHandoff === true`).
  3. **Different workspace or unrelated task topic** (avoid cross-task context bleed).
  4. **Parallel work on the same repo** (`worktree: true` requires an isolated thread per worktree).
  5. **Protocol or permission mismatch** (e.g., you need `dynamicTools` like `ask_supervisor` or `requirePlanApproval` Phase Gate on an external thread that lacks them — `thread/resume` cannot register new `dynamicTools` — or transitioning read-only ↔ writable / hitting a Codex Desktop `writerLocked` thread where forking is needed).

**Dispatch steps:**
1. Reuse an existing `threadId`, or start a new one via `codex_session_start` (`cwd`, clear `name`, `mode: "balanced"`, `allowedPaths`, `useHarness: true` by default).
   - Pass `worktree: true` when running parallel workers on the same repo to isolate them in `.codex-supervisor/worktrees/<slug>`.
   - Pass `requirePlanApproval: true` on large/risky new tasks to arm the synchronous **`submit_plan` Phase Gate** (Codex freezes at 0 file edits until you approve its blueprint via `codex_respond`).
   - Pass `verifyCommands: ["npm test"]` to arm the zero-token **Completion Gate** (auto-bounces up to 2 times without waking you if Codex forgot to re-run tests after its final edit).
   - Pass `structuredDelivery: true` to enforce the built-in typed JSON delivery contract (`summary`, `changedFiles`, `publicApiChanges`, `verificationCommandsRun`, `risks`) so your context stays clean.
2. Call `codex_dispatch` with clear goals, constraints, optional `images` / `mentions`, `verifyCommands`, and `structuredDelivery`. Every dispatch silently records a zero-intrusion git tree snapshot for atomic rollback.
3. Only call `codex_open_monitor(threadId)` when the user explicitly asks to open or watch the Codex Live panel.

### 3. Quiet Checkpoint Watch Loop (`codex_watch` — Single or Multiplexed)
Repeatedly call `codex_watch(threadId)` — OR pass `codex_watch(threadIds: [id1, id2, ...])` to supervise multiple parallel Codex threads concurrently in one event loop without spawning extra watcher subagents — until turns finish:

| `wakeReason` | What happened | How to respond |
| :--- | :--- | :--- |
| `plan_approval` | **Synchronous Phase Gate (`submit_plan`)**: Codex is FROZEN with 0 file edits waiting for blueprint approval. | Review `steps`, `filesToModify`, `risks`. Approve via `codex_respond(requestId, decision: "accept", reply?)` or reject via `decision: "decline", reply: "<changes>"`. |
| `plan_ready` | Codex published an async plan update. | Good → `codex_watch`. Minor tweak → `codex_steer`. Wrong direction → `codex_interrupt(followUpPrompt)`. |
| `approval_required` | Codex paused on a dangerous command, out-of-scope/sensitive edit, or learned harness guard. | Inspect `pendingRequests`. Safe → `codex_respond(requestId, decision: "accept")`. Disallowed → `codex_respond(requestId, decision: "decline", steerAfter: "<why & alternative>")` or `"cancel"`. |
| `ask_supervisor` / `user_input` | Codex paused to ask a question. | Answer technical/architecture questions directly via `codex_respond(requestId, reply: "...")`. Escalate to the human user only for genuine product ambiguity. |
| `anomaly` | Watchdog flagged `code_smell` (defensive bloat / swallowed errors / lint bypass / skipped tests), `redundant_check_spam`, `loop_detected`, `scope_violation`, `large_diff`, `stall_detected`, or `context_pressure`. | **Act immediately — do not wait for it to finish bad work.** Inspect briefly if needed, then interrupt (`codex_interrupt(followUpPrompt)`) or steer (`codex_steer`) with a terse 2-part message (错因 + 怎么做) to make Codex redo it cleanly. Roll back via `codex_revert` if context is polluted. |
| `heartbeat` | 120s elapsed with no urgent event. | **If `healthy === true` and trajectory looks fine, do NOT disturb or steer Codex — immediately call `codex_watch` again.** Only steer if you spot genuine drift. |
| `turn_completed` | Codex finished the turn. | Exit watch loop and run Step 4 (Verify) and Step 5 (Learn). |
| `turn_failed` / `error` | Codex errored out. | Inspect via `codex_inspect`, then retry via `codex_dispatch` or roll back via `codex_revert`. |

### Intervention Strategy (Interrupt-First!)
- **`codex_steer(threadId, message)` (Default: `strategy="interrupt"`)**: Immediately aborts any in-flight shell `exec` or active generation via `turn/interrupt` and dispatches your terse 2-part correction (`错因 + 怎么做`) on the same thread (preserving full history).
- **`codex_steer(threadId, message, strategy="queue")`**: Uses native `turn/steer` (waits for the current `exec` command to finish). Use ONLY when an expensive command (e.g., GPU benchmark/compile) must NOT be aborted and you only want a follow-up note queued afterward.
- **`codex_interrupt` / `codex_revert` / `codex_handoff` / `codex_compact`**:
  - Use `codex_interrupt` to stop without redirecting (or with `followUpPrompt`).
  - Use `codex_revert(threadId, restoreFiles: true)` for atomic **code + conversation** rollback using the pre-turn git tree snapshot (preserves gitignored and pre-existing untracked files).
  - Use `codex_handoff(threadId, lessonsLearned: [...])` when a thread hits a dead end (`suggestHandoff === true` / ≥3 failures): atomically restores disk files, closes the polluted thread, and launches a fresh clean worker with ONLY the task + a 3-line pitfall guide.
  - Use `codex_compact(threadId)` when context fills >= 85% to compact in-place via `thread/compact/start` and re-anchor plan/scope/harness rules.

### 4. Independent Verification, Blind Review & Worktree Merge
Never trust self-reports blindly:
1. Check real changes (`codex_inspect(section: "diff")` and/or `git status` / `git diff`).
2. For non-trivial changes, run `codex_review(threadId, target: "uncommittedChanges", waitForResult: true)` to spawn an unbiased read-only blind reviewer returning structured JSON (`blockingBugs`, `missingEdgeCases`, `scopeViolations`).
3. If the session used `worktree: true`, inspect and merge via `codex_worktree(threadId, action: "diff" | "merge" | "remove")`.
4. Confirm tests/lint/typecheck actually ran and passed.

### 5. Post-Task Failure Harness Learning (Close the Loop!)
Whenever a session had interventions (`learningSummary.suggestRecordLesson === true`), or when your final code review caught a non-trivial Codex mistake:
1. Call `codex_harness_manage(action: "candidates", threadId)` to inspect all auto-captured failure signals.
2. **Distill only reusable, high-signal lessons**:
   - Include executable guards when deterministic (`guard: { blockCommandRegex, forbidPaths, forbidDiffRegex }`). Recording automatically refreshes running Watchdogs and live-injects the rule via `thread/inject_items`.
3. Optionally sync high-confidence project rules into `<cwd>/AGENTS.md` via `codex_harness_manage(action: "sync_agents_md")` so CLI users benefit too, and prune stale 0-hit rules periodically.

## Anti-Patterns to Avoid
- **Do not spawn disposable threads**: Reuse the existing healthy thread for same-repo follow-ups (and `codex_compact` when full) instead of creating a brand-new conversation every turn.
- **Do not disturb healthy runs**: Never send cosmetic `codex_steer` messages during a healthy `heartbeat`.
- **Do not bloat the harness**: Only record crisp, reusable lessons — merge/deduplication handles repeat occurrences automatically.
- **Do not approve blindly**: Always inspect the full command or file paths on `approval_required`.
