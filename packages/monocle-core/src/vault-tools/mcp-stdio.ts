#!/usr/bin/env node
/**
 * Read-only Monocle vault tools as an MCP stdio server, spawned per execution by the agent runtime.
 * Usage: node mcp-stdio.js --vault <root> [--exclude <vault-relative note or folder>]… [--companion <url>]
 * With --companion (and MONOCLE_EXECUTION_TOKEN), `search_notes` is ranked by the companion's index.
 */
import { parseArgs } from "node:util";
import { EXECUTION_TOKEN_ENV } from "../change-tools/mcp-server.js";
import { companionVaultSearch, serveVaultTools } from "./mcp-server.js";
import { VaultReader } from "./vault-reader.js";

const { values } = parseArgs({
  options: { vault: { type: "string" }, exclude: { type: "string", multiple: true }, companion: { type: "string" } },
  strict: true,
});

if (!values.vault) {
  process.stderr.write("monocle vault MCP server: --vault <root> is required\n");
  process.exit(2);
}

const reader = new VaultReader({ vaultRoot: values.vault, exclude: values.exclude ?? [] });
const token = process.env[EXECUTION_TOKEN_ENV];
const search = values.companion && token ? companionVaultSearch(values.companion, token) : undefined;
await serveVaultTools(reader, process.stdin, process.stdout, search);
