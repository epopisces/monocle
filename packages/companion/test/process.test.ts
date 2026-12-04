import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { bearerAuthorization, HEALTH_PATH, INDEX_HEALTH_PATH, isHealthResponse, type HealthResponse } from "@monocle/contracts";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const children: ChildProcess[] = [];
// Keeps the spawned companion away from the operator's real data directory.
const dataDir = mkdtempSync(join(tmpdir(), "monocle-process-"));
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

beforeAll(() => {
  // The smoke test runs the real built entry point, as an operator would.
  execFileSync(process.execPath, [join(repoRoot, "node_modules", "typescript", "bin", "tsc"), "-b", "packages/companion"], {
    cwd: repoRoot,
    stdio: "inherit",
  });
}, 60_000);

afterEach(() => {
  for (const c of children.splice(0)) c.kill();
});

type Launched = { child: ChildProcess; url: string; tokenFile: string; stateDir?: string; line: string };

function launch(port: number, args: string[] = []): Promise<Launched> {
  const child = spawn(process.execPath, [cli, "--port", String(port), ...args], {
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, MONOCLE_DATA_DIR: dataDir },
  });
  children.push(child);
  return new Promise((resolve, reject) => {
    child.once("exit", (code) => reject(new Error(`companion exited early with ${code}`)));
    createInterface({ input: child.stdout! }).on("line", (line) => {
      const msg = JSON.parse(line) as { event?: string; url?: string; tokenFile?: string; stateDir?: string };
      if (msg.event === "listening" && msg.url) {
        resolve({ child, url: msg.url, tokenFile: msg.tokenFile ?? "", ...(msg.stateDir && { stateDir: msg.stateDir }), line });
      }
    });
  });
}

async function health(url: string): Promise<HealthResponse | undefined> {
  try {
    const body: unknown = await (await fetch(new URL(HEALTH_PATH, url))).json();
    return isHealthResponse(body) ? body : undefined;
  } catch {
    return undefined;
  }
}

/** Reads an authenticated route the way the plugin does, with the token handed over from the companion's data dir. */
async function getAuthed(launched: Launched, path: string): Promise<unknown> {
  const token = readFileSync(launched.tokenFile, "utf8").trim();
  return (await fetch(new URL(path, launched.url), { headers: { authorization: bearerAuthorization(token) } })).json();
}

function exited(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => (child.exitCode !== null ? resolve() : child.once("exit", () => resolve())));
}

describe("companion process (restart smoke test)", () => {
  it("runs standalone, stops when killed and serves again as a new instance after restart", async () => {
    const first = await launch(0);
    const before = await health(first.url);
    expect(before?.status).toBe("ok");
    expect(first.tokenFile).toBe(join(dataDir, "companion-token"));
    expect(first.line).not.toContain(readFileSync(first.tokenFile, "utf8").trim());

    first.child.kill();
    await exited(first.child);
    expect(await health(first.url)).toBeUndefined();

    const port = Number(new URL(first.url).port);
    const second = await launch(port);
    expect(second.url).toBe(first.url);
    const after = await health(second.url);
    expect(after?.status).toBe("ok");
    expect(after?.instanceId).not.toBe(before?.instanceId);
  }, 30_000);
});

describe("companion process with a vault", () => {
  it("starts from a host-local config file combined with the vault's portable settings", async () => {
    const work = mkdtempSync(join(tmpdir(), "monocle-companion-config-"));
    try {
      const vault = join(work, "vault");
      cpSync(join(repoRoot, "fixtures", "vault"), vault, { recursive: true });
      mkdirSync(join(vault, ".obsidian", "plugins", "monocle"), { recursive: true });
      writeFileSync(join(vault, ".obsidian", "plugins", "monocle", "portable-settings.json"), JSON.stringify({ exclude: ["templates"] }));
      const config = join(work, "host", "config.json");
      mkdirSync(dirname(config), { recursive: true });
      writeFileSync(config, JSON.stringify({ vault, stateDir: join(work, "state") }));

      const launched = await launch(0, ["--config", config]);
      const { child } = launched;
      const body = (await getAuthed(launched, INDEX_HEALTH_PATH)) as { level: string; lexical: { notes: number } };
      expect(body).toMatchObject({ level: "healthy", lexical: { notes: 7 } });
      child.kill();
      await exited(child);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }, 30_000);

  it("refuses to start when the synced portable settings contain a secret", async () => {
    const work = mkdtempSync(join(tmpdir(), "monocle-companion-config-"));
    try {
      const vault = join(work, "vault");
      mkdirSync(join(vault, ".obsidian", "plugins", "monocle"), { recursive: true });
      writeFileSync(join(vault, ".obsidian", "plugins", "monocle", "portable-settings.json"), JSON.stringify({ apiToken: "x" }));
      const result = spawnSync(process.execPath, [cli, "--port", "0", "--vault", vault, "--state-dir", join(work, "state")], {
        env: { ...process.env, MONOCLE_DATA_DIR: dataDir },
        encoding: "utf8",
        timeout: 20_000,
      });
      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(/apiToken looks like a secret/);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }, 30_000);

  it("keeps the index state with the rest of its machine-local data by default", async () => {
    const work = mkdtempSync(join(tmpdir(), "monocle-companion-state-"));
    try {
      const vault = join(work, "vault");
      const data = join(work, "data");
      cpSync(join(repoRoot, "fixtures", "vault"), vault, { recursive: true });
      const launched = await launch(0, ["--vault", vault, "--data-dir", data, "--exclude", "templates"]);
      expect(await getAuthed(launched, INDEX_HEALTH_PATH)).toMatchObject({ level: "healthy" });
      expect(dirname(launched.stateDir!)).toBe(join(data, "state"));
      expect(readdirSync(join(data, "state"))).toEqual([expect.stringMatching(/^[0-9a-f]{16}$/)]);
      expect(readdirSync(launched.stateDir!).length).toBeGreaterThan(0);
      launched.child.kill();
      await exited(launched.child);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }, 30_000);

  it("indexes the vault given on the command line, leaving out its Obsidian templates, and serves its health", async () => {
    const work = mkdtempSync(join(tmpdir(), "monocle-companion-vault-"));
    try {
      const vault = join(work, "vault");
      cpSync(join(repoRoot, "fixtures", "vault"), vault, { recursive: true });
      const launched = await launch(0, ["--vault", vault, "--state-dir", join(work, "state")]);
      const { child } = launched;
      const body = (await getAuthed(launched, INDEX_HEALTH_PATH)) as { level: string; lexical: { notes: number } };
      expect(body).toMatchObject({ level: "healthy", lexical: { notes: 7 } });
      child.kill();
      await exited(child);

      const opted = await launch(0, ["--vault", vault, "--state-dir", join(work, "state-with-templates"), "--include-templates"]);
      expect(await getAuthed(opted, INDEX_HEALTH_PATH)).toMatchObject({ lexical: { notes: 8 } });
      opted.child.kill();
      await exited(opted.child);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }, 30_000);
});
