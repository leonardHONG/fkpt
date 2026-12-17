import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

// Exercise the actual plugin entry point and a real CLI without dispatching
// a model turn, modifying a project, or reading the contents of user threads.
const root = fileURLToPath(new URL("../", import.meta.url));
const config = JSON.parse(fs.readFileSync(path.join(root, "mcp_config.json"), "utf8"));
const server = config.mcpServers.cli;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "codex-supervisor 测试 "));
const child = spawn(server.command, server.args.map(arg => arg.replaceAll("${PLUGIN_ROOT}", root)), {
  windowsHide: true,
  cwd: temp,
  stdio: ["pipe", "pipe", "inherit"],
  env: {
    ...process.env, ...server.env, PLUGIN_ROOT: root, PLUGIN_DATA: temp,
    CODEX_SUPERVISOR_TRANSPORT: "stdio",
    CODEX_SUPERVISOR_RUNTIME_STATE: path.join(temp, "state.json"),
    CODEX_SUPERVISOR_GLOBAL_HARNESS: path.join(temp, "harness.json"),
    CODEX_SUPERVISOR_UI_BRIDGE: path.join(temp, "bridge.json"),
  },
});
const closed = once(child, "close");
const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
let id = 0;
async function rpc(method, params = {}) {
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
  const line = await lines.next();
  if (line.done) throw new Error(`MCP server closed during ${method}`);
  const message = JSON.parse(line.value);
  assert.equal(message.id, id);
  if (message.error) throw new Error(message.error.message);
  return message.result;
}
async function call(name, args = {}) {
  const reply = await rpc("tools/call", { name, arguments: args });
  if (reply.isError) throw new Error(`${name}: ${reply.content[0].text}`);
  return JSON.parse(reply.content[0].text);
}

const timeout = setTimeout(() => child.kill(), 60000);
try {
  const init = await rpc("initialize", {
    protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "smoke", version: "1" },
  });
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const list = await rpc("tools/list");
  console.log(`MCP ${init.serverInfo.version} · ${list.tools.length} tools`);
  const status = await call("codex_status");
  assert.ok(status.connection.connected, status.connectError);
  assert.equal(status.connection.activeTransport, "stdio");
  console.log(`Connected via stdio · ${status.connection.userAgent}`);
  const session = await call("codex_session_start", {
    cwd: temp, ephemeral: true, sandbox: "read-only", useHarness: false,
    requirePlanApproval: true, enableAskSupervisor: true,
  });
  assert.ok(session.threadId && session.askSupervisorEnabled && session.requirePlanApproval);
  assert.equal(path.relative(fs.realpathSync.native(temp), fs.realpathSync.native(session.cwd)), "");
  const result = await call("codex_session_close", { threadId: session.threadId });
  assert.equal(result.detached, true);
  console.log("PASS · Created and detached a temporary read-only session. No model turn sent.");
} finally {
  child.stdin.end();
  const [code] = await closed;
  clearTimeout(timeout);
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  assert.equal(code, 0, "MCP server failed to exit cleanly");
}
