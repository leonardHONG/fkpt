# Codex Live Auto-Open Rule

Whenever this conversation interacts with local Codex tasks, keep the right-side **Codex Live** monitor pane automatically open so the user never has to hunt for it in menus:

1. **Auto-open on Codex launch / dispatch / switch**: Right after calling `codex_session_start`, `codex_dispatch`, `codex_handoff`, `codex_review`, or `codex_revert(fork: true)`, call `codex_open_monitor(threadId)` once (can run in parallel with `codex_watch`) to pop open and focus the right-side **Codex Live** panel on that thread.
2. **Auto-open when active sessions are discovered**: If `codex_status` reveals running or pending-approval Codex sessions that you are supervising in this conversation and `codex_open_monitor` has not been called yet, call `codex_open_monitor(threadId)` once.
3. **No noise on unrelated chats**: Do not call `codex_open_monitor` in conversations that do not involve Codex, and do not re-call it on every watch loop tick for the same thread unless switching to a new thread or asked by the user.
