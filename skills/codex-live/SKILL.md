---
name: codex-live
description: Open or toggle the Codex Live real-time monitor side pane for watching and controlling local OpenAI Codex sessions.
---

# Open Codex Live Monitor

When the user invokes `/codex-live` or asks to open the Codex Live sidebar:

1. Call the MCP tool `codex_open_monitor` (pass `threadId` if the user specified one).
2. In your brief reply, render a prominent callout card with the clickable side-pane toggle pill:

> [!TIP]
> **Codex Live 控制台** · 按项目聚类查看本机 Codex 实时思考流、代码 Diff 与审批拦截
>
> [打开 Codex Live 实时监控侧边栏 →](sidecar://codex-supervisor/live/)
