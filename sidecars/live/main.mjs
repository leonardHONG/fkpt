#!/usr/bin/env node
/**
 * Codex Live Antigravity Sidecar (`sidecar://codex-supervisor/live/`).
 *
 * Serves the exact same single-file `ui/dist/monitor.html` bundle inside
 * Antigravity's Auxiliary Side Pane, injecting `/preload.js` at serve time.
 *
 * Hardened routing guarantees (P0-4 + P1-1 + P1-2):
 *   1. Prefer proxying to the live MCP server UI bridge(s) discovered from
 *      `<plugin_data>/bridges/pid-*.json`.
 *   2. NEVER replay a timed-out write request (`/api/action`) on the fallback
 *      service — if a write timed out after delivery, return an explicit
 *      `WRITE_OUTCOME_UNKNOWN` error so duplicate workers are never spawned.
 *   3. Owner Affinity (P1-2): if a supervised thread was created/attached on
 *      `fallbackService` before MCP started, keep routing actions & live state
 *      for that `threadId` to `fallbackService` until closed/detached so live
 *      pending approvals are never stranded.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SupervisorService } from "../../server/supervisor-service.mjs";
import {
  callUiBridge,
  readLiveUiBridge,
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
  bridgePath = null,
  writeTimeoutMs = 25000,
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

  function isOwnedByFallback(threadId, requestId = null) {
    if (!fallbackService) return false;
    if (threadId && fallbackService.monitors?.has?.(threadId)) return true;
    if (requestId && fallbackService.requestIndex?.has?.(requestId)) return true;
    return false;
  }

  function hasAnyFallbackMonitors() {
    return Boolean(fallbackService?.monitors && fallbackService.monitors.size > 0);
  }

  async function handleSnapshot(args = {}) {
    // P1-2: If the requested thread is actively supervised on fallbackService,
    // serve its live state directly from its owner so approvals/streams stay intact!
    if (args?.threadId && isOwnedByFallback(args.threadId)) {
      try {
        return await fallbackService.getMonitorSnapshot(args || {});
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: err?.message || String(err) }],
        };
      }
    }

    const bridge = readLiveUiBridge(bridgePath);
    if (bridge) {
      try {
        const snap = await callUiBridge(bridge, "/snapshot", args || {}, {
          isWrite: false,
        });
        // Merge any fallback-owned supervised thread badges so they stay visible in sidebar
        if (hasAnyFallbackMonitors() && Array.isArray(snap?.threads)) {
          const fallbackSnap = await fallbackService
            .getMonitorSnapshot({ includeDiff: false })
            .catch(() => null);
          if (fallbackSnap?.threads) {
            const byId = new Map(snap.threads.map((t) => [t.id, t]));
            for (const ft of fallbackSnap.threads) {
              if (fallbackService.monitors.has(ft.id)) {
                byId.set(ft.id, ft);
              }
            }
            snap.threads = [...byId.values()];
          }
        }
        return snap;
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
    // P1-2: Keep actions for fallback-owned threads (including pending approval responses!)
    // pinned strictly to fallbackService so approvals are NEVER stranded across cutover.
    if (isOwnedByFallback(args?.threadId, args?.requestId)) {
      try {
        const actionResult = await fallbackService.executeUiAction(args || {});
        const snapshot = await fallbackService.getMonitorSnapshot({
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

    const bridge = readLiveUiBridge(bridgePath);
    if (bridge) {
      try {
        return await callUiBridge(bridge, "/action", args || {}, {
          timeoutMs: writeTimeoutMs,
          isWrite: true,
        });
      } catch (err) {
        // P0-4: NEVER replay a write action whose outcome is unknown (timeout / dropped mid-flight)!
        if (err?.writeOutcomeUnknown || !err?.bridgeUnavailable) {
          return {
            isError: true,
            code: err?.writeOutcomeUnknown ? "WRITE_OUTCOME_UNKNOWN" : "BRIDGE_ERROR",
            content: [
              {
                type: "text",
                text: err?.writeOutcomeUnknown
                  ? "写请求已发往 MCP 桥接但等待响应超时，状态未知。为防止重复执行副作用，已禁止自动重放，请刷新面板确认结果。"
                  : err?.message || String(err),
              },
            ],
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
