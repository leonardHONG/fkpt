import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "mcp_config.json"), "utf8"));

function startMcpChild() {
  const config = manifest.mcpServers.cli;
  assert.equal(config.command, "node");
  const child = spawn(config.command, config.args.map(arg => arg.replaceAll("${PLUGIN_ROOT}", root)), {
    env: { ...process.env, ...config.env, PLUGIN_ROOT: root, CODEX_SUPERVISOR_DISABLE_UI_BRIDGE: "1" },
    windowsHide: true,
    cwd: __dirname,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let buf = "";
  const pending = new Map();

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  let nextId = 1;
  const rpc = (method, params = {}) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`MCP RPC timeout on ${method}`)),
        5000,
      );
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
      );
    });
  };

  const notify = (method, params = {}) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  };

  const stop = () => {
    child.kill("SIGTERM");
  };

  return { child, rpc, notify, stop };
}

describe("MCP stdio server protocol", () => {
  it("launches from the plugin manifest, lists all 19 tools and serves ui://codex-supervisor/monitor.html", async () => {
    const mcp = startMcpChild();
    try {
      const init = await mcp.rpc("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test-harness", version: "0.0.1" },
      });
      assert.equal(init.result.protocolVersion, "2025-03-26");
      assert.equal(init.result.serverInfo.name, "codex-supervisor");
      assert.ok(init.result.capabilities.resources, "Expected resources capability");

      mcp.notify("notifications/initialized");

      const ping = await mcp.rpc("ping");
      assert.deepEqual(ping.result, {});

      const list = await mcp.rpc("tools/list");
      const toolsByName = new Map(list.result.tools.map((t) => [t.name, t]));
      assert.equal(toolsByName.size, 19);
      for (const name of toolsByName.keys()) {
        assert.ok(`mcp_codex-supervisor_cli_${name}`.length <= 64, `Antigravity tool name too long: ${name}`);
      }
      for (const expected of [
        "codex_status",
        "codex_session_start",
        "codex_dispatch",
        "codex_watch",
        "codex_steer",
        "codex_interrupt",
        "codex_respond",
        "codex_revert",
        "codex_handoff",
        "codex_compact",
        "codex_review",
        "codex_worktree",
        "codex_inspect",
        "codex_session_close",
        "codex_harness_record",
        "codex_harness_manage",
        "codex_open_monitor",
        "codex_ui_snapshot",
        "codex_ui_action",
      ]) {
        assert.ok(toolsByName.has(expected), `Missing tool ${expected}`);
      }

      const openTool = toolsByName.get("codex_open_monitor");
      assert.equal(
        openTool._meta?.ui?.resourceUri,
        "ui://codex-supervisor/monitor.html",
      );
      const entryTypes = (
        openTool._meta?.["com.google.antigravity/ui"]?.entrypoints || []
      ).map((e) => e.type);
      assert.deepEqual(entryTypes, ["aux_pane", "global"]);

      assert.deepEqual(
        toolsByName.get("codex_ui_snapshot")._meta?.ui?.visibility,
        ["app"],
      );
      assert.deepEqual(
        toolsByName.get("codex_ui_action")._meta?.ui?.visibility,
        ["app"],
      );
      const uiActions =
        toolsByName.get("codex_ui_action").inputSchema?.properties?.action?.enum || [];
      for (const act of [
        "create_session",
        "fork",
        "revert",
        "handoff",
        "compact",
        "review",
        "review_reject",
        "worktree_merge",
        "worktree_remove",
        "harness_sync_agents",
      ]) {
        assert.ok(uiActions.includes(act), `Expected ${act} UI action`);
      }

      // Verify MCP App UI resource list & read
      const resList = await mcp.rpc("resources/list");
      assert.equal(resList.result.resources.length, 1);
      assert.equal(
        resList.result.resources[0].uri,
        "ui://codex-supervisor/monitor.html",
      );
      assert.equal(
        resList.result.resources[0].mimeType,
        "text/html;profile=mcp-app",
      );

      const resRead = await mcp.rpc("resources/read", {
        uri: "ui://codex-supervisor/monitor.html",
      });
      assert.equal(resRead.result.contents.length, 1);
      assert.equal(
        resRead.result.contents[0].mimeType,
        "text/html;profile=mcp-app",
      );
      assert.match(resRead.result.contents[0].text, /<title>Codex Live<\/title>/);

      const badCall = await mcp.rpc("tools/call", {
        name: "nonexistent_tool",
        arguments: {},
      });
      assert.equal(badCall.result.isError, true);
    } finally {
      mcp.stop();
    }
  });
});
