import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import net from "node:net";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export const OPCODE = {
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
};

/**
 * Encode an RFC 6455 masked client WebSocket frame.
 */
export function encodeClientFrame(opcode, payloadBuffer, fin = true) {
  const payload = Buffer.isBuffer(payloadBuffer)
    ? payloadBuffer
    : Buffer.from(payloadBuffer ?? "");
  const len = payload.length;
  const firstByte = (fin ? 0x80 : 0x00) | (opcode & 0x0f);

  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = firstByte;
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = firstByte;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = firstByte;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  const mask = crypto.randomBytes(4);
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) {
    masked[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, mask, masked]);
}

/**
 * Encode an unmasked server WebSocket frame (useful for tests).
 */
export function encodeServerFrame(opcode, payloadBuffer, fin = true) {
  const payload = Buffer.isBuffer(payloadBuffer)
    ? payloadBuffer
    : Buffer.from(payloadBuffer ?? "");
  const len = payload.length;
  const firstByte = (fin ? 0x80 : 0x00) | (opcode & 0x0f);

  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = firstByte;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = firstByte;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = firstByte;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

/**
 * Try to parse one WebSocket frame from a buffer.
 * Returns { frame, rest } or null if incomplete.
 */
export function tryDecodeFrame(buffer) {
  if (buffer.length < 2) return null;

  const b0 = buffer[0];
  const b1 = buffer[1];
  const fin = (b0 & 0x80) !== 0;
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let len = b1 & 0x7f;
  let offset = 2;

  if (len === 126) {
    if (buffer.length < 4) return null;
    len = buffer.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (buffer.length < 10) return null;
    const bigLen = buffer.readBigUInt64BE(2);
    if (bigLen > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`WebSocket frame too large: ${bigLen}`);
    }
    len = Number(bigLen);
    offset = 10;
  }

  let maskKey = null;
  if (masked) {
    if (buffer.length < offset + 4) return null;
    maskKey = buffer.subarray(offset, offset + 4);
    offset += 4;
  }

  if (buffer.length < offset + len) return null;

  let payload = buffer.subarray(offset, offset + len);
  if (masked && maskKey) {
    const unmasked = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i += 1) {
      unmasked[i] = payload[i] ^ maskKey[i & 3];
    }
    payload = unmasked;
  } else {
    payload = Buffer.from(payload);
  }

  return {
    frame: { fin, opcode, payload },
    rest: buffer.subarray(offset + len),
  };
}

/**
 * Compute expected Sec-WebSocket-Accept value.
 */
export function computeAcceptKey(secWebSocketKey) {
  return crypto
    .createHash("sha1")
    .update(secWebSocketKey + WS_GUID)
    .digest("base64");
}

/**
 * Minimal, RFC 6455 compliant WebSocket client over a Unix Domain Socket.
 */
export class UnixWebSocket extends EventEmitter {
  constructor(socketPath, options = {}) {
    super();
    this.socketPath = socketPath;
    this.requestPath = options.requestPath || "/";
    this.connectTimeoutMs = options.connectTimeoutMs ?? 10000;
    this.socket = null;
    this.upgraded = false;
    this.closed = false;
    this.closing = false;
    this.buffer = Buffer.alloc(0);
    this.expectedAccept = "";
    this.fragmentOpcode = null;
    this.fragmentChunks = [];
  }

  connect() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (err) reject(err);
        else resolve(this);
      };

      const timer = setTimeout(() => {
        const err = new Error(
          `Timed out connecting to Unix WebSocket: ${this.socketPath}`,
        );
        this.destroy();
        done(err);
      }, this.connectTimeoutMs);

      const wsKey = crypto.randomBytes(16).toString("base64");
      this.expectedAccept = computeAcceptKey(wsKey);

      this.socket = net.connect(this.socketPath);

      this.socket.once("connect", () => {
        const handshake = [
          `GET ${this.requestPath} HTTP/1.1`,
          "Host: localhost",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${wsKey}`,
          "Sec-WebSocket-Version: 13",
          "",
          "",
        ].join("\r\n");
        this.socket.write(handshake);
      });

      this.socket.on("data", (chunk) => {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        if (!this.upgraded) {
          const headerEnd = this.buffer.indexOf("\r\n\r\n");
          if (headerEnd === -1) return;

          const headerBlock = this.buffer.subarray(0, headerEnd).toString("utf8");
          this.buffer = this.buffer.subarray(headerEnd + 4);

          const lines = headerBlock.split("\r\n");
          const statusLine = lines[0] || "";
          if (!statusLine.includes("101")) {
            const err = new Error(
              `WebSocket upgrade rejected (${statusLine}) on ${this.socketPath}`,
            );
            this.destroy();
            done(err);
            return;
          }

          const headers = new Map();
          for (let i = 1; i < lines.length; i += 1) {
            const colon = lines[i].indexOf(":");
            if (colon !== -1) {
              const k = lines[i].slice(0, colon).trim().toLowerCase();
              const v = lines[i].slice(colon + 1).trim();
              headers.set(k, v);
            }
          }

          const accept = headers.get("sec-websocket-accept");
          if (accept !== this.expectedAccept) {
            const err = new Error(
              `WebSocket Sec-WebSocket-Accept mismatch on ${this.socketPath}`,
            );
            this.destroy();
            done(err);
            return;
          }

          this.upgraded = true;
          this.emit("open", headers);
          done(null);
        }

        this._drainFrames();
      });

      this.socket.on("error", (err) => {
        if (!settled) {
          done(err);
        } else {
          this.emit("error", err);
        }
      });

      this.socket.on("close", (hadError) => {
        const wasClosed = this.closed;
        this.closed = true;
        if (!settled) {
          done(new Error(`Unix socket closed before WebSocket handshake completed`));
        }
        if (!wasClosed) {
          this.emit("close", { hadError });
        }
      });
    });
  }

  _drainFrames() {
    while (this.buffer.length >= 2 && !this.closed) {
      let decoded;
      try {
        decoded = tryDecodeFrame(this.buffer);
      } catch (err) {
        this.emit("error", err);
        this.destroy();
        return;
      }
      if (!decoded) break;
      this.buffer = decoded.rest;
      this._handleFrame(decoded.frame);
    }
  }

  _handleFrame({ fin, opcode, payload }) {
    // Control frames may be interleaved between fragments.
    if (opcode === OPCODE.PING) {
      if (this.isOpen()) {
        this.socket.write(encodeClientFrame(OPCODE.PONG, payload));
      }
      return;
    }

    if (opcode === OPCODE.PONG) {
      this.emit("pong", payload);
      return;
    }

    if (opcode === OPCODE.CLOSE) {
      if (!this.closing && this.socket && !this.socket.destroyed) {
        this.closing = true;
        try {
          this.socket.write(encodeClientFrame(OPCODE.CLOSE, payload.subarray(0, 2)));
        } catch {
          // Ignore write errors during remote close.
        }
      }
      this.socket?.end();
      return;
    }

    if (opcode === OPCODE.TEXT || opcode === OPCODE.BINARY) {
      if (fin) {
        this._emitMessage(opcode, payload);
      } else {
        this.fragmentOpcode = opcode;
        this.fragmentChunks = [payload];
      }
      return;
    }

    if (opcode === OPCODE.CONTINUATION) {
      if (this.fragmentOpcode === null) {
        this.emit("error", new Error("Unexpected WebSocket continuation frame"));
        return;
      }
      this.fragmentChunks.push(payload);
      if (fin) {
        const combined = Buffer.concat(this.fragmentChunks);
        const origOpcode = this.fragmentOpcode;
        this.fragmentOpcode = null;
        this.fragmentChunks = [];
        this._emitMessage(origOpcode, combined);
      }
    }
  }

  _emitMessage(opcode, payload) {
    if (opcode === OPCODE.TEXT) {
      this.emit("message", payload.toString("utf8"));
    } else {
      this.emit("binary", payload);
    }
  }

  isOpen() {
    return Boolean(
      this.upgraded &&
        !this.closed &&
        !this.closing &&
        this.socket &&
        !this.socket.destroyed,
    );
  }

  send(text) {
    if (!this.isOpen()) {
      throw new Error("UnixWebSocket is not open");
    }
    const buf = Buffer.from(text, "utf8");
    this.socket.write(encodeClientFrame(OPCODE.TEXT, buf));
  }

  ping(payload = Buffer.alloc(0)) {
    if (!this.isOpen()) return;
    this.socket.write(encodeClientFrame(OPCODE.PING, payload));
  }

  close(code = 1000, reason = "") {
    if (this.closed || this.closing) return;
    this.closing = true;
    try {
      const reasonBuf = Buffer.from(reason, "utf8");
      const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      if (this.socket && !this.socket.destroyed) {
        this.socket.write(encodeClientFrame(OPCODE.CLOSE, payload));
        this.socket.end();
      }
    } catch {
      this.destroy();
    }
  }

  destroy() {
    this.closed = true;
    this.closing = true;
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy();
    }
  }
}
