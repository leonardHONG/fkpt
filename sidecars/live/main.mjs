#!/usr/bin/env node
/**
 * Codex Live Antigravity Sidecar (`sidecar://codex-supervisor/live/`).
 *
 * Serves the exact same single-file `ui/dist/monitor.html` bundle inside
 * Antigravity's Auxiliary Side Pane, injecting `/preload.js` at serve time.
 *
 * State sharing strategy:
 *   1. Prefer proxying `/api/snapshot` and `/api/action` to the running
 *      `codex-supervisor` MCP server's loopback UI bridge (`ui-bridge.json`),
 *      so the Sidecar sees 100% of live in-memory supervised monitors,
 *      pending approvals, `submit_plan` blueprints, Watchdog events, and
 *      pre-turn git snapshots.
 *   2. If the MCP server has not started yet (e.g. user opens the Sidecar
 *      immediately on a fresh session), transparently fall back to a local
 *      SupervisorService attached to the shared `codex app-server` daemon.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SupervisorService } from "../../server/supervisor-service.mjs";
import {
  callUiBridge,
  readLiveUiBridge,
  resolveUiBridgePath,
} from "../../server/ui-bridge.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_HTML_PATH = path.resolve(
  __dirname,
  "..",
  "..",
  "ui",
  "dist",
  "monitor.html",
);

const SIDECAR_BOOTSTRAP_SNIPPET =
  '  <script src="/preload.js"></script>\n  <script>window.__CODEX_LIVE_SIDECAR__=true;</script>\n';

export function injectSidecarBootstrap(html) {
  const source = String(html || "");
  if (/<\/head>/i.test(source)) {
    return source.replace(/<\/head>/i, `${SIDECAR_BOOTSTRAP_SNIPPET}</head>`);
  }
  return `${SIDECAR_BOOTSTRAP_SNIPPET}${source}`;
}

export function createSidecarHandlers({
  htmlPath = DEFAULT_HTML_PATH,
  bridgePath = resolveUiBridgePath(),
  createFallbackService = () =>
    new SupervisorService({
      runtimeStatePath: null,
    }),
} = {}) {
  let cachedHtml = "";
  let cachedMtimeMs = -1;
  let fallbackService = null;

  function getHtml() {
    if (!fs.existsSync(htmlPath)) {
      return injectSidecarBootstrap(
        `<!doctype html><html><head><meta charset="utf-8"><title>Codex Live</title></head><body style="font-family:system-ui;padding:20px">Codex Live UI bundle not built yet. Run <code>npm run build:ui</code>.</body></html>`,
      );
    }
    const stat = fs.statSync(htmlPath);
    if (stat.mtimeMs !== cachedMtimeMs || !cachedHtml) {
      cachedHtml = injectSidecarBootstrap(fs.readFileSync(htmlPath, "utf8"));
      cachedMtimeMs = stat.mtimeMs;
    }
    return cachedHtml;
  }

  function getFallbackService() {
    if (!fallbackService) {
      fallbackService = createFallbackService();
    }
    return fallbackService;
  }

  async function handleSnapshot(args = {}) {
    const bridge = readLiveUiBridge(bridgePath);
    if (bridge) {
      try {
        return await callUiBridge(bridge, "/snapshot", args || {});
      } catch (err) {
        if (!err?.bridgeUnavailable) {
          return {
            isError: true,
            content: [{ type: "text", text: err?.message || String(err) }],
          };
        }
      }
    }

    try {
      const svc = getFallbackService();
      return await svc.getMonitorSnapshot(args || {});
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err?.message || String(err) }],
      };
    }
  }

  async function handleAction(args = {}) {
    const bridge = readLiveUiBridge(bridgePath);
    if (bridge) {
      try {
        return await callUiBridge(bridge, "/action", args || {});
      } catch (err) {
        if (!err?.bridgeUnavailable) {
          return {
            isError: true,
            content: [{ type: "text", text: err?.message || String(err) }],
          };
        }
      }
    }

    try {
      const svc = getFallbackService();
      const actionResult = await svc.executeUiAction(args || {});
      const snapshot = await svc.getMonitorSnapshot({
        threadId: actionResult?.threadId || args?.threadId || null,
        forceRefresh: true,
      });
      return { actionResult, snapshot };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err?.message || String(err) }],
      };
    }
  }

  function shutdown() {
    if (fallbackService?.shutdown) {
      try {
        fallbackService.shutdown();
      } catch {
        // Ignore shutdown errors
      }
    }
    fallbackService = null;
  }

  return {
    getHtml,
    handleSnapshot,
    handleAction,
    shutdown,
  };
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(path.resolve(process.argv[1])) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  const { SidecarApp } = await import("sidecar_sdk");
  const handlers = createSidecarHandlers();
  const app = new SidecarApp();

  app.page("/", () => handlers.getHtml());
  app.api("/api/snapshot", (data) => handlers.handleSnapshot(data), "POST");
  app.api("/api/action", (data) => handlers.handleAction(data), "POST");

  const cleanup = () => handlers.shutdown();
  process.on("SIGINT", () => {
    cleanup();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(0);
  });

  app.run();
}
