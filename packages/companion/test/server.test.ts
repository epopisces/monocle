import { cpSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  AUTH_CHECK_PATH,
  CHANGE_SETS_PATH,
  COMMANDS_PATH,
  COMPANION_TOKEN_FILE,
  CONVERSATIONS_PATH,
  changeApplyPath,
  changeRejectPath,
  CONTRACT_VERSION,
  executionApprovePendingPath,
  HEALTH_PATH,
  COMPANION_SERVICE_ID,
  INDEX_HEALTH_PATH,
  INDEX_REBUILD_PATH,
  INDEX_RECONCILE_PATH,
  INDEX_REINDEX_NOTE_PATH,
} from "@monocle/contracts";
import { openIndexService, type IndexService } from "@monocle/core";
import { startCompanion, type RunningCompanion } from "@monocle/companion";

let running: RunningCompanion | undefined;
let index: IndexService | undefined;
let work: string | undefined;
afterEach(async () => {
  await running?.close();
  running = undefined;
  index?.close();
  index = undefined;
  if (work) rmSync(work, { recursive: true, force: true });
  work = undefined;
});

/** The running companion's bearer credential header. */
const auth = (): Record<string, string> => ({ authorization: `Bearer ${running!.authToken}` });

function get(url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return send("GET", url, undefined, { ...auth(), ...headers });
}

function post(url: string, body?: unknown, headers: Record<string, string> = { "content-type": "application/json" }) {
  return send("POST", url, body === undefined ? "" : JSON.stringify(body), { ...auth(), ...headers });
}

async function indexFor(): Promise<IndexService> {
  work = mkdtempSync(join(tmpdir(), "monocle-companion-index-"));
  const vault = join(work, "vault");
  cpSync(fileURLToPath(new URL("../../../fixtures/vault/", import.meta.url)), vault, { recursive: true });
  index = openIndexService({ vaultRoot: vault, stateDir: join(work, "state"), excludeFolders: ["templates"], watch: false });
  return index;
}

function send(
  method: string,
  url: string,
  body: string | undefined,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

describe("companion loopback endpoint", () => {
  it("reports health with its service identity and contract version", async () => {
    running = await startCompanion({ port: 0 });
    const res = await send("GET", new URL(HEALTH_PATH, running.url).href, undefined, {});
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({
      service: COMPANION_SERVICE_ID,
      status: "ok",
      contractVersion: CONTRACT_VERSION,
    });
  });

  it("listens on the loopback interface only", async () => {
    running = await startCompanion({ port: 0 });
    expect(new URL(running.url).hostname).toBe("127.0.0.1");
  });

  it("refuses to bind a non-loopback host", async () => {
    await expect(startCompanion({ host: "0.0.0.0", port: 0 })).rejects.toThrow(/loopback/);
  });

  it("rejects requests whose Host header is not a loopback name", async () => {
    running = await startCompanion({ port: 0 });
    const res = await get(new URL(HEALTH_PATH, running.url).href, { Host: "evil.example:80" });
    expect(res.status).toBe(403);
  });

  it("returns 404 for unknown routes", async () => {
    running = await startCompanion({ port: 0 });
    expect((await get(new URL("/nope", running.url).href, auth())).status).toBe(404);
  });
});

describe("companion credential", () => {
  it("refuses reads and decisions without the right bearer token, but serves health", async () => {
    running = await startCompanion({ port: 0, index: await indexFor(), writes: {} });
    const at = (p: string) => new URL(p, running!.url).href;
    const json = { "content-type": "application/json" };
    const change = running.proposals.propose({
      executionId: "exec-1",
      operation: "create",
      path: "inbox/Harbor.md",
      base: { content: null },
      patch: { format: "replace", content: "# Harbor\n" },
      risk: "high",
    });
    const guarded: [string, string][] = [
      ["POST", changeApplyPath(change.id)],
      ["POST", executionApprovePendingPath("exec-1")],
      ["GET", CONVERSATIONS_PATH],
      ["GET", `${CONVERSATIONS_PATH}/some-id`],
      ["GET", CHANGE_SETS_PATH],
      ["GET", AUTH_CHECK_PATH],
    ];
    for (const [method, path] of guarded) {
      const body = method === "POST" ? "{}" : undefined;
      expect([path, (await send(method, at(path), body, json)).status]).toEqual([path, 401]);
      expect([path, (await send(method, at(path), body, { ...json, authorization: "Bearer wrong" })).status]).toEqual([path, 401]);
    }
    expect((await send("GET", at(HEALTH_PATH), undefined, {})).status).toBe(200);
    expect(running.proposals.getChange(change.id)?.status).toBe("pending");
    expect((await get(at(AUTH_CHECK_PATH), auth())).status).toBe(204);
    expect((await send("POST", at(changeRejectPath(change.id)), "{}", { ...json, ...auth() })).status).toBe(200);
  });

  it("keeps one token per data directory, readable only by its owner, across restarts", async () => {
    work = mkdtempSync(join(tmpdir(), "monocle-companion-token-"));
    const dataDir = join(work, "data");
    running = await startCompanion({ port: 0, dataDir });
    const token = running.authToken;
    const file = join(dataDir, COMPANION_TOKEN_FILE);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(readFileSync(file, "utf8").trim()).toBe(token);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o077).toBe(0);
    await running.close();

    running = await startCompanion({ port: 0, dataDir });
    expect(running.authToken).toBe(token);
  });
});

describe("companion index maintenance routes", () => {
  async function startWithIndex(): Promise<{ url: (p: string) => string; vault: string }> {
    work = mkdtempSync(join(tmpdir(), "monocle-companion-index-"));
    const vault = join(work, "vault");
    cpSync(fileURLToPath(new URL("../../../fixtures/vault/", import.meta.url)), vault, { recursive: true });
    index = openIndexService({ vaultRoot: vault, stateDir: join(work, "state"), excludeFolders: ["templates"], watch: false });
    running = await startCompanion({ port: 0, index });
    const base = running.url;
    return { url: (p) => new URL(p, base).href, vault };
  }

  it("serves index health", async () => {
    const { url } = await startWithIndex();
    const res = await get(url(INDEX_HEALTH_PATH));
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ level: "healthy", lexical: { notes: 7 }, semantic: { state: "disabled" } });
  });

  it("reconciles, reindexes one note and rebuilds on request, returning changes and fresh health", async () => {
    const { url, vault } = await startWithIndex();
    writeFileSync(join(vault, "inbox/New.md"), "fresh\n");
    const reconciled = await post(url(INDEX_RECONCILE_PATH));
    expect(reconciled.status).toBe(200);
    expect(JSON.parse(reconciled.body)).toMatchObject({ changes: { added: 1 }, health: { lexical: { notes: 8 } } });

    writeFileSync(join(vault, "inbox/New.md"), "edited\n");
    const reindexed = await post(url(INDEX_REINDEX_NOTE_PATH), { path: "inbox/New.md" });
    expect(JSON.parse(reindexed.body)).toMatchObject({ changes: { updated: 1 } });

    const rebuilt = await post(url(INDEX_REBUILD_PATH));
    expect(JSON.parse(rebuilt.body)).toMatchObject({ changes: { added: 8 }, health: { level: "healthy" } });
  });

  it("rejects invalid reindex requests and non-JSON posts", async () => {
    const { url } = await startWithIndex();
    expect((await post(url(INDEX_REINDEX_NOTE_PATH), { path: "../secret.md" })).status).toBe(400);
    expect((await post(url(INDEX_REINDEX_NOTE_PATH), {})).status).toBe(400);
    // Browsers can send text/plain cross-origin without a CORS preflight; only JSON posts are accepted.
    expect((await post(url(INDEX_RECONCILE_PATH), undefined, { "content-type": "text/plain" })).status).toBe(415);
    expect((await get(url(INDEX_RECONCILE_PATH))).status).toBe(405);
  });

  it("reports 404 for index routes when the companion runs without a vault", async () => {
    running = await startCompanion({ port: 0 });
    expect((await get(new URL(INDEX_HEALTH_PATH, running.url).href)).status).toBe(404);
  });

  it("answers 413 for oversized and 400 for malformed JSON bodies on every route", async () => {
    await startWithIndex();
    await running!.close();
    running = await startCompanion({ port: 0, index: index!, writes: {} });
    const base = running.url;
    const at = (p: string) => new URL(p, base).href;
    const huge = JSON.stringify({ argument: "x".repeat(200_000) });
    const json = { "content-type": "application/json", ...auth() };
    const routes = [at(COMMANDS_PATH), at(INDEX_RECONCILE_PATH), at(executionApprovePendingPath("exec-1"))];
    for (const route of routes) {
      expect([route, (await send("POST", route, huge, json)).status]).toEqual([route, 413]);
      expect([route, (await send("POST", route, "{not json", json)).status]).toEqual([route, 400]);
    }
  });
});
