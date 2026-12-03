import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB

export function resolveUiBridgePath() {
  if (process.env.CODEX_SUPERVISOR_UI_BRIDGE) {
    return path.resolve(process.env.CODEX_SUPERVISOR_UI_BRIDGE);
  }
  const baseDir =
    process.env.PLUGIN_DATA ||
    path.join(
      os.homedir(),
      ".gemini",
      "antigravity",
      "plugin_data",
      "codex-supervisor",
    );
  return path.join(baseDir, "ui-bridge.json");
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== "number" || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function safeTokenEqual(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string") return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let aborted = false;

    req.on("data", (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        aborted = true;
        const err = new Error("Payload too large");
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (aborted) return;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error("Invalid JSON body");
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on("error", (err) => {
      if (!aborted) reject(err);
    });
  });
}

function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * Loopback-only, Bearer-token authenticated HTTP bridge hosted inside the
 * codex-supervisor MCP server process so the Antigravity Sidecar UI
 * (`sidecar://codex-supervisor/live/`) shares the EXACT live in-memory
 * SupervisorService (monitors, pending approvals, plan gates, git snapshots).
 */
export class UiBridgeServer {
  constructor(service, { bridgePath = resolveUiBridgePath() } = {}) {
    this.service = service;
    this.bridgePath = bridgePath;
    this.token = crypto.randomBytes(32).toString("hex");
    this.server = null;
    this.port = null;
    this.startedAt = null;
    this.closed = false;
  }

  async start() {
    if (this.server) return this.getInfo();
    this.closed = false;

    this.server = http.createServer(async (req, res) => {
      try {
        const authHeader = String(req.headers.authorization || "");
        const expectedHeader = `Bearer ${this.token}`;
        if (!safeTokenEqual(authHeader, expectedHeader)) {
          sendJson(res, 401, { error: "Unauthorized" });
          return;
        }

        const urlPath = (req.url || "/").split("?")[0];

        if (req.method === "GET" && urlPath === "/health") {
          sendJson(res, 200, {
            ok: true,
            pid: process.pid,
            monitors: this.service?.monitors?.size || 0,
          });
          return;
        }

        if (req.method === "POST" && urlPath === "/snapshot") {
          const args = await readJsonBody(req);
          try {
            const snapshot = await this.service.getMonitorSnapshot(args || {});
            sendJson(res, 200, snapshot);
          } catch (err) {
            sendJson(res, 200, {
              isError: true,
              content: [{ type: "text", text: err?.message || String(err) }],
            });
          }
          return;
        }

        if (req.method === "POST" && urlPath === "/action") {
          const args = await readJsonBody(req);
          try {
            const actionResult = await this.service.executeUiAction(args || {});
            const snapshot = await this.service.getMonitorSnapshot({
              threadId: actionResult?.threadId || args?.threadId || null,
              forceRefresh: true,
            });
            sendJson(res, 200, { actionResult, snapshot });
          } catch (err) {
            sendJson(res, 200, {
              isError: true,
              content: [{ type: "text", text: err?.message || String(err) }],
            });
          }
          return;
        }

        sendJson(res, 404, { error: "Not found" });
      } catch (err) {
        const code = err?.statusCode || 500;
        sendJson(res, code, { error: err?.message || "Internal error" });
      }
    });

    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.removeListener("error", reject);
        resolve();
      });
    });

    // Do not prevent MCP stdio process from exiting naturally when stdin closes
    this.server.unref();

    const addr = this.server.address();
    this.port = typeof addr === "object" && addr ? addr.port : null;
    this.startedAt = Date.now();
    this._writeDescriptor();
    return this.getInfo();
  }

  getInfo() {
    if (!this.port) return null;
    return {
      pid: process.pid,
      port: this.port,
      token: this.token,
      startedAt: this.startedAt,
      bridgePath: this.bridgePath,
    };
  }

  _writeDescriptor() {
    if (!this.bridgePath || !this.port) return;
    try {
      const dir = path.dirname(this.bridgePath);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${this.bridgePath}.${process.pid}.tmp`;
      const payload = JSON.stringify(
        {
          pid: process.pid,
          port: this.port,
          token: this.token,
          startedAt: this.startedAt,
        },
        null,
        2,
      );
      fs.writeFileSync(tmp, payload, { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, this.bridgePath);
    } catch {
      // Non-fatal: MCP server continues functioning normally
    }
  }

  _removeOwnDescriptor() {
    if (!this.bridgePath) return;
    try {
      if (!fs.existsSync(this.bridgePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.bridgePath, "utf8"));
      if (raw?.pid === process.pid) {
        fs.unlinkSync(this.bridgePath);
      }
    } catch {
      // Ignore cleanup errors
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this._removeOwnDescriptor();
    const srv = this.server;
    this.server = null;
    this.port = null;
    if (!srv) return;
    await new Promise((resolve) => {
      try {
        srv.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
}

export function readLiveUiBridge(bridgePath = resolveUiBridgePath()) {
  if (!bridgePath || !fs.existsSync(bridgePath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(bridgePath, "utf8"));
    if (
      !raw ||
      typeof raw.pid !== "number" ||
      typeof raw.port !== "number" ||
      raw.port <= 0 ||
      typeof raw.token !== "string" ||
      !raw.token
    ) {
      return null;
    }
    if (!isPidAlive(raw.pid)) {
      return null;
    }
    return raw;
  } catch {
    return null;
  }
}

export async function callUiBridge(
  bridge,
  endpoint,
  payload = {},
  { timeoutMs = 15000 } = {},
) {
  if (!bridge?.port || !bridge?.token) {
    const err = new Error("UI bridge descriptor missing");
    err.bridgeUnavailable = true;
    throw err;
  }

  let res;
  try {
    res = await fetch(`http://127.0.0.1:${bridge.port}${endpoint}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${bridge.token}`,
      },
      body: JSON.stringify(payload ?? {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const wrapped = new Error(`UI bridge unreachable: ${err?.message || err}`);
    wrapped.bridgeUnavailable = true;
    throw wrapped;
  }

  if (res.status === 401 || res.status >= 500) {
    const err = new Error(`UI bridge HTTP ${res.status}`);
    err.bridgeUnavailable = true;
    throw err;
  }

  const text = await res.text();
  if (!res.ok) {
    throw new Error(text || `UI bridge HTTP ${res.status}`);
  }
  return text ? JSON.parse(text) : {};
}
