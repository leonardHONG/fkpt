import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
const ACTION_FAST_SNAPSHOT_TIMEOUT_MS = 3000;

export function resolvePluginDataDir() {
  return (
    process.env.PLUGIN_DATA ||
    path.join(
      os.homedir(),
      ".gemini",
      "antigravity",
      "plugin_data",
      "codex-supervisor",
    )
  );
}

/**
 * Per-instance bridge descriptor path (`<plugin_data>/bridges/pid-<pid>.json`)
 * so multiple concurrent Antigravity windows / MCP Server processes NEVER
 * overwrite or delete each other's bridge registration (P1-1).
 *
 * If `CODEX_SUPERVISOR_UI_BRIDGE` is explicitly set (e.g. in single-instance
 * tests), that exact path is honored.
 */
export function resolveUiBridgePath() {
  if (process.env.CODEX_SUPERVISOR_UI_BRIDGE) {
    return path.resolve(process.env.CODEX_SUPERVISOR_UI_BRIDGE);
  }
  return path.join(resolvePluginDataDir(), "bridges", `pid-${process.pid}.json`);
}

export function resolveUiBridgeDir() {
  return path.join(resolvePluginDataDir(), "bridges");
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

function raceWithTimeout(promise, ms, fallbackValue = null) {
  let timer = null;
  return Promise.race([
    promise.finally(() => {
      if (timer) clearTimeout(timer);
    }),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallbackValue), ms);
    }),
  ]);
}

function isPreConnectNetworkError(err) {
  const code = err?.code || err?.cause?.code || "";
  return (
    code === "ECONNREFUSED" ||
    code === "ENOTFOUND" ||
    code === "EHOSTUNREACH" ||
    code === "ENOENT"
  );
}

/**
 * Loopback-only, Bearer-token authenticated HTTP bridge hosted inside each
 * codex-supervisor MCP server process so the Antigravity Sidecar UI
 * (`sidecar://codex-supervisor/live/`) shares live in-memory SupervisorService
 * state without cross-window descriptor clobbering.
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
            // P0-4: Bound post-action snapshot refresh so slow daemon listing NEVER
            // causes a write request to time out after side effects already succeeded!
            const snapshot = await raceWithTimeout(
              this.service
                .getMonitorSnapshot({
                  threadId: actionResult?.threadId || args?.threadId || null,
                  forceRefresh: true,
                })
                .catch(() => null),
              ACTION_FAST_SNAPSHOT_TIMEOUT_MS,
              null,
            );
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

function parseLiveDescriptorFile(filePath, { pruneDead = false } = {}) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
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
      if (pruneDead) {
        try {
          fs.unlinkSync(filePath);
        } catch {
          // Ignore prune errors
        }
      }
      return null;
    }
    return { ...raw, _filePath: filePath };
  } catch {
    return null;
  }
}

/**
 * List all live MCP UI bridges (supports both a per-instance bridges directory
 * and an explicit single descriptor file path). Sorted newest-started first.
 */
export function listLiveUiBridges(bridgePathOrDir = null) {
  const results = [];
  const seen = new Set();
  const push = (desc) => {
    if (!desc) return;
    const key = `${desc.pid}:${desc.port}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push(desc);
  };

  if (bridgePathOrDir) {
    try {
      if (fs.existsSync(bridgePathOrDir)) {
        const st = fs.statSync(bridgePathOrDir);
        if (st.isDirectory()) {
          for (const entry of fs.readdirSync(bridgePathOrDir)) {
            if (!entry.endsWith(".json")) continue;
            push(
              parseLiveDescriptorFile(path.join(bridgePathOrDir, entry), {
                pruneDead: true,
              }),
            );
          }
        } else {
          push(parseLiveDescriptorFile(bridgePathOrDir, { pruneDead: false }));
        }
      }
    } catch {
      // Ignore fs errors
    }
  } else {
    // Default discovery: scan per-PID bridges directory + legacy ui-bridge.json
    const bridgesDir = resolveUiBridgeDir();
    if (fs.existsSync(bridgesDir)) {
      try {
        for (const entry of fs.readdirSync(bridgesDir)) {
          if (!entry.endsWith(".json")) continue;
          push(
            parseLiveDescriptorFile(path.join(bridgesDir, entry), {
              pruneDead: true,
            }),
          );
        }
      } catch {
        // Ignore directory scan errors
      }
    }
    const legacyFile = path.join(resolvePluginDataDir(), "ui-bridge.json");
    push(parseLiveDescriptorFile(legacyFile, { pruneDead: true }));
  }

  results.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  return results;
}

export function readLiveUiBridge(bridgePathOrDir = null) {
  if (bridgePathOrDir) {
    return listLiveUiBridges(bridgePathOrDir)[0] || null;
  }
  if (process.env.CODEX_SUPERVISOR_UI_BRIDGE) {
    return listLiveUiBridges(path.resolve(process.env.CODEX_SUPERVISOR_UI_BRIDGE))[0] || null;
  }
  return listLiveUiBridges(null)[0] || null;
}

export async function callUiBridge(
  bridge,
  endpoint,
  payload = {},
  { timeoutMs = 15000, isWrite = false } = {},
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
    // P0-4: For write endpoints, ONLY treat definite pre-connect refusal (ECONNREFUSED)
    // as bridgeUnavailable; timeouts / mid-flight drops have UNKNOWN side effects and
    // MUST NEVER be replayed on another backend!
    if (isWrite && !isPreConnectNetworkError(err)) {
      const unknownErr = new Error(
        `Write request to MCP UI bridge timed out or dropped after send (${err?.message || err}); outcome is unknown and replay was blocked.`,
      );
      unknownErr.writeOutcomeUnknown = true;
      unknownErr.bridgeUnavailable = false;
      throw unknownErr;
    }
    const wrapped = new Error(`UI bridge unreachable: ${err?.message || err}`);
    wrapped.bridgeUnavailable = true;
    throw wrapped;
  }

  if (res.status === 401) {
    const err = new Error("UI bridge HTTP 401");
    err.bridgeUnavailable = true;
    throw err;
  }

  if (res.status >= 500) {
    const err = new Error(`UI bridge HTTP ${res.status}`);
    if (isWrite) {
      err.writeOutcomeUnknown = true;
      err.bridgeUnavailable = false;
    } else {
      err.bridgeUnavailable = true;
    }
    throw err;
  }

  const text = await res.text();
  if (!res.ok) {
    throw new Error(text || `UI bridge HTTP ${res.status}`);
  }
  return text ? JSON.parse(text) : {};
}
