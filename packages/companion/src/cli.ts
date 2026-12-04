#!/usr/bin/env node
/**
 * Standalone companion launcher. Runs independently of Obsidian; stop it with Ctrl+C / SIGTERM.
 * Settings come from (highest first) these flags, MONOCLE_* environment variables, a host-local JSON config file
 * (--config <file>, MONOCLE_CONFIG, or config.json in the data directory when present; never inside the vault) and portable
 * non-secret settings synced in the vault (.obsidian/plugins/monocle/portable-settings.json). See docs/INSTALL.md.
 * Options: --host <loopback> --port <n> (or MONOCLE_COMPANION_HOST / MONOCLE_COMPANION_PORT);
 * --data-dir <dir> (or MONOCLE_DATA_DIR) holds machine-local conversations (never inside a synced vault; default
 * %LOCALAPPDATA%\Monocle, ~/Library/Application Support/Monocle or $XDG_STATE_HOME/monocle);
 * --vault <dir> (or MONOCLE_VAULT) enables the derived indexes and lets the agent read that vault through
 * read-only tools, with --state-dir <dir> (host-local, default <data dir>/state/<vault hash>), repeatable
 * --exclude <vault-relative folder or note> (not indexed, never sent to or readable by the agent; the vault's Obsidian
 * templates folder is always added unless --include-templates), and --semantic-config <json file>.
 * --note-template <name> enables /new-note (a template in the vault's Obsidian templates folder), with optional
 * --note-folder <vault-relative folder>, repeatable --note-field <key=value>, and --note-renderer <executable> plus
 * repeatable --note-renderer-arg <arg> to render through an external script (e.g. Curator's create-obsidian-note).
 * --writes lets the agent propose managed changes to the vault (D06): low-risk ones are applied, risky ones wait for
 * review; --review-all holds every change for review, and repeatable --sensitive <vault-relative folder or note> marks
 * paths whose changes always need review. Excluded paths are never written.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  commandNoteRenderer,
  createSemanticIndexFromConfig,
  obsidianTemplatesFolder,
  openIndexService,
  type IndexService,
} from "@monocle/core";
import type { CompanionNotesOptions } from "./command-routes.js";
import { defaultDataDir } from "./data-dir.js";
import { startCompanion } from "./server.js";
import { SettingsError, resolveCompanionSettings, type CompanionSettings } from "./settings.js";

const { values } = parseArgs({
  options: {
    config: { type: "string" },
    host: { type: "string" },
    port: { type: "string" },
    "data-dir": { type: "string" },
    vault: { type: "string" },
    "state-dir": { type: "string" },
    exclude: { type: "string", multiple: true },
    "include-templates": { type: "boolean" },
    "semantic-config": { type: "string" },
    "note-template": { type: "string" },
    "note-folder": { type: "string" },
    "note-field": { type: "string", multiple: true },
    "note-renderer": { type: "string" },
    "note-renderer-arg": { type: "string", multiple: true },
    writes: { type: "boolean" },
    "review-all": { type: "boolean" },
    sensitive: { type: "string", multiple: true },
  },
  strict: true,
});

const defaultData = defaultDataDir(process.platform, process.env, homedir());
const configHome = values["data-dir"] || process.env.MONOCLE_DATA_DIR || defaultData;
let settings: CompanionSettings;
try {
  settings = resolveCompanionSettings({ flags: values, env: process.env, defaultConfigPath: join(configHome, "config.json") });
} catch (err) {
  if (!(err instanceof SettingsError)) throw err;
  console.error(err.message);
  process.exit(2);
}
const dataDir = resolve(settings.dataDir ?? defaultData);
// Template notes hold placeholders and shared IDs: kept out of the index, the agent's reads and its writes (F12).
const exclude =
  settings.vault && !settings.includeTemplates
    ? [...new Set([...settings.exclude, obsidianTemplatesFolder(resolve(settings.vault))])]
    : settings.exclude;

function noteOptions(): CompanionNotesOptions | undefined {
  const n = settings.notes;
  if (!n) return undefined;
  return {
    template: n.template,
    fields: n.fields,
    ...(n.folder !== undefined && { folder: n.folder }),
    ...(n.renderer && { renderer: commandNoteRenderer({ command: n.renderer, args: n.rendererArgs }) }),
  };
}
const notes = noteOptions();

/** Derived index state lives with the rest of the machine-local data unless --state-dir says otherwise. */
function indexStateDir(vaultRoot: string): string {
  if (settings.stateDir) return resolve(settings.stateDir);
  const vaultHash = createHash("sha256").update(vaultRoot).digest("hex").slice(0, 16);
  const legacy = join(homedir(), ".monocle", "state", vaultHash);
  if (existsSync(legacy)) {
    console.error(`Monocle: index state now lives under ${join(dataDir, "state")}; the old ${legacy} is no longer used and can be deleted.`);
  }
  return join(dataDir, "state", vaultHash);
}

function openIndex(vaultRoot: string, stateDir: string): IndexService {
  return openIndexService({
    vaultRoot,
    stateDir,
    ...(exclude.length > 0 && { excludeFolders: exclude }),
    semantic: (deps) => createSemanticIndexFromConfig(settings.semantic, deps),
  });
}

let index: IndexService | undefined;
try {
  const vault = settings.vault;
  const stateDir = vault ? indexStateDir(resolve(vault)) : undefined;
  index = vault ? openIndex(resolve(vault), stateDir!) : undefined;
  const companion = await startCompanion({
    ...(settings.host && { host: settings.host }),
    ...(settings.port !== undefined && { port: settings.port }),
    ...(index && { index }),
    ...(vault && { vault: { root: resolve(vault), exclude } }),
    ...(notes && { notes }),
    ...(settings.writes && {
      writes: {
        autoApply: !settings.writes.reviewAll,
        exclude,
        sensitive: settings.writes.sensitive,
      },
    }),
    dataDir,
  });
  // One JSON line on stdout so supervisors and tests can discover the bound URL.
  console.log(
    JSON.stringify({
      event: "listening",
      url: companion.url,
      instanceId: companion.health.instanceId,
      dataDir,
      ...(stateDir && { stateDir }),
      // Where the plugin's credential lives (never the credential itself: stdout may be logged).
      ...(companion.authTokenFile && { tokenFile: companion.authTokenFile }),
      ...(settings.sources.hostConfig && { hostConfig: settings.sources.hostConfig }),
      ...(settings.sources.portable && { portableSettings: settings.sources.portable }),
    }),
  );
  const shutdown = () =>
    void companion.close().then(() => {
      index?.close();
      process.exit(0);
    });
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
} catch (err) {
  index?.close();
  console.error(`Monocle companion failed to start: ${(err as Error).message}`);
  process.exit(1);
}
