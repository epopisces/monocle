import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

export interface McpToolResult {
  readonly content: { type: "text"; text: string }[];
  readonly isError?: boolean;
}

export interface McpServerDefinition {
  readonly name: string;
  readonly instructions: string;
  readonly tools: readonly unknown[];
  call(name: string, args: Record<string, unknown>): McpToolResult | Promise<McpToolResult>;
}

const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

/**
 * Serves MCP tools over the stdio transport (newline-delimited JSON-RPC 2.0), handling one request at a time.
 * Resolves when `input` ends.
 */
export async function serveMcpTools(server: McpServerDefinition, input: Readable, output: Writable): Promise<void> {
  const send = (msg: unknown) => output.write(`${JSON.stringify(msg)}\n`);
  const reply = (id: JsonRpcMessage["id"], result: unknown) => send({ jsonrpc: "2.0", id, result });
  const error = (id: JsonRpcMessage["id"], code: number, message: string) => send({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(line) as JsonRpcMessage;
    } catch {
      error(null, -32700, "parse error");
      continue;
    }
    const isRequest = msg.id !== undefined && msg.id !== null;
    switch (msg.method) {
      case "initialize": {
        const requested = msg.params?.protocolVersion;
        reply(msg.id, {
          protocolVersion: typeof requested === "string" && SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: server.name, version: "0.1.0" },
          instructions: server.instructions,
        });
        break;
      }
      case "ping":
        reply(msg.id, {});
        break;
      case "tools/list":
        reply(msg.id, { tools: server.tools });
        break;
      case "tools/call": {
        const name = msg.params?.name;
        const args = msg.params?.arguments;
        if (typeof name !== "string") {
          error(msg.id, -32602, "tools/call requires a tool name");
          break;
        }
        try {
          reply(msg.id, await server.call(name, typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {}));
        } catch (err) {
          reply(msg.id, { content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true });
        }
        break;
      }
      default:
        if (isRequest) error(msg.id, -32601, `method not found: ${msg.method}`);
    }
  }
}
