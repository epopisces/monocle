import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PORTABLE_SETTINGS_PATH, resolveCompanionSettings } from "../src/settings.js";

let work: string;
let vault: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "monocle-settings-"));
  vault = join(work, "vault");
  mkdirSync(vault);
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

function writeJson(path: string, value: unknown): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
  return path;
}
const portable = (value: unknown) => writeJson(join(vault, PORTABLE_SETTINGS_PATH), value);
const hostConfig = (value: unknown) => writeJson(join(work, "host", "config.json"), value);

describe("companion settings: host-local config + portable vault settings", () => {
  it("combines portable vault settings with the host-local config file; host values win and lists are merged", () => {
    portable({
      exclude: ["templates", "private"],
      writes: { reviewAll: true, sensitive: ["people"] },
      notes: { template: "Note", folder: "inbox", fields: { status: "draft", author: "Ada" } },
    });
    const config = hostConfig({
      vault,
      port: 49100,
      stateDir: join(work, "state"),
      exclude: ["scratch"],
      writes: { enabled: true, reviewAll: false },
      notes: { renderer: join(work, "curator.exe"), rendererArgs: ["--quiet"] },
      semantic: { enabled: true, provider: { kind: "openai-compatible", baseUrl: "https://emb.example", model: "m", apiKey: "sk-host-only" } },
    });

    const settings = resolveCompanionSettings({ configPath: config, flags: {}, env: {} });

    expect(settings).toMatchObject({
      vault,
      port: 49100,
      stateDir: join(work, "state"),
      exclude: ["templates", "private", "scratch"],
      writes: { reviewAll: false, sensitive: ["people"] },
      notes: { template: "Note", folder: "inbox", fields: { status: "draft", author: "Ada" }, renderer: join(work, "curator.exe"), rendererArgs: ["--quiet"] },
      semantic: { enabled: true, provider: { apiKey: "sk-host-only" } },
    });
  });

  it.each([
    [{ semantic: { enabled: true, provider: { kind: "openai-compatible", apiKey: "sk-leak" } } }, /semantic.*host-local/],
    [{ notes: { fields: { token: "abc" } } }, /notes\.fields\.token.*secret/],
    [{ apiKey: "sk-leak" }, /apiKey.*secret/],
    [{ stateDir: "/var/monocle" }, /stateDir.*host-local/],
    [{ notes: { renderer: "C:\\curator\\create.exe" } }, /notes\.renderer.*host-local/],
    [{ writes: { enabled: true } }, /writes\.enabled.*host-local/],
    [{ exclude: ["../outside"] }, /exclude.*vault-relative/],
    [{ writes: { sensitive: ["C:\\Users\\me\\vault\\people"] } }, /writes\.sensitive.*vault-relative/],
    [{ notes: { folder: "/abs/inbox" } }, /notes\.folder.*vault-relative/],
  ])("refuses portable settings that are secret, host-local or outside the vault: %j", (value, message) => {
    portable(value);
    expect(() => resolveCompanionSettings({ flags: { vault }, env: {} })).toThrow(message);
  });

  it("lets command-line flags and environment override both files", () => {
    portable({ writes: { reviewAll: false }, notes: { template: "Note", folder: "inbox" } });
    const config = hostConfig({ vault: join(work, "elsewhere"), port: 49100, host: "127.0.0.1", writes: { enabled: false } });

    const settings = resolveCompanionSettings({
      flags: { config, vault, port: "49200", writes: true, "review-all": true, "note-folder": "drafts", exclude: ["x"] },
      env: { MONOCLE_COMPANION_HOST: "localhost" },
    });

    expect(settings).toMatchObject({
      vault,
      port: 49200,
      host: "localhost",
      exclude: ["x"],
      writes: { reviewAll: true, sensitive: [] },
      notes: { template: "Note", folder: "drafts" },
      sources: { hostConfig: config, portable: join(vault, PORTABLE_SETTINGS_PATH) },
    });
  });

  it("runs on built-in defaults when neither file exists, and reads the default host config when present", () => {
    expect(resolveCompanionSettings({ flags: {}, env: {}, defaultConfigPath: join(work, "none.json") })).toEqual({
      exclude: [],
      sources: {},
    });
    const config = hostConfig({ port: 49300 });
    expect(resolveCompanionSettings({ flags: {}, env: {}, defaultConfigPath: config })).toMatchObject({
      port: 49300,
      sources: { hostConfig: config },
    });
  });

  it("refuses to load a host config file from inside the vault, where it would sync", () => {
    const inside = writeJson(join(vault, "monocle-host.json"), { vault, semantic: { enabled: false } });
    expect(() => resolveCompanionSettings({ flags: { config: inside, vault }, env: {} })).toThrow(/inside the vault/);
  });
});
