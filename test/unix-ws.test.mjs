import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  OPCODE,
  UnixWebSocket,
  computeAcceptKey,
  encodeServerFrame,
  tryDecodeFrame,
} from "../server/unix-ws.mjs";

let sockSeq = 0;

function createTestWsUnixServer(onConnection) {
  const id = `cws-${process.pid}-${++sockSeq}`;
  const sockPath = process.platform === "win32" ? `\\\\.\\pipe\\${id}` : `/tmp/${id}.sock`;
  if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath);

  const server = net.createServer((socket) => {
    let upgraded = false;
    let buf = Buffer.alloc(0);

    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        const headerStr = buf.subarray(0, idx).toString("utf8");
        buf = buf.subarray(idx + 4);

        const match = headerStr.match(/Sec-WebSocket-Key:\s*(\S+)/i);
        const key = match ? match[1] : "";
        const accept = computeAcceptKey(key);
        socket.write(
          [
            "HTTP/1.1 101 Switching Protocols",
            "Upgrade: websocket",
            "Connection: Upgrade",
            `Sec-WebSocket-Accept: ${accept}`,
            "",
            "",
          ].join("\r\n"),
        );
        upgraded = true;
        onConnection(socket);
      }

      while (buf.length >= 2) {
        const decoded = tryDecodeFrame(buf);
        if (!decoded) break;
        buf = decoded.rest;
        socket.emit("wsFrame", decoded.frame);
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(sockPath, () => {
      resolve({
        sockPath,
        close: () =>
          new Promise((res) => {
            server.close(() => {
              try {
                if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath);
              } catch {
                // ignore
              }
              res();
            });
          }),
      });
    });
  });
}

describe("UnixWebSocket (RFC 6455 over Unix Domain Socket)", () => {
  it("handles small, medium (16-bit), and large (64-bit >64KB) text frames", async () => {
    const srv = await createTestWsUnixServer((sock) => {
      sock.on("wsFrame", (frame) => {
        if (frame.opcode === OPCODE.TEXT) {
          sock.write(encodeServerFrame(OPCODE.TEXT, frame.payload));
        }
      });
    });

    const ws = new UnixWebSocket(srv.sockPath);
    try {
      await ws.connect();
      assert.equal(ws.isOpen(), true);

      for (const payload of [
        "hello-world",
        "m".repeat(5000),
        "L".repeat(70000),
      ]) {
        const received = await new Promise((resolve) => {
          ws.once("message", resolve);
          ws.send(payload);
        });
        assert.equal(received.length, payload.length);
        assert.equal(received, payload);
      }
    } finally {
      ws.close();
      await srv.close();
    }
  });

  it("reassembles fragmented frames even with interleaved PING control frames", async () => {
    let pongPayload = null;
    const srv = await createTestWsUnixServer((sock) => {
      sock.on("wsFrame", (frame) => {
        if (frame.opcode === OPCODE.PONG) {
          pongPayload = frame.payload.toString("utf8");
        }
      });

      // Send fragment 1 (FIN=0), then interleaved PING, then fragment 2 (FIN=1)
      sock.write(encodeServerFrame(OPCODE.TEXT, Buffer.from('{"part":'), false));
      sock.write(encodeServerFrame(OPCODE.PING, Buffer.from("hb-1"), true));
      sock.write(
        encodeServerFrame(OPCODE.CONTINUATION, Buffer.from('"complete"}'), true),
      );
    });

    const ws = new UnixWebSocket(srv.sockPath);
    try {
      const msgPromise = new Promise((resolve) => ws.once("message", resolve));
      await ws.connect();
      const msg = await msgPromise;
      assert.equal(msg, '{"part":"complete"}');

      // Wait briefly for server to observe PONG
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(pongPayload, "hb-1");
    } finally {
      ws.close();
      await srv.close();
    }
  });
});
