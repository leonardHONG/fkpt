/**
 * Dual-host runtime bridge for Codex Live.
 * Transparently powers the EXACT same bundled UI inside:
 *   1. Antigravity MCP App iframe (`@modelcontextprotocol/ext-apps`)
 *   2. Antigravity Sidecar Aux Pane (`sidecar://codex-supervisor/live/` via `window.sidecar`)
 */
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";

const ToggleAuxPaneResponseSchema = z
  .object({ isError: z.boolean().optional() })
  .passthrough();

function boundedText(text, limit) {
  if (text.length > limit) throw new Error("内容超过 " + limit + " 字符限制");
  return text;
}

function checkSendResult(result) {
  if (result?.isError || result?.ok === false) throw new Error(result.content?.[0]?.text || "发送失败");
}

export function createHostBridge() {
  const isSidecar = Boolean(
    typeof window !== "undefined" &&
      (window.__CODEX_LIVE_SIDECAR__ || window.sidecar),
  );

  if (isSidecar) {
    const sidecarFetch = (url, opts) => {
      if (window.sidecar?.fetch) {
        return window.sidecar.fetch(url, opts);
      }
      return fetch(url, opts);
    };

    const getCaps = () => ({
      serverTools: true,
      message: Boolean(window.sidecar?.agent?.sendMessage),
      updateModelContext: false,
      openFile: Boolean(window.sidecar?.ui?.toggleAuxPane),
    });

    return {
      mode: "sidecar",
      setHandlers() {},
      async connect() {
        return { capabilities: getCaps() };
      },
      getHostCapabilities() {
        return getCaps();
      },
      async callTool(name, args = {}) {
        const endpoint =
          name === "codex_ui_snapshot" ? "/api/snapshot" : "/api/action";
        const res = await sidecarFetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(args || {}),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => `HTTP ${res.status}`);
          return {
            isError: true,
            content: [{ type: "text", text }],
          };
        }
        const data = await res.json();
        if (data?.isError) return data;
        return { structuredContent: data };
      },
      async openFile(filePath) {
        if (!filePath) return { ok: false };
        const uri = filePath.startsWith("file://")
          ? filePath
          : `file://${filePath.startsWith("/") ? "" : "/"}${filePath}`;
        if (window.sidecar?.ui?.toggleAuxPane) {
          await window.sidecar.ui.toggleAuxPane({ tabType: "fileView", uri });
          return { ok: true };
        }
        return { ok: false, unsupported: true };
      },
      async updateModelContext() {
        return { ok: false, unsupported: true };
      },
      async sendMessage(text) {
        if (window.sidecar?.agent?.sendMessage) {
          checkSendResult(await window.sidecar.agent.sendMessage(text));
          return { ok: true };
        }
        throw new Error("当前视图不支持发送消息");
      },
    };
  }

  // Default: Antigravity MCP App mode
  const app = new App({ name: "Codex Live", version: "0.3.0" }, {});

  function applyTheme(ctx) {
    if (!ctx) return;
    if (ctx.theme) applyDocumentTheme(ctx.theme);
    if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  }

  return {
    mode: "mcp-app",
    setHandlers({ onToolInput, onToolResult } = {}) {
      app.ontoolinput = (ev) => {
        if (onToolInput) onToolInput(ev);
      };
      app.ontoolresult = (res) => {
        if (onToolResult) onToolResult(res);
      };
      app.onhostcontextchanged = (ctx) => {
        applyTheme(ctx);
      };
    },
    async connect() {
      await app.connect();
      applyTheme(app.getHostContext());
      return { capabilities: app.getHostCapabilities() || {} };
    },
    getHostCapabilities() {
      return app.getHostCapabilities() || {};
    },
    async callTool(name, args = {}) {
      return app.callServerTool({ name, arguments: args });
    },
    async openFile(filePath) {
      if (!filePath) return { ok: false };
      const uri = filePath.startsWith("file://")
        ? filePath
        : `file://${filePath.startsWith("/") ? "" : "/"}${filePath}`;
      const res = await app.request(
          {
            method: "com.google.antigravity/toggle-aux-pane",
            params: { tabType: "fileView", uri },
          },
          ToggleAuxPaneResponseSchema,
        );
      return { ok: !res?.isError };
    },
    async updateModelContext(text) {
      await app.updateModelContext({
        content: [{ type: "text", text: boundedText(text, 12000) }],
      });
      return { ok: true };
    },
    async sendMessage(text) {
      checkSendResult(await app.sendMessage({
        role: "user",
        content: [{ type: "text", text: boundedText(text, 4000) }],
      }));
      return { ok: true };
    },
  };
}
