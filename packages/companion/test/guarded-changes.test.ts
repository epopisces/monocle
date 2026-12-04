import { authorizedFetch } from "./support/auth.js";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  CHANGES_PATH,
  EXECUTIONS_PATH,
  changeApplyPath,
  changeRejectPath,
  changeSetPath,
  type ChangeDecisionResponse,
  type ChangeSet,
  type ChangeSetListResponse,
} from "@monocle/contracts";
import { startCompanion, type RunningCompanion } from "@monocle/companion";
import { openIndexService, type IndexService } from "@monocle/core";
import type { ExecutionToolset, ProviderAdapter } from "@monocle/cravat";
import { McpTestClient } from "../../monocle-core/test/support/mcp-client.js";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
let work: string;
let vault: string;
let index: IndexService;
let running: RunningCompanion | undefined;
const fetch = authorizedFetch(() => running);

beforeAll(() => {
  // The agent's change tool runs as the built Monocle change MCP server.
  execFileSync(process.execPath, [join(repoRoot, "node_modules", "typescript", "bin", "tsc"), "-b", "packages/monocle-core"], {
    cwd: repoRoot,
    stdio: "inherit",
  });
}, 60_000);

function freshVault(): void {
  work = mkdtempSync(join(tmpdir(), "monocle-guarded-"));
  vault = join(work, "vault");
  cpSync(join(repoRoot, "fixtures", "vault"), vault, { recursive: true });
  index = openIndexService({ vaultRoot: vault, stateDir: join(work, "state"), excludeFolders: ["templates"] });
  index.reconcile();
}
afterEach(async () => {
  await running?.close();
  running = undefined;
  index.close();
  rmSync(work, { recursive: true, force: true });
});

const note = (id: string, title: string) => `---\nid: ${id}\ntitle: ${title}\n---\n# ${title}\n`;

/** Stands in for the agent: launches the offered change server and calls `propose_change` for each argument set. */
function proposingAgent(calls: Record<string, unknown>[]): ProviderAdapter & { results: string[]; offered: string[] } {
  const results: string[] = [];
  const offered: string[] = [];
  return {
    id: "proposer",
    results,
    offered,
    async *run(_request, _signal, options) {
      const tools: ExecutionToolset | undefined = options?.tools;
      offered.push(...(tools?.mcpServers.map((s) => s.name) ?? []));
      const server = tools?.mcpServers.find((s) => s.name === "monocle_changes");
      if (!server) return void (yield { type: "delta", text: "no change tools" });
      const client = new McpTestClient(server.command, server.args, server.env);
      try {
        await client.initialize();
        for (const args of calls) {
          const result = await client.call("propose_change", args);
          results.push(`${result.isError ? "error: " : ""}${result.content[0]!.text}`);
        }
      } finally {
        client.close();
      }
      yield { type: "delta", text: "done" };
    },
  };
}

async function post<T>(path: string, body: unknown = {}, headers: Record<string, string> = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(new URL(path, running!.url), {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as T };
}
const get = async <T>(path: string): Promise<T> => (await (await fetch(new URL(path, running!.url))).json()) as T;

async function runExecution(): Promise<string> {
  const res = await fetch(new URL(EXECUTIONS_PATH, running!.url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: "tidy my notes" }),
  });
  const events = (await res.text()).split("\n").filter(Boolean).map((l) => JSON.parse(l) as { type: string; executionId?: string });
  return events[0]!.executionId!;
}

describe("guarded managed changes", () => {
  it("auto-applies the agent's low-risk change, holds the high-risk one, and applies or rejects on the user's decision", async () => {
    freshVault();
    const ada = readFileSync(join(vault, "people/Ada Example.md"), "utf8");
    const agent = proposingAgent([
      { operation: "create", path: "inbox/Harbor.md", content: note("fx-0100", "Harbor"), summary: "Capture harbor survey" },
      { operation: "modify", path: "people/Ada Example.md", content: note("fx-0001", "Ada rewritten") },
      { operation: "delete", path: "projects/Project Lantern.md" },
      { operation: "create", path: "inbox/Twin.md", content: note("fx-0001", "Twin") },
    ]);
    running = await startCompanion({ port: 0, adapter: agent, index, vault: { root: vault }, writes: {}, dataDir: join(work, "data") });

    const executionId = await runExecution();

    expect(agent.offered).toEqual(["monocle_vault", "monocle_changes"]);
    expect(agent.results[0]).toMatch(/^applied: inbox\/Harbor\.md/);
    expect(agent.results[1]).toMatch(/^pending review: people\/Ada Example\.md .*removes or rewrites existing text/);
    expect(agent.results[2]).toMatch(/^pending review: projects\/Project Lantern\.md .*deletes a note/);
    expect(agent.results[3]).toMatch(/^error: duplicate_id: .*fx-0001/);
    expect(readFileSync(join(vault, "inbox/Harbor.md"), "utf8")).toBe(note("fx-0100", "Harbor"));
    expect(readFileSync(join(vault, "people/Ada Example.md"), "utf8")).toBe(ada);

    const [summary] = (await get<ChangeSetListResponse>(`/v1/change-sets?executionId=${executionId}`)).changeSets;
    const set = await get<ChangeSet>(changeSetPath(summary!.id));
    expect(set.changes.map((c) => [c.path, c.risk, c.status])).toEqual([
      ["inbox/Harbor.md", "low", "applied"],
      ["people/Ada Example.md", "high", "pending"],
      ["projects/Project Lantern.md", "high", "pending"],
    ]);

    const approved = await post<ChangeDecisionResponse>(changeApplyPath(set.changes[1]!.id));
    const rejected = await post<ChangeDecisionResponse>(changeRejectPath(set.changes[2]!.id));
    const again = await post<{ error: { code: string } }>(changeApplyPath(set.changes[2]!.id));

    expect(approved).toMatchObject({ status: 200, body: { outcome: "applied", change: { status: "applied" } } });
    expect(rejected).toMatchObject({ status: 200, body: { outcome: "rejected" } });
    expect(again).toMatchObject({ status: 409, body: { error: { code: "invalid_change" } } });
    expect(readFileSync(join(vault, "people/Ada Example.md"), "utf8")).toBe(note("fx-0001", "Ada rewritten"));
    expect(existsSync(join(vault, "projects/Project Lantern.md"))).toBe(true);
    expect(index.noteIndex.findById("fx-0100").map((n) => n.path)).toEqual(["inbox/Harbor.md"]);
    expect(running.mutations.list({ executionId }).map((m) => [m.path, m.decision, m.actor])).toEqual([
      ["inbox/Harbor.md", "auto-applied", "agent"],
      ["people/Ada Example.md", "approved", "user"],
      ["projects/Project Lantern.md", "rejected", "user"],
    ]);
  }, 30_000);

  it("keeps mutation records across a companion restart", async () => {
    freshVault();
    const dataDir = join(work, "data");
    const agent = proposingAgent([{ operation: "create", path: "inbox/Harbor.md", content: note("fx-0100", "Harbor") }]);
    running = await startCompanion({ port: 0, adapter: agent, index, vault: { root: vault }, writes: {}, dataDir });
    const executionId = await runExecution();
    await running.close();
    running = await startCompanion({ port: 0, adapter: agent, index, vault: { root: vault }, writes: {}, dataDir });

    expect(running.mutations.list({ executionId }).map((m) => [m.path, m.decision])).toEqual([["inbox/Harbor.md", "auto-applied"]]);
  });

  it("re-issues a stale approved change as a new pending change in the same change set, and refuses an ambiguous one", async () => {
    freshVault();
    const path = "people/Ada Example.md";
    const ada = readFileSync(join(vault, path), "utf8");
    const agent = proposingAgent([{ operation: "modify", path, content: ada.replace("Synthetic person.", "Agent wording.") }]);
    running = await startCompanion({ port: 0, adapter: agent, index, vault: { root: vault }, writes: {} });
    const executionId = await runExecution();
    const [stale] = running.proposals.changeSetForExecution(executionId)!.changes;
    const edited = ada.replace("Synthetic person.", "User wording.");
    writeFileSync(join(vault, path), edited);

    const approved = await post<ChangeDecisionResponse>(changeApplyPath(stale!.id));

    expect(approved).toMatchObject({ status: 200, body: { outcome: "superseded", change: { status: "superseded" } } });
    const successor = approved.body.successor!;
    const set = await get<ChangeSet>(changeSetPath(stale!.changeSetId));
    expect(set.changes.map((c) => [c.id, c.status, c.predecessorId])).toEqual([
      [stale!.id, "superseded", undefined],
      [successor.id, "pending", stale!.id],
    ]);
    expect(await post(changeApplyPath(successor.id))).toMatchObject({ status: 409, body: { error: { code: "unresolved_conflict" } } });
    expect(readFileSync(join(vault, path), "utf8")).toBe(edited);
  }, 30_000);

  it("does not report a decision as successful when it could not be persisted", async () => {
    freshVault();
    const dataDir = join(work, "data");
    running = await startCompanion({ port: 0, adapter: proposingAgent([]), index, vault: { root: vault }, writes: {}, dataDir });
    const pending = running.proposals.propose({
      executionId: "exec-x",
      operation: "create",
      path: "inbox/Harbor.md",
      base: { content: null },
      patch: { format: "replace", content: note("fx-0100", "Harbor") },
      risk: "low",
    });
    await running.proposals.flush();
    rmSync(join(dataDir, "proposals"), { recursive: true, force: true });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    const rejected = await post<{ error: { code: string; message: string } }>(changeRejectPath(pending.id));

    expect(rejected).toMatchObject({ status: 500, body: { error: { code: "persistence_failed" } } });
    expect(rejected.body.error.message).toMatch(/could not persist change set/);
    await running.close().catch(() => {});
    running = undefined;
    errors.mockRestore();
  });

  it("revokes an execution's token even when its stream fails", async () => {
    freshVault();
    let token = "";
    const agent: ProviderAdapter = {
      id: "broken",
      async *run(_request, _signal, options) {
        token = options?.tools?.mcpServers.find((s) => s.name === "monocle_changes")?.env?.["MONOCLE_EXECUTION_TOKEN"] ?? "";
        // Not JSON-serializable: the companion's stream loop throws while writing it.
        yield { type: "delta", text: 1n as unknown as string };
      },
    };
    running = await startCompanion({ port: 0, adapter: agent, index, vault: { root: vault }, writes: {} });
    await fetch(new URL(EXECUTIONS_PATH, running.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "tidy my notes" }),
    }).then((r) => r.text()).catch(() => "");
    expect(token).not.toBe("");

    const body = { operation: "create", path: "inbox/Late.md", content: note("fx-0100", "Late") };
    expect((await post(CHANGES_PATH, body, { "x-monocle-execution-token": token })).status).toBe(401);
  });

  it("only accepts proposals carrying a live execution's token", async () => {
    freshVault();
    running = await startCompanion({ port: 0, adapter: proposingAgent([]), index, vault: { root: vault }, writes: {} });
    const body = { operation: "create", path: "inbox/Forged.md", content: note("fx-0100", "Forged") };

    expect((await post(CHANGES_PATH, body)).status).toBe(401);
    expect((await post(CHANGES_PATH, body, { "x-monocle-execution-token": "guess" })).status).toBe(401);
    expect(existsSync(join(vault, "inbox/Forged.md"))).toBe(false);
  });

  it("offers no change tools and refuses decisions unless writes are enabled", async () => {
    freshVault();
    const agent = proposingAgent([]);
    running = await startCompanion({ port: 0, adapter: agent, index, vault: { root: vault } });
    await runExecution();
    const pending = running.proposals.propose({
      executionId: "exec-x",
      operation: "create",
      path: "inbox/Harbor.md",
      base: { content: null },
      patch: { format: "replace", content: note("fx-0100", "Harbor") },
      risk: "low",
    });

    expect(agent.offered).toEqual(["monocle_vault"]);
    expect(await post(changeApplyPath(pending.id))).toMatchObject({ status: 403, body: { error: { code: "not_permitted" } } });
    expect(existsSync(join(vault, "inbox/Harbor.md"))).toBe(false);
  });
});
