import readline from 'node:readline';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

/**
 * Zero-dependency MCP Stdio Server (JSON-RPC 2.0 over newline-delimited stdin/stdout).
 * Supports _meta forwarding, AbortController cancellation via notifications/cancelled,
 * non-blocking ping during active tool calls, and lifecycle hooks.
 */
export class StdioMcpServer {
  constructor({ name, version = '1.0.0', instructions = '', onInitialize = null, onToolCall = null }) {
    this.serverInfo = { name, version };
    this.instructions = instructions;
    this.onInitialize = typeof onInitialize === 'function' ? onInitialize : null;
    this.onToolCall = typeof onToolCall === 'function' ? onToolCall : null;
    this.tools = new Map();
    this.inFlight = new Map();
    this.initialized = false;
  }

  registerTool(definition, handler) {
    if (!definition?.name) throw new Error('Tool definition requires a name');
    this.tools.set(definition.name, { definition, handler });
  }

  _send(message) {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  }

  _sendResult(id, result) {
    this._send({ jsonrpc: '2.0', id, result });
  }

  _sendError(id, code, message, data = undefined) {
    const error = { code, message };
    if (data !== undefined) error.data = data;
    this._send({ jsonrpc: '2.0', id, error });
  }

  async handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    try {
      if (method === 'initialize') {
        const requested = params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        this.initialized = true;
        if (this.onInitialize) {
          try {
            await this.onInitialize(params || {});
          } catch {
            // best-effort hook
          }
        }
        const result = {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: this.serverInfo,
        };
        if (this.instructions) result.instructions = this.instructions;
        if (!isNotification) this._sendResult(id, result);
        return;
      }

      if (method === 'notifications/initialized') return;

      if (method === 'notifications/cancelled') {
        const reqId = params?.requestId;
        const controller = this.inFlight.get(reqId);
        if (controller) {
          controller.abort();
          this.inFlight.delete(reqId);
        }
        return;
      }

      if (method === 'ping') {
        if (!isNotification) this._sendResult(id, {});
        return;
      }

      if (method === 'tools/list') {
        const tools = Array.from(this.tools.values()).map((t) => t.definition);
        if (!isNotification) this._sendResult(id, { tools });
        return;
      }

      if (method === 'tools/call') {
        const toolName = params?.name;
        const toolArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        const entry = this.tools.get(toolName);
        if (!entry) {
          if (!isNotification) this._sendError(id, -32602, `Unknown tool: ${toolName}`);
          return;
        }

        const controller = new AbortController();
        if (!isNotification) this.inFlight.set(id, controller);

        try {
          const context = {
            meta: params?._meta && typeof params._meta === 'object' ? params._meta : {},
            toolName,
            signal: controller.signal,
          };
          if (this.onToolCall) {
            try {
              await this.onToolCall(context);
            } catch {
              // best-effort hook
            }
          }
          const payload = await entry.handler(toolArgs, context);
          if (controller.signal.aborted) return; // Suppress reply to cancelled request

          const isError = payload && typeof payload === 'object' && payload.ok === false;
          const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
          if (!isNotification) {
            const response = {
              content: [{ type: 'text', text }],
              isError: Boolean(isError),
            };
            if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
              response.structuredContent = payload;
            }
            this._sendResult(id, response);
          }
        } catch (err) {
          if (controller.signal.aborted) return;
          if (!isNotification) {
            const errPayload = {
              ok: false,
              error: err?.message || String(err),
              error_type: err?.name || 'Error',
            };
            this._sendResult(id, {
              content: [{ type: 'text', text: JSON.stringify(errPayload, null, 2) }],
              structuredContent: errPayload,
              isError: true,
            });
          }
        } finally {
          if (!isNotification) this.inFlight.delete(id);
        }
        return;
      }

      if (!isNotification) {
        this._sendError(id, -32601, `Method not found: ${method}`);
      }
    } catch (err) {
      if (!isNotification) {
        this._sendError(id, -32603, err?.message || 'Internal error');
      }
    }
  }

  start() {
    process.stdin.setEncoding('utf8');
    const rl = readline.createInterface({
      input: process.stdin,
      crlfDelay: Infinity,
      terminal: false,
    });

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        this._sendError(null, -32700, `Parse error: ${err.message}`);
        return;
      }
      this.handleMessage(parsed).catch((err) => {
        process.stderr.write(`[tri-agent-bridge] unhandled error: ${err?.stack || err}\n`);
      });
    });

    rl.on('close', () => {
      process.exit(0);
    });
  }
}
