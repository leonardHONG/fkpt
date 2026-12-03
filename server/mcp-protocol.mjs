/**
 * Zero-dependency MCP (Model Context Protocol) JSON-RPC 2.0 server over stdio.
 * Supports tools (including structuredContent and MCP App _meta) and resources (ui://).
 * Strictly writes protocol JSON lines to stdout and diagnostics to stderr.
 */
export class McpStdioServer {
  constructor({
    serverInfo,
    tools,
    resources = [],
    onCallTool,
    onReadResource = null,
    stdin = process.stdin,
    stdout = process.stdout,
  }) {
    this.serverInfo = serverInfo;
    this.tools = tools;
    this.resources = resources;
    this.onCallTool = onCallTool;
    this.onReadResource = onReadResource;
    this.stdin = stdin;
    this.stdout = stdout;
    this.buffer = "";
    this.started = false;
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk) => {
      this.buffer += chunk;
      let idx;
      while ((idx = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (line) {
          this._handleLine(line).catch((err) => {
            process.stderr.write(
              `[codex-supervisor] unhandled MCP error: ${err?.stack || err}\n`,
            );
          });
        }
      }
    });
  }

  _write(msg) {
    this.stdout.write(JSON.stringify(msg) + "\n");
  }

  _sendResult(id, result) {
    this._write({ jsonrpc: "2.0", id, result });
  }

  _sendError(id, code, message, data) {
    const error = { code, message };
    if (data !== undefined) error.data = data;
    this._write({ jsonrpc: "2.0", id, error });
  }

  async _handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      this._sendError(null, -32700, "Parse error");
      return;
    }

    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    if (!method || typeof method !== "string") {
      if (!isNotification) {
        this._sendError(id, -32600, "Invalid Request: missing method");
      }
      return;
    }

    // Notifications (no response expected)
    if (isNotification) {
      if (
        method === "notifications/initialized" ||
        method === "notifications/cancelled"
      ) {
        return;
      }
      return;
    }

    try {
      switch (method) {
        case "initialize": {
          const requestedVersion = params?.protocolVersion || "2025-03-26";
          const capabilities = {
            tools: { listChanged: false },
          };
          if (this.resources.length > 0 || this.onReadResource) {
            capabilities.resources = { listChanged: false };
          }
          this._sendResult(id, {
            protocolVersion: requestedVersion,
            capabilities,
            serverInfo: this.serverInfo,
          });
          return;
        }

        case "ping": {
          this._sendResult(id, {});
          return;
        }

        case "tools/list": {
          this._sendResult(id, { tools: this.tools });
          return;
        }

        case "resources/list": {
          this._sendResult(id, { resources: this.resources });
          return;
        }

        case "resources/read": {
          const uri = params?.uri;
          if (!uri || typeof uri !== "string") {
            this._sendError(id, -32602, "Missing resource uri");
            return;
          }
          if (!this.onReadResource) {
            this._sendError(id, -32002, `Resource not found: ${uri}`);
            return;
          }
          try {
            const content = await this.onReadResource(uri);
            if (!content) {
              this._sendError(id, -32002, `Resource not found: ${uri}`);
              return;
            }
            const contents = Array.isArray(content) ? content : [content];
            this._sendResult(id, { contents });
          } catch (err) {
            this._sendError(
              id,
              -32002,
              err?.message || `Failed to read resource: ${uri}`,
            );
          }
          return;
        }

        case "prompts/list": {
          this._sendResult(id, { prompts: [] });
          return;
        }

        case "tools/call": {
          const toolName = params?.name;
          const toolArgs = params?.arguments ?? {};
          if (!toolName) {
            this._sendError(id, -32602, "Missing tool name");
            return;
          }
          try {
            const output = await this.onCallTool(toolName, toolArgs);
            if (output && typeof output === "object" && output.__mcpResult) {
              const res = {
                content: output.content || [
                  {
                    type: "text",
                    text:
                      typeof output.text === "string"
                        ? output.text
                        : JSON.stringify(output.structuredContent ?? {}, null, 2),
                  },
                ],
                isError: Boolean(output.isError),
              };
              if (output.structuredContent !== undefined) {
                res.structuredContent = output.structuredContent;
              }
              this._sendResult(id, res);
            } else {
              this._sendResult(id, {
                content: [
                  {
                    type: "text",
                    text:
                      typeof output === "string"
                        ? output
                        : JSON.stringify(output, null, 2),
                  },
                ],
                isError: false,
              });
            }
          } catch (err) {
            this._sendResult(id, {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    {
                      error: err?.message || String(err),
                      code: err?.code ?? null,
                    },
                    null,
                    2,
                  ),
                },
              ],
              isError: true,
            });
          }
          return;
        }

        default: {
          this._sendError(id, -32601, `Method not found: ${method}`);
        }
      }
    } catch (err) {
      this._sendError(id, -32603, err?.message || "Internal server error");
    }
  }
}
