#!/usr/bin/env node
/**
 * Monocle write-proposal tools as an MCP stdio server, spawned per execution by the agent runtime.
 * Usage: MONOCLE_EXECUTION_TOKEN=<token> node mcp-stdio.js --companion <url>
 */
import { parseArgs } from "node:util";
import { EXECUTION_TOKEN_ENV, serveChangeTools } from "./mcp-server.js";

const { values } = parseArgs({ options: { companion: { type: "string" } }, strict: true });
const token = process.env[EXECUTION_TOKEN_ENV];

if (!values.companion || !token) {
  process.stderr.write(`monocle change MCP server: --companion <url> and ${EXECUTION_TOKEN_ENV} are required\n`);
  process.exit(2);
}

await serveChangeTools(values.companion, token, process.stdin, process.stdout);
