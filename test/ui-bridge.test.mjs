import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  callUiBridge,
  readLiveUiBridge,
  UiBridgeServer,
} from "../server/ui-bridge.mjs";
import {
  createSidecarHandlers,
  injectSidecarBootstrap,
} from "../sidecars/live/main.mjs";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "codex-sup-bridge-test-"));
}

describe("Loopback UI Bridge & Sidecar Proxy (server/ui-bridge.mjs + sidecars/live/main.mjs)", () => {
  it("enforces Bearer token authentication, proxies /snapshot and /action, and cleans up descriptor on close", async () => {
    const tmp = makeTempDir();
    const bridgePath = path.join(tmp, "ui-bridge.json");
    const calls = [];
    const mockService = {
      monitors: new Map([["thr_live", {}]]),
      async getMonitorSnapshot(args) {
        calls.push({ method: "snapshot", args });
        return {
          source: "mcp_live",
          selectedThreadId: args.threadId || "thr_live",
          counts: { totalThreads: 1, supervised: 1, running: 0, pendingApprovals: 0 },
          threads: [{ id: "thr_live", name: "Live MCP Thread" }],
        };
      },
      async executeUiAction(args) {
        calls.push({ method: "action", args });
        return { ok: true, action: args.action, threadId: "thr_live" };
      },
    };

    const bridge = new UiBridgeServer(mockService, { bridgePath });
    const info = await bridge.start();
    assert.ok(info.port > 0);
    assert.ok(fs.existsSync(bridgePath));

    try {
      // Unauthenticated request MUST be rejected with 401
      const unauth = await fetch(`http://127.0.0.1:${info.port}/snapshot`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(unauth.status, 401);

      // Wrong token MUST be rejected with 401
      const wrongTok = await fetch(`http://127.0.0.1:${info.port}/snapshot`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer wrong-token",
        },
        body: "{}",
      });
      assert.equal(wrongTok.status, 401);

      // Descriptor discovery + valid Bearer call
      const discovered = readLiveUiBridge(bridgePath);
      assert.equal(discovered.port, info.port);
      assert.equal(discovered.token, info.token);

      const snap = await callUiBridge(discovered, "/snapshot", { threadId: "thr_live" });
      assert.equal(snap.source, "mcp_live");

      const act = await callUiBridge(discovered, "/action", {
        action: "interrupt",
        threadId: "thr_live",
      });
      assert.equal(act.actionResult.ok, true);
      assert.equal(act.snapshot.source, "mcp_live");
      assert.equal(calls.length, 3); // snapshot + action + forceRefresh snapshot
      assert.equal(calls[2].args.forceRefresh, true);
    } finally {
      await bridge.close();
      assert.equal(fs.existsSync(bridgePath), false);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("Sidecar handlers proxy to live MCP bridge when running, fall back cleanly when absent, and inject /preload.js", async () => {
    const tmp = makeTempDir();
    const bridgePath = path.join(tmp, "ui-bridge.json");
    const htmlPath = path.join(tmp, "monitor.html");
    fs.writeFileSync(
      htmlPath,
      "<!doctype html><html><head><title>Codex Live</title></head><body><div id='app'></div></body></html>",
      "utf8",
    );

    let fallbackSnapshots = 0;
    let fallbackShutdowns = 0;
    const handlers = createSidecarHandlers({
      htmlPath,
      bridgePath,
      createFallbackService: () => ({
        async getMonitorSnapshot() {
          fallbackSnapshots += 1;
          return { source: "sidecar_fallback", threads: [] };
        },
        async executeUiAction(args) {
          return { ok: true, from: "fallback", action: args.action };
        },
        shutdown() {
          fallbackShutdowns += 1;
        },
      }),
    });

    // HTML bootstrap injection
    const html = handlers.getHtml();
    assert.match(html, /<script src="\/preload\.js"><\/script>/);
    assert.match(html, /window\.__CODEX_LIVE_SIDECAR__=true/);
    assert.ok(
      html.indexOf("/preload.js") < html.indexOf("</head>"),
      "preload.js must be injected inside <head> before bundled monitor.js",
    );
    assert.match(injectSidecarBootstrap("<body>hi</body>"), /preload\.js/);

    // 1. No MCP bridge yet -> falls back cleanly
    const s1 = await handlers.handleSnapshot({});
    assert.equal(s1.source, "sidecar_fallback");
    assert.equal(fallbackSnapshots, 1);

    // 2. MCP bridge starts -> Sidecar seamlessly upgrades to live MCP proxy!
    const bridge = new UiBridgeServer(
      {
        async getMonitorSnapshot() {
          return { source: "mcp_live_proxied", threads: [{ id: "thr_x" }] };
        },
        async executeUiAction(args) {
          return { ok: true, via: "mcp_bridge", action: args.action };
        },
      },
      { bridgePath },
    );
    await bridge.start();
    try {
      const s2 = await handlers.handleSnapshot({});
      assert.equal(s2.source, "mcp_live_proxied");

      const a2 = await handlers.handleAction({ action: "attach", threadId: "thr_x" });
      assert.equal(a2.actionResult.via, "mcp_bridge");
      assert.equal(a2.snapshot.source, "mcp_live_proxied");
    } finally {
      await bridge.close();
    }

    // 3. After bridge closes -> falls back again without crashing
    const s3 = await handlers.handleSnapshot({});
    assert.equal(s3.source, "sidecar_fallback");
    handlers.shutdown();
    assert.equal(fallbackShutdowns, 1);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("P0-4 & P1-2: NEVER replays timed-out write actions on fallback and pins fallback-owned threads across MCP bridge startup", async () => {
    const tmp = makeTempDir();
    const bridgesDir = path.join(tmp, "bridges");
    const htmlPath = path.join(tmp, "monitor.html");
    fs.writeFileSync(htmlPath, "<html><head></head><body></body></html>", "utf8");

    let fallbackActions = 0;
    const fallbackMonitors = new Map([["thr_fallback_owned", { threadId: "thr_fallback_owned" }]]);
    const handlers = createSidecarHandlers({
      htmlPath,
      bridgePath: bridgesDir,
      writeTimeoutMs: 120,
      createFallbackService: () => ({
        monitors: fallbackMonitors,
        requestIndex: new Map([["req_fb_1", "thr_fallback_owned"]]),
        async getMonitorSnapshot(args) {
          return {
            source: "fallback_owner",
            threads: [{ id: "thr_fallback_owned", supervised: true }],
            selected: { threadId: args?.threadId || "thr_fallback_owned" },
          };
        },
        async executeUiAction(args) {
          fallbackActions += 1;
          return { ok: true, owner: "fallback", action: args.action, threadId: args.threadId };
        },
        shutdown() {},
      }),
    });

    // Warm up fallback service
    await handlers.handleSnapshot({ threadId: "thr_fallback_owned" });

    // Start slow MCP bridge inside per-PID bridges directory
    const slowBridge = new UiBridgeServer(
      {
        async getMonitorSnapshot() {
          return { source: "mcp_slow", threads: [{ id: "thr_mcp_1" }] };
        },
        async executeUiAction() {
          // Simulate a slow write that exceeds Sidecar writeTimeoutMs
          await new Promise((r) => setTimeout(r, 400));
          return { ok: true, threadId: "thr_created_slowly" };
        },
      },
      { bridgePath: path.join(bridgesDir, `pid-${process.pid}.json`) },
    );
    await slowBridge.start();

    try {
      // 1. P0-4: Timed-out write to MCP bridge MUST return WRITE_OUTCOME_UNKNOWN and NEVER replay on fallback!
      const beforeFallbackActions = fallbackActions;
      const writeRes = await handlers.handleAction({ action: "create_session", cwd: "/tmp" });
      assert.equal(writeRes.isError, true);
      assert.equal(writeRes.code, "WRITE_OUTCOME_UNKNOWN");
      assert.equal(fallbackActions, beforeFallbackActions, "Must NEVER replay timed-out write on fallback!");

      // 2. P1-2: Responding to an approval owned by fallback stays routed to fallback even while MCP bridge is alive!
      const fbResp = await handlers.handleAction({
        action: "respond",
        threadId: "thr_fallback_owned",
        requestId: "req_fb_1",
        decision: "accept",
      });
      assert.equal(fbResp.actionResult.owner, "fallback");
      assert.equal(fallbackActions, beforeFallbackActions + 1);
    } finally {
      await slowBridge.close();
      handlers.shutdown();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
