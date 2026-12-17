import { execFile, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { UnixWebSocket } from "./unix-ws.mjs";
import { codexLaunch, defaultTransport } from "./codex-launcher.mjs";
export { buildCodexEnv } from "./codex-launcher.mjs";

const execFileAsync = promisify(execFile);

export async function probeDaemonInfo(codexBin = "codex") {
  try {
    const { file, args, options } = codexLaunch(codexBin, ["app-server", "daemon", "version"]);
    const { stdout } = await execFileAsync(file, args, { ...options, timeout: 5000 });
    const parsed = JSON.parse(stdout.trim());
    return parsed;
  } catch (err) {
    return {
      status: "unavailable",
      error: err?.message || String(err),
    };
  }
}

export async function startLocalDaemon(codexBin = "codex") {
  const { file, args, options } = codexLaunch(codexBin, ["app-server", "daemon", "start"]);
  await execFileAsync(file, args, {
    ...options,
    timeout: 15000,
  });
  return probeDaemonInfo(codexBin);
}

/**
 * Bidirectional JSON-RPC 2.0 client for `codex app-server`.
 * Supports:
 *   - "daemon": shared local daemon over Unix Domain Socket WebSocket (Unix default)
 *   - "stdio":  isolated `codex app-server --listen stdio://` child (Windows default)
 *   - "ws":     remote WebSocket `ws://...` or `wss://...`
 */
export class CodexAppServerClient extends EventEmitter {
  constructor(options = {}) {
    super();
    this.codexBin = options.codexBin || process.env.CODEX_BIN || "codex";
    this.transportMode =
      options.transportMode ||
      process.env.CODEX_SUPERVISOR_TRANSPORT ||
      defaultTransport;
    this.socketPathOverride =
      options.socketPath || process.env.CODEX_APP_SERVER_SOCK || null;
    this.wsUrl = options.wsUrl || process.env.CODEX_APP_SERVER_WS_URL || null;
    this.allowStdioFallback = options.allowStdioFallback ?? true;
    this.clientInfo = options.clientInfo || {
      name: "codex-supervisor",
      title: "Antigravity Codex Supervisor",
      version: "0.4.0",
    };

    this.nextId = 1;
    this.pending = new Map(); // id -> { resolve, reject, timer, method }
    this.connectingPromise = null;
    this.connected = false;
    this.connectionMeta = null;

    // Transport handles (only one active at a time)
    this.unixWs = null;
    this.child = null;
    this.stdioBuffer = "";
    this.remoteWs = null;
  }

  getConnectionInfo() {
    return {
      connected: this.connected,
      requestedTransport: this.transportMode,
      ...(this.connectionMeta || {}),
    };
  }

  async ensureConnected() {
    if (this.connected) return this.connectionMeta;
    if (this.connectingPromise) return this.connectingPromise;

    this.connectingPromise = this._connectInternal()
      .then((meta) => {
        this.connectingPromise = null;
        return meta;
      })
      .catch((err) => {
        this._cleanupTransport(false);
        this.connectingPromise = null;
        throw err;
      });
    return this.connectingPromise;
  }

  async _connectInternal() {
    this._cleanupTransport(false);

    let mode = this.transportMode;
    let fallbackReason = null;

    if (mode === "ws") {
      if (!this.wsUrl) {
        throw new Error("CODEX_APP_SERVER_WS_URL is required when transport=ws");
      }
      await this._connectRemoteWs(this.wsUrl);
    } else if (mode === "stdio") {
      await this._connectStdio();
    } else if (mode === "daemon") {
      // Default: connect to shared local daemon
      try {
        await this._connectDaemon();
      } catch (err) {
        if (!this.allowStdioFallback) throw err;
        fallbackReason = err?.message || String(err);
        mode = "stdio";
        await this._connectStdio();
      }
    } else {
      throw new Error(`Unknown CODEX_SUPERVISOR_TRANSPORT: ${mode} (expected daemon, stdio or ws)`);
    }

    const initResult = await this._sendRawRequest(
      "initialize",
      {
        clientInfo: this.clientInfo,
        capabilities: {
          experimentalApi: true,
        },
      },
      15000,
    );
    this._sendRawMessage({ method: "initialized", params: {} });

    this.connected = true;
    this.connectionMeta = {
      ...(this.connectionMeta || {}),
      activeTransport: mode,
      fallbackReason,
      userAgent: initResult?.userAgent || null,
      codexHome: initResult?.codexHome || null,
      platformOs: initResult?.platformOs || null,
      connectedAt: new Date().toISOString(),
    };
    this.emit("connected", this.connectionMeta);
    return this.connectionMeta;
  }

  async _connectDaemon() {
    let socketPath = this.socketPathOverride;
    let daemonInfo = null;

    if (process.platform === "win32" && !socketPath?.startsWith("\\\\.\\pipe\\")) {
      throw new Error("Node on Windows requires a named pipe for local IPC. Using Codex stdio instead of a Unix socket.");
    }
    if (!socketPath) {
      daemonInfo = await probeDaemonInfo(this.codexBin);
      if (daemonInfo.status !== "running" || !daemonInfo.socketPath) {
        try {
          daemonInfo = await startLocalDaemon(this.codexBin);
        } catch {
          // Fall through to default socket check
        }
      }
      socketPath =
        daemonInfo?.socketPath ||
        path.join(
          os.homedir(),
          ".codex",
          "app-server-control",
          "app-server-control.sock",
        );
    }

    if (process.platform !== "win32" && !fs.existsSync(socketPath)) {
      throw new Error(
        `Codex app-server daemon socket not found at ${socketPath} (daemon status: ${daemonInfo?.status || "unknown"})`,
      );
    }

    const ws = new UnixWebSocket(socketPath, { connectTimeoutMs: 8000 });
    await ws.connect();
    this.unixWs = ws;
    this.connectionMeta = {
      socketPath,
      daemonVersion: daemonInfo?.appServerVersion || null,
      cliVersion: daemonInfo?.cliVersion || null,
    };

    ws.on("message", (text) => this._handleIncomingLine(text));
    ws.on("error", (err) => this.emit("transportError", err));
    ws.on("close", () => this._handleDisconnect("daemon_socket_closed"));
  }

  async _connectStdio() {
    const { file, args, options } = codexLaunch(this.codexBin, ["app-server", "--listen", "stdio://"]);
    const child = spawn(file, args, {
      ...options,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.stdioBuffer = "";
    this.connectionMeta = {
      pid: child.pid,
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (this.child !== child) return;
      this.stdioBuffer += chunk;
      let idx;
      while ((idx = this.stdioBuffer.indexOf("\n")) !== -1) {
        const line = this.stdioBuffer.slice(0, idx).trim();
        this.stdioBuffer = this.stdioBuffer.slice(idx + 1);
        if (line) this._handleIncomingLine(line);
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      this.emit("stderr", chunk);
    });

    const onError = (err) => {
      if (this.child !== child) return;
      this.emit("transportError", err);
      this._handleDisconnect(`stdio_error:${err.message}`);
    };
    child.on("error", onError);
    child.stdin.on("error", onError);
    child.stdout.on("error", onError);
    child.stderr.on("error", onError);

    child.on("exit", (code, signal) => {
      if (this.child !== child) return;
      this._handleDisconnect(`stdio_exit:${code ?? signal}`);
    });
  }

  async _connectRemoteWs(url) {
    if (typeof WebSocket !== "function") {
      throw new Error("Global WebSocket is unavailable in this Node.js runtime");
    }
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Timed out connecting to ${url}`)),
        10000,
      );
      ws.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      ws.addEventListener(
        "error",
        (ev) => {
          clearTimeout(timer);
          reject(new Error(`WebSocket connection error to ${url}: ${ev?.message || ""}`));
        },
        { once: true },
      );
    });

    this.remoteWs = ws;
    this.connectionMeta = { wsUrl: url };

    ws.addEventListener("message", (ev) => {
      const text = typeof ev.data === "string" ? ev.data : String(ev.data);
      this._handleIncomingLine(text);
    });
    ws.addEventListener("close", () => this._handleDisconnect("remote_ws_closed"));
    ws.addEventListener("error", (ev) =>
      this.emit("transportError", new Error(ev?.message || "remote_ws_error")),
    );
  }

  _handleDisconnect(reason) {
    const wasConnected = this.connected;
    this.connected = false;
    this._rejectAllPending(new Error(`Codex app-server disconnected (${reason})`));
    this._cleanupTransport(false);
    if (wasConnected) {
      this.emit("disconnected", reason);
    }
  }

  _rejectAllPending(err) {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  _cleanupTransport(emitClose = false) {
    if (this.unixWs) {
      try {
        this.unixWs.removeAllListeners();
        this.unixWs.destroy();
      } catch {
        // Ignore cleanup errors
      }
      this.unixWs = null;
    }
    if (this.child) {
      try {
        const child = this.child;
        // EOF also reaches codex.exe behind npm's Node wrapper on Windows.
        child.stdin.end();
        if (child.exitCode === null && child.signalCode === null && child.pid) {
          const timer = setTimeout(() => child.kill(), 1500);
          timer.unref();
          child.once("exit", () => clearTimeout(timer));
        }
      } catch {
        // Ignore cleanup errors
      }
      this.child = null;
    }
    if (this.remoteWs) {
      try {
        this.remoteWs.close();
      } catch {
        // Ignore cleanup errors
      }
      this.remoteWs = null;
    }
    if (emitClose && this.connected) {
      this.connected = false;
      this.emit("disconnected", "client_closed");
    }
  }

  _sendRawMessage(msg) {
    const line = JSON.stringify(msg);
    if (this.unixWs && this.unixWs.isOpen()) {
      this.unixWs.send(line);
      return;
    }
    if (this.child && this.child.stdin && !this.child.stdin.destroyed) {
      this.child.stdin.write(line + "\n");
      return;
    }
    if (this.remoteWs && this.remoteWs.readyState === 1) {
      this.remoteWs.send(line);
      return;
    }
    throw new Error("No open transport to codex app-server");
  }

  _sendRawRequest(method, params, timeoutMs = 30000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex RPC timeout (${timeoutMs}ms) on ${method}`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this._sendRawMessage({ id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  _handleIncomingLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (err) {
      this.emit("parseError", { line, error: err });
      return;
    }

    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === "string";

    // Case 1: Response to our client request
    if (hasId && !hasMethod) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(msg.id);
      if (msg.error) {
        const err = new Error(
          `Codex RPC error on ${entry.method} (${msg.error.code}): ${msg.error.message}`,
        );
        err.code = msg.error.code;
        err.data = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // Case 2: Server -> Client request (requires our response, e.g., approval or dynamic tool call)
    if (hasId && hasMethod) {
      this.emit("serverRequest", {
        id: msg.id,
        method: msg.method,
        params: msg.params ?? {},
      });
      return;
    }

    // Case 3: Server -> Client notification
    if (hasMethod) {
      this.emit("notification", {
        method: msg.method,
        params: msg.params ?? {},
        emittedAtMs: msg.emittedAtMs ?? Date.now(),
      });
    }
  }

  async request(method, params = {}, timeoutMs = 30000) {
    await this.ensureConnected();
    return this._sendRawRequest(method, params, timeoutMs);
  }

  async notify(method, params = {}) {
    await this.ensureConnected();
    this._sendRawMessage({ method, params });
  }

  respondServerRequest(id, result) {
    this._sendRawMessage({ id, result });
  }

  failServerRequest(id, code = -32000, message = "Supervisor declined request") {
    this._sendRawMessage({ id, error: { code, message } });
  }

  close() {
    this._rejectAllPending(new Error("CodexAppServerClient closed"));
    this._cleanupTransport(true);
  }
}
