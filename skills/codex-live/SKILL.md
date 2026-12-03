---
name: codex-live
description: Open or toggle the Codex Live real-time monitor side pane for watching and controlling local OpenAI Codex sessions.
---

# Open Codex Live Monitor

When the user invokes `/codex-live` or asks to open the Codex Live sidebar:

1. Call the MCP tool `codex_open_monitor` (pass `threadId` if the user specified one).
2. In your brief reply, include the clickable side-pane pill on its own line so the user can toggle the panel anytime:

[Codex Live](sidecar://codex-supervisor/live/)
