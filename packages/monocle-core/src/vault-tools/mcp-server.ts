import { fileURLToPath } from "node:url";
import type { Readable, Writable } from "node:stream";
import { serveMcpTools } from "../mcp/stdio-server.js";
import { EXECUTION_TOKEN_HEADER, VAULT_SEARCH_PATH, type VaultSearchRequest, type VaultSearchResponse } from "@monocle/contracts";
import { VAULT_TOOLS, callVaultTool, type VaultSearch } from "./tools.js";
import type { VaultReader } from "./vault-reader.js";

/** MCP server name Cravat registers the vault tools under; the Copilot CLI exposes them as `monocle_vault-<tool>`. */
export const VAULT_MCP_SERVER_NAME = "monocle_vault";

/**
 * Built stdio entry point (`node <entry> --vault <root> [--exclude <path>]… [--companion <url>]`, with the execution
 * token in `MONOCLE_EXECUTION_TOKEN` when `--companion` is given). Resolved against the package's
 * `dist` so it also works when this module is loaded from source (tests); requires a build.
 */
export const VAULT_MCP_STDIO_ENTRY = fileURLToPath(new URL("../../dist/vault-tools/mcp-stdio.js", import.meta.url));

/**
 * Serves the read-only vault tools over MCP's stdio transport (newline-delimited JSON-RPC 2.0). Resolves when
 * `input` ends.
 */
export function serveVaultTools(reader: VaultReader, input: Readable, output: Writable, search?: VaultSearch): Promise<void> {
  return serveMcpTools(
    {
      name: VAULT_MCP_SERVER_NAME,
      instructions: "Read-only access to the user's Obsidian vault. Tools cannot modify notes.",
      tools: VAULT_TOOLS,
      call: (name, args) => callVaultTool(reader, name, args, search),
    },
    input,
    output,
  );
}

/** Ranked search through the companion that launched this server ({@link VAULT_SEARCH_PATH}). */
export function companionVaultSearch(companionUrl: string, token: string): VaultSearch {
  return async (query, limit) => {
    const res = await fetch(new URL(VAULT_SEARCH_PATH, companionUrl), {
      method: "POST",
      headers: { "content-type": "application/json", [EXECUTION_TOKEN_HEADER]: token },
      body: JSON.stringify({ query, limit } satisfies VaultSearchRequest),
    });
    if (!res.ok) throw new Error(`companion search failed: HTTP ${res.status}`);
    return ((await res.json()) as VaultSearchResponse).hits;
  };
}
