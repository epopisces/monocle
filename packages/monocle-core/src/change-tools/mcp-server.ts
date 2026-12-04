import { fileURLToPath } from "node:url";
import type { Readable, Writable } from "node:stream";
import {
  CHANGES_PATH,
  EXECUTION_TOKEN_HEADER,
  type ChangeDecisionResponse,
  type ProposeChangeRequest,
} from "@monocle/contracts";
import { serveMcpTools, type McpToolResult } from "../mcp/stdio-server.js";

/** MCP server name for the agent's write-proposal tools, kept apart from the read-only `monocle_vault`. */
export const CHANGE_MCP_SERVER_NAME = "monocle_changes";
export const CHANGE_TOOL_NAMES = ["propose_change"] as const;
/** Environment variable carrying the per-execution token the companion requires on proposals. */
export const EXECUTION_TOKEN_ENV = "MONOCLE_EXECUTION_TOKEN";

/** Built stdio entry point (`node <entry> --companion <url>`, token in {@link EXECUTION_TOKEN_ENV}); requires a build. */
export const CHANGE_MCP_STDIO_ENTRY = fileURLToPath(new URL("../../dist/change-tools/mcp-stdio.js", import.meta.url));

export const CHANGE_TOOLS = [
  {
    name: "propose_change",
    description:
      "Propose creating, modifying or deleting one note in the user's Obsidian vault. Monocle validates it: low-risk changes " +
      "(new notes, appends) are applied immediately; deletions and rewrites of existing text wait for the user's review. " +
      "`content` is the complete new note text, including frontmatter with a unique `id` for new notes. Read the note first " +
      "when modifying it.",
    inputSchema: {
      type: "object",
      properties: {
        operation: { type: "string", enum: ["create", "modify", "delete"] },
        path: { type: "string", description: "Vault-relative note path, e.g. `folder/Note.md`" },
        content: { type: "string", description: "Complete proposed note text (create, modify)" },
        summary: { type: "string", description: "One line explaining the change to the user" },
        risk: { type: "string", enum: ["low", "high"], description: "Set `high` to ask for review even if policy would auto-apply" },
      },
      required: ["operation", "path"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
] as const;

const text = (t: string, isError = false): McpToolResult => ({ content: [{ type: "text", text: t }], ...(isError && { isError }) });

function describe(decision: ChangeDecisionResponse): McpToolResult {
  const { change, outcome, reasons } = decision;
  const why = reasons.length ? ` (${reasons.join("; ")})` : "";
  switch (outcome) {
    case "applied":
      return text(`applied: ${change.path} [change ${change.id}]`);
    case "pending":
      return text(`pending review: ${change.path} [change ${change.id}] needs the user's approval${why}`);
    default:
      return text(`${outcome}: ${change.path} [change ${change.id}]${why}`, true);
  }
}

/** Serves `propose_change` over MCP stdio, forwarding each proposal to the companion that launched this server. */
export function serveChangeTools(companionUrl: string, token: string, input: Readable, output: Writable): Promise<void> {
  return serveMcpTools(
    {
      name: CHANGE_MCP_SERVER_NAME,
      instructions: "Proposes managed changes to the user's Obsidian vault. Every change is validated; risky ones need the user's approval.",
      tools: CHANGE_TOOLS,
      async call(name, args) {
        if (name !== "propose_change") return text(`unknown tool: ${name}`, true);
        const body: Partial<ProposeChangeRequest> = args;
        const res = await fetch(new URL(CHANGES_PATH, companionUrl), {
          method: "POST",
          headers: { "content-type": "application/json", [EXECUTION_TOKEN_HEADER]: token },
          body: JSON.stringify(body),
        });
        const json = (await res.json()) as ChangeDecisionResponse | { error?: { code?: string; message?: string } | string };
        if ("change" in json) return describe(json);
        const error = typeof json.error === "object" ? json.error : { code: "error", message: json.error };
        return text(`${error?.code ?? "error"}: ${error?.message ?? `HTTP ${res.status}`}`, true);
      },
    },
    input,
    output,
  );
}
