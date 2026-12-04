import { fileURLToPath } from "node:url";
import type { Readable, Writable } from "node:stream";
import { serveMcpTools } from "../mcp/stdio-server.js";
import { VAULT_TOOLS, callVaultTool } from "./tools.js";
import type { VaultReader } from "./vault-reader.js";

/** MCP server name Cravat registers the vault tools under; the Copilot CLI exposes them as `monocle_vault-<tool>`. */
export const VAULT_MCP_SERVER_NAME = "monocle_vault";

/**
 * Built stdio entry point (`node <entry> --vault <root> [--exclude <path>]…`). Resolved against the package's
 * `dist` so it also works when this module is loaded from source (tests); requires a build.
 */
export const VAULT_MCP_STDIO_ENTRY = fileURLToPath(new URL("../../dist/vault-tools/mcp-stdio.js", import.meta.url));

/**
 * Serves the read-only vault tools over MCP's stdio transport (newline-delimited JSON-RPC 2.0). Resolves when
 * `input` ends.
 */
export function serveVaultTools(reader: VaultReader, input: Readable, output: Writable): Promise<void> {
  return serveMcpTools(
    {
      name: VAULT_MCP_SERVER_NAME,
      instructions: "Read-only access to the user's Obsidian vault. Tools cannot modify notes.",
      tools: VAULT_TOOLS,
      call: (name, args) => callVaultTool(reader, name, args),
    },
    input,
    output,
  );
}