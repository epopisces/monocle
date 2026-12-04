import { authorizedFetch } from "../packages/companion/test/support/auth.js";
/**
 * IMM-62 — MVP acceptance (D07.7) on the representative fixture vault, through the same companion routes and plugin
 * clients Obsidian uses. The agent is a stand-in that calls Monocle's real MCP tools; the live Copilot path is covered
 * by `MONOCLE_SMOKE_LIVE=1 npm run smoke:obsidian`.
 */
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  INDEX_HEALTH_PATH,
  INDEX_REBUILD_PATH,
  INDEX_RECONCILE_PATH,
  findCommand,
  type ExecutionEvent,
  type ExecutionStartedEvent,
  type IndexHealth,
} from "@monocle/contracts";
import { PORTABLE_SETTINGS_PATH, startCompanion, type RunningCompanion } from "@monocle/companion";
import { openIndexService, type IndexService } from "@monocle/core";
import type { ExecutionToolset, ProviderAdapter } from "@monocle/cravat";
import {
  ChangeReviewClient,
  CommandRunner,
  ConversationClient,
  ExecutionClient,
  ReviewSession,
} from "@monocle/obsidian-plugin";
import { McpTestClient } from "../packages/monocle-core/test/support/mcp-client.js";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
/** Every host's plugin holds its own companion's credential; route each call to the token of the companion it targets. */
const companionsByOrigin = new Map<string, RunningCompanion>();
const fetchLike = authorizedFetch((url) => companionsByOrigin.get(url.origin));
const fetch = fetchLike;

beforeAll(() => {
  // The agent's tools run as the built Monocle MCP servers and the second host runs the built CLI, as in production.
  execFileSync(process.execPath, [join(repoRoot, "node_modules", "typescript", "bin", "tsc"), "-b", "packages/companion"], {
    cwd: repoRoot,
    stdio: "inherit",
  });
}, 60_000);

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** One host: its own vault copy, host-local state and data directories, and a companion it can restart. */
interface Host {
  vault: string;
  stateDir: string;
  dataDir: string;
  index?: IndexService;
  companion?: RunningCompanion;
  companionToken?: string;
}

function newHost(vaultSource: string): Host {
  const work = mkdtempSync(join(tmpdir(), "monocle-mvp-"));
  cleanups.push(() => rmSync(work, { recursive: true, force: true }));
  const vault = join(work, "vault");
  cpSync(vaultSource, vault, { recursive: true });
  return { vault, stateDir: join(work, "state"), dataDir: join(work, "data") };
}

async function stop(host: Host): Promise<void> {
  await host.companion?.close();
  host.index?.close();
  host.companion = host.index = undefined;
}

async function start(host: Host, agent: ProviderAdapter, writes: boolean): Promise<RunningCompanion> {
  host.index = openIndexService({ vaultRoot: host.vault, stateDir: host.stateDir, excludeFolders: ["templates"], watch: false });
  host.companion = await startCompanion({
    port: 0,
    adapter: agent,
    index: host.index,
    vault: { root: host.vault, exclude: ["templates"] },
    ...(writes && { writes: { exclude: ["templates"], sensitive: ["people"] } }),
    dataDir: host.dataDir,
  });
  companionsByOrigin.set(new URL(host.companion.url).origin, host.companion);
  host.companionToken = host.companion.authToken;
  cleanups.push(() => stop(host));
  return host.companion;
}

/** Every Markdown file of the vault with its bytes, to prove which paths changed. */
function snapshot(vault: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else out[relative(vault, full).split("\\").join("/")] = readFileSync(full, "utf8");
    }
  };
  walk(vault);
  return out;
}

type ToolCall = { tool: string; args: Record<string, unknown> };

/** Stand-in agent: per execution, calls the Monocle MCP tools it was offered and reports each result as text. */
function scriptedAgent(script: ToolCall[][]): ProviderAdapter & { offered: string[][]; results: string[][] } {
  const offered: string[][] = [];
  const results: string[][] = [];
  return {
    id: "scripted",
    offered,
    results,
    async *run(_request, _signal, options) {
      const tools: ExecutionToolset | undefined = options?.tools;
      const calls = script[results.length] ?? [];
      const out: string[] = [];
      offered.push(tools?.mcpServers.map((s) => s.name) ?? []);
      results.push(out);
      for (const call of calls) {
        const [serverName, tool] = call.tool.split("/") as [string, string];
        const server = tools?.mcpServers.find((s) => s.name === serverName);
        if (!server) {
          out.push(`error: ${serverName} not offered`);
          continue;
        }
        const client = new McpTestClient(server.command, server.args, server.env);
        try {
          await client.initialize();
          const result = await client.call(tool, call.args);
          out.push(`${result.isError ? "error: " : ""}${result.content[0]!.text}`);
        } catch (err) {
          out.push(`error: ${(err as Error).message}`);
        } finally {
          client.close();
        }
      }
      yield { type: "delta", text: out.join("\n") };
    },
  };
}

async function execute(host: Host, prompt: string, conversationId?: string): Promise<ExecutionEvent[]> {
  const handle = new ExecutionClient({ endpoint: host.companion!.url, fetch: fetchLike }).execute(
    prompt,
    undefined,
    conversationId === undefined ? {} : { conversationId },
  );
  const out: ExecutionEvent[] = [];
  for await (const e of handle.events) out.push(e);
  return out;
}

const started = (events: ExecutionEvent[]) => events[0] as ExecutionStartedEvent;
const getJson = async <T>(host: Host, path: string) => (await (await fetch(new URL(path, host.companion!.url))).json()) as T;
const postJson = async <T>(host: Host, path: string) =>
  (await (await fetch(new URL(path, host.companion!.url), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json()) as T;

async function searchPaths(host: Host, query: string): Promise<string> {
  const runner = new CommandRunner({
    endpoint: host.companion!.url,
    fetch: fetchLike,
    executions: new ExecutionClient({ endpoint: host.companion!.url, fetch: fetchLike }),
  });
  const outcome = await runner.run({ command: findCommand("search")!, argument: query });
  if (outcome.kind !== "result") throw new Error(`search failed: ${JSON.stringify(outcome)}`);
  return outcome.result.markdown;
}

const fixtureVault = join(repoRoot, "fixtures", "vault");
const ADA = "people/Ada Example.md";
const LANTERN = "projects/Project Lantern.md";
const HARBOR = "inbox/Harbor Survey.md";
const harbor = "---\nid: fx-0200\ntype: note\ntitle: Harbor Survey\n---\n# Harbor Survey\n\nSurveyed the harbor-4411 moorings with [[Ada Example]].\n";

describe("MVP acceptance on the fixture vault (D07.7)", () => {
  it("walks the read-only first path, then the create/curate/review/index loop across a companion restart", async () => {
    const host = newHost(fixtureVault);

    // 1. Read-only walking skeleton: only the read-only vault tools are offered and nothing in the vault changes.
    const reader = scriptedAgent([[{ tool: "monocle_vault/read_note", args: { path: LANTERN } }, { tool: "monocle_changes/propose_change", args: { operation: "delete", path: LANTERN } }]]);
    await start(host, reader, false);
    const before = snapshot(host.vault);
    const readOnly = await execute(host, "Summarise Project Lantern");
    expect(readOnly.at(-1)).toMatchObject({ type: "completed" });
    expect(reader.offered[0]).toEqual(["monocle_vault"]);
    expect(reader.results[0]![0]).toContain("lanternfish-7731");
    expect(reader.results[0]![1]).toBe("error: monocle_changes not offered");
    expect(snapshot(host.vault)).toEqual(before);
    await stop(host);

    // 2. Managed writes: low-risk create applies and is indexed; risky changes wait; excluded paths are blocked.
    const ada = readFileSync(join(host.vault, ADA), "utf8");
    const curated = ada.replace("Synthetic person.", "Synthetic person. Surveyed the harbor in 2026.");
    const writer = scriptedAgent([
      [
        { tool: "monocle_changes/propose_change", args: { operation: "create", path: HARBOR, content: harbor, summary: "Capture survey" } },
        { tool: "monocle_changes/propose_change", args: { operation: "modify", path: ADA, content: curated, summary: "Link survey" } },
        { tool: "monocle_changes/propose_change", args: { operation: "delete", path: "inbox/Untyped Capture.md" } },
        { tool: "monocle_changes/propose_change", args: { operation: "create", path: "templates/Sneaky.md", content: "---\nid: fx-0201\n---\n" } },
      ],
    ]);
    await start(host, writer, true);
    const curate = started(await execute(host, "Capture the harbor survey and link Ada"));
    expect(writer.offered[0]).toEqual(["monocle_vault", "monocle_changes"]);
    expect(writer.results[0]![0]).toMatch(/^applied: inbox\/Harbor Survey\.md/);
    expect(writer.results[0]![1]).toMatch(/^pending review: people\/Ada Example\.md/);
    expect(writer.results[0]![2]).toMatch(/^pending review: inbox\/Untyped Capture\.md/);
    expect(writer.results[0]![3]).toMatch(/^error: not_permitted/);
    expect(existsSync(join(host.vault, "templates/Sneaky.md"))).toBe(false);
    expect(readFileSync(join(host.vault, ADA), "utf8")).toBe(ada);
    expect(await searchPaths(host, "harbor-4411")).toContain(HARBOR);

    // 3. Companion restart: conversation, pending proposals and their review survive.
    await stop(host);
    await start(host, writer, true);
    const conversations = new ConversationClient({ endpoint: host.companion!.url, fetch: fetchLike });
    expect((await conversations.list())?.map((c) => [c.title, c.executionCount])).toEqual(
      expect.arrayContaining([
        ["Summarise Project Lantern", 1],
        ["Capture the harbor survey and link Ada", 1],
      ]),
    );
    expect((await conversations.get(curate.conversationId!))?.executions[0]).toMatchObject({ executionId: curate.executionId, status: "completed" });
    const review = new ChangeReviewClient({ endpoint: host.companion!.url, fetch: fetchLike });
    const session = (await ReviewSession.open(review, curate.executionId))!;
    expect(session.changes.map((c) => [c.path, c.status])).toEqual([
      [HARBOR, "applied"],
      [ADA, "pending"],
      ["inbox/Untyped Capture.md", "pending"],
    ]);

    // 4. Stale rebase: the note changes through sync before approval; the change is re-issued, never overwritten.
    const synced = ada.replace("created: 2026-01-05", "created: 2026-01-05\nreviewed: 2026-02-01");
    writeFileSync(join(host.vault, ADA), synced);
    session.select(session.changes[1]!.id);
    expect(await session.accept()).toMatchObject({ outcome: "superseded" });
    expect(readFileSync(join(host.vault, ADA), "utf8")).toBe(synced);
    expect(session.current).toMatchObject({ path: ADA, status: "pending" });

    // 5. Approve all pending in this execution: the delete applies; the rebased successor is skipped because a
    //    rebase always needs its own review (IMM-56/57), so it is accepted individually and merges both edits.
    const bulk = await session.approveAllPending();
    expect(bulk).toMatchObject({ ok: true, response: { counts: { applied: 1, skipped: 1, conflicted: 0, failed: 0 } } });
    expect(existsSync(join(host.vault, "inbox/Untyped Capture.md"))).toBe(false);
    session.select(session.changes.find((c) => c.status === "pending")!.id);
    expect(session.current).toMatchObject({ path: ADA });
    expect(await session.accept()).toMatchObject({ ok: true, outcome: "applied" });
    expect(readFileSync(join(host.vault, ADA), "utf8")).toBe(
      synced.replace("Synthetic person.", "Synthetic person. Surveyed the harbor in 2026."),
    );
    expect(host.companion!.mutations.list({ executionId: curate.executionId }).map((m) => [m.path, m.decision])).toEqual([
      [HARBOR, "auto-applied"],
      [ADA, "superseded"],
      ["inbox/Untyped Capture.md", "approved"],
      [ADA, "approved"],
    ]);

    // 6. Index follows: the curated text is searchable, the deleted note is gone, and a rebuild agrees.
    expect(await searchPaths(host, "surveyed")).toContain(ADA);
    const health = await getJson<IndexHealth>(host, INDEX_HEALTH_PATH);
    expect(health).toMatchObject({ level: "healthy", lexical: { notes: 7 } });
    await postJson(host, INDEX_REBUILD_PATH);
    expect(await getJson<IndexHealth>(host, INDEX_HEALTH_PATH)).toMatchObject({ level: "healthy", lexical: { notes: 7 } });
    // Nothing Monocle-owned was written into the vault besides the managed note changes.
    expect(Object.keys(snapshot(host.vault)).filter((p) => !(p in before))).toEqual([HARBOR]);
  }, 60_000);

  it("reproduces the vault's knowledge on a second host from synced Markdown alone, with host-local config", async () => {
    // Host A curates; its portable settings live in the vault and travel with it.
    const hostA = newHost(fixtureVault);
    const portableFile = join(hostA.vault, PORTABLE_SETTINGS_PATH);
    mkdirSync(dirname(portableFile), { recursive: true });
    writeFileSync(portableFile, JSON.stringify({ exclude: ["templates"], writes: { sensitive: ["people"] } }));
    await start(hostA, scriptedAgent([[{ tool: "monocle_changes/propose_change", args: { operation: "create", path: HARBOR, content: harbor } }, { tool: "monocle_changes/propose_change", args: { operation: "delete", path: LANTERN } }]]), true);
    await execute(hostA, "Capture the harbor survey");
    const notesOnA = (await getJson<IndexHealth>(hostA, INDEX_HEALTH_PATH)).lexical.notes;
    await stop(hostA);

    // External sync replicates the vault folder only; Monocle state lives outside it and never travels.
    const synced = snapshot(hostA.vault);
    expect(Object.keys(synced).filter((p) => /\.(db|jsonl|sqlite)$|change-set|conversation/i.test(p))).toEqual([]);
    const hostB = newHost(hostA.vault);
    const hostConfig = join(dirname(hostB.vault), "host-b", "config.json");
    mkdirSync(dirname(hostConfig), { recursive: true });
    writeFileSync(hostConfig, JSON.stringify({ vault: hostB.vault, stateDir: hostB.stateDir, writes: { enabled: true } }));

    const b = await launchCli(["--config", hostConfig], hostB.dataDir);
    expect(b.listening).toMatchObject({ hostConfig, portableSettings: join(hostB.vault, PORTABLE_SETTINGS_PATH) });
    // Host B's plugin is handed B's own credential from B's data dir; A's never travelled with the vault.
    const tokenB = readFileSync((b.listening as { tokenFile: string }).tokenFile, "utf8").trim();
    expect(tokenB).not.toBe(hostA.companionToken);
    hostB.companion = { url: b.url, authToken: tokenB } as RunningCompanion;
    companionsByOrigin.set(new URL(b.url).origin, hostB.companion);

    // Fresh derived index built from Markdown on B matches A; nothing from A's machine-local state is present.
    expect(await getJson<IndexHealth>(hostB, INDEX_HEALTH_PATH)).toMatchObject({ level: "healthy", lexical: { notes: notesOnA } });
    expect(await searchPaths(hostB, "harbor-4411")).toContain(HARBOR);
    expect(await searchPaths(hostB, "lanternfish-7731")).toContain(LANTERN);
    expect(await new ConversationClient({ endpoint: b.url, fetch: fetchLike }).list()).toEqual([]);
    expect(await new ChangeReviewClient({ endpoint: b.url, fetch: fetchLike }).list()).toEqual([]);

    // A later sync-originated edit is reconciled on B without any Monocle sync.
    writeFileSync(join(hostB.vault, HARBOR), harbor.replace("moorings", "moorings and pier-9902"));
    await postJson(hostB, INDEX_RECONCILE_PATH);
    expect(await searchPaths(hostB, "pier-9902")).toContain(HARBOR);
  }, 60_000);
});

function launchCli(args: string[], dataDir: string): Promise<{ url: string; listening: Record<string, unknown> }> {
  const child = spawn(process.execPath, [join(repoRoot, "packages", "companion", "dist", "cli.js"), "--port", "0", ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, MONOCLE_DATA_DIR: dataDir },
  });
  let stderr = "";
  child.stderr!.on("data", (d) => (stderr += String(d)));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once("exit", () => resolve());
        child.kill();
      }),
  );
  return new Promise((resolve, reject) => {
    child.once("exit", (code) => reject(new Error(`companion exited with ${code}: ${stderr}`)));
    createInterface({ input: child.stdout! }).on("line", (line) => {
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (msg.event === "listening") resolve({ url: String(msg.url), listening: msg });
    });
  });
}
