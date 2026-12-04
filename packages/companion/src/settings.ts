import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import type { SemanticConfig } from "@monocle/core";

/**
 * Vault-relative location of the portable, non-secret settings that may travel with the synced vault (D03). Inside the
 * plugin folder so it syncs wherever plugin files sync (Obsidian Sync "installed community plugins", Git, Syncthing…).
 */
export const PORTABLE_SETTINGS_PATH = ".obsidian/plugins/monocle/portable-settings.json";

/** Command-line options as parsed by the CLI; they override every file. */
export interface SettingsFlags {
  config?: string;
  host?: string;
  port?: string;
  "data-dir"?: string;
  vault?: string;
  "state-dir"?: string;
  exclude?: string[];
  "include-templates"?: boolean;
  "semantic-config"?: string;
  "note-template"?: string;
  "note-folder"?: string;
  "note-field"?: string[];
  "note-renderer"?: string;
  "note-renderer-arg"?: string[];
  writes?: boolean;
  "review-all"?: boolean;
  sensitive?: string[];
}

/** Resolved companion settings: CLI flags > environment > host-local config file > portable vault settings. */
export interface CompanionSettings {
  host?: string;
  port?: number;
  dataDir?: string;
  vault?: string;
  stateDir?: string;
  exclude: string[];
  /** Index and expose the Obsidian templates folder too; by default it is excluded like `exclude`. */
  includeTemplates?: true;
  semantic?: SemanticConfig;
  notes?: { template: string; folder?: string; fields: Record<string, string>; renderer?: string; rendererArgs: string[] };
  writes?: { reviewAll: boolean; sensitive: string[] };
  /** Files that contributed, for the startup log. */
  sources: { hostConfig?: string; portable?: string };
}

export class SettingsError extends Error {
  override name = "SettingsError";
}

type Json = Record<string, unknown>;

/** Host-local config file (never inside the vault): may hold paths, bindings, provider choices and secrets. */
interface HostConfig {
  host?: string;
  port?: number;
  dataDir?: string;
  vault?: string;
  stateDir?: string;
  exclude?: string[];
  includeTemplates?: boolean;
  semantic?: SemanticConfig;
  notes?: { template?: string; folder?: string; fields?: Record<string, string>; renderer?: string; rendererArgs?: string[] };
  writes?: { enabled?: boolean; reviewAll?: boolean; sensitive?: string[] };
  portableSettings?: string;
}

/** Portable settings: vault-relative, non-secret, host-independent. Anything else is refused. */
interface PortableSettings {
  exclude?: string[];
  writes?: { reviewAll?: boolean; sensitive?: string[] };
  notes?: { template?: string; folder?: string; fields?: Record<string, string> };
}

function readJson(path: string, what: string): Json {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new SettingsError(`Cannot read ${what} ${path}: ${(err as Error).message}`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SettingsError(`${what} ${path} must contain a JSON object`);
  }
  return value as Json;
}

const SECRET_KEY = /api[-_]?key|access[-_]?key|private[-_]?key|^key$|token|secret|password|passwd|credential|authorization|^auth$/i;
const HOST_LOCAL = new Set([
  "host",
  "port",
  "dataDir",
  "vault",
  "stateDir",
  "includeTemplates",
  "semantic",
  "portableSettings",
  "notes.renderer",
  "notes.rendererArgs",
  "writes.enabled",
]);
const PORTABLE_SHAPE: Record<string, "paths" | "path" | "boolean" | "string" | "fields" | "object"> = {
  exclude: "paths",
  writes: "object",
  "writes.reviewAll": "boolean",
  "writes.sensitive": "paths",
  notes: "object",
  "notes.template": "string",
  "notes.folder": "path",
  "notes.fields": "fields",
};

export const isVaultRelative = (p: string) => !isAbsolute(p) && !/^[A-Za-z]:/.test(p) && !p.split(/[\\/]/).includes("..");

/** Refuses anything in the synced file that is secret, host-specific, unknown or not vault-relative. */
function validatePortable(value: Json, file: string): PortableSettings {
  const fail = (key: string, why: string) => {
    throw new SettingsError(`Portable settings ${file}: ${key} ${why}`);
  };
  const walk = (obj: Json, prefix: string) => {
    for (const [k, v] of Object.entries(obj)) {
      const key = prefix ? `${prefix}.${k}` : k;
      if (SECRET_KEY.test(k)) fail(key, "looks like a secret; secrets must stay in the host-local config");
      if (HOST_LOCAL.has(key)) fail(key, "is host-local; set it in the host-local config (--config), not in the vault");
      const kind = PORTABLE_SHAPE[key];
      if (!kind) fail(key, "is not a portable setting");
      const isObject = typeof v === "object" && v !== null && !Array.isArray(v);
      if (kind === "object" || kind === "fields") {
        if (!isObject) fail(key, "must be an object");
        if (kind === "object") walk(v as Json, key);
        else
          for (const [field, text] of Object.entries(v as Json)) {
            if (SECRET_KEY.test(field)) fail(`${key}.${field}`, "looks like a secret; secrets must stay in the host-local config");
            if (typeof text !== "string") fail(`${key}.${field}`, "must be a string");
          }
      } else if (kind === "boolean" && typeof v !== "boolean") fail(key, "must be true or false");
      else if (kind === "string" && typeof v !== "string") fail(key, "must be a string");
      else if (kind === "path" && (typeof v !== "string" || !isVaultRelative(v))) fail(key, "must be a vault-relative path");
      else if (kind === "paths" && (!Array.isArray(v) || v.some((p) => typeof p !== "string" || !isVaultRelative(p)))) {
        fail(key, "must be a list of vault-relative paths");
      }
    }
  };
  walk(value, "");
  return value as PortableSettings;
}

function isInside(child: string, parent: string): boolean {
  const c = resolve(child).toLowerCase();
  const p = resolve(parent).toLowerCase();
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
}

const union = (...lists: (readonly string[] | undefined)[]) => [...new Set(lists.flatMap((l) => l ?? []))];

export interface ResolveSettingsInput {
  flags: SettingsFlags;
  env: Readonly<Record<string, string | undefined>>;
  /** Explicit host config path (`--config`); falls back to MONOCLE_CONFIG, then `defaultConfigPath` when it exists. */
  configPath?: string;
  defaultConfigPath?: string;
}

export function resolveCompanionSettings(input: ResolveSettingsInput): CompanionSettings {
  const { flags, env } = input;
  const explicit = input.configPath ?? flags.config ?? env.MONOCLE_CONFIG;
  const hostPath = explicit ?? (input.defaultConfigPath && existsSync(input.defaultConfigPath) ? input.defaultConfigPath : undefined);
  const host = (hostPath ? readJson(hostPath, "host config") : {}) as HostConfig;

  const vault = flags.vault ?? env.MONOCLE_VAULT ?? host.vault;
  const portablePath = vault ? join(resolve(vault), host.portableSettings ?? PORTABLE_SETTINGS_PATH) : undefined;
  if (vault && hostPath && isInside(hostPath, vault)) {
    throw new SettingsError(`Host config ${hostPath} is inside the vault ${vault}; it would sync to other hosts. Move it out of the vault.`);
  }
  const portable =
    portablePath && existsSync(portablePath) ? validatePortable(readJson(portablePath, "portable settings"), portablePath) : {};

  const portText = flags.port ?? env.MONOCLE_COMPANION_PORT;
  const port = portText !== undefined ? Number(portText) : host.port;
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
    throw new SettingsError(`Invalid port: ${portText ?? host.port}`);
  }

  const semantic = flags["semantic-config"]
    ? (readJson(flags["semantic-config"], "semantic config") as unknown as SemanticConfig)
    : host.semantic;

  const template = flags["note-template"] ?? host.notes?.template ?? portable.notes?.template;
  const fields: Record<string, string> = { ...portable.notes?.fields, ...host.notes?.fields };
  for (const pair of flags["note-field"] ?? []) {
    const eq = pair.indexOf("=");
    if (eq <= 0) throw new SettingsError(`Invalid --note-field ${pair}: expected key=value`);
    fields[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  const folder = flags["note-folder"] ?? host.notes?.folder ?? portable.notes?.folder;
  const renderer = flags["note-renderer"] ?? host.notes?.renderer;

  const writesEnabled = flags.writes ?? host.writes?.enabled ?? false;

  const hostValue = flags.host ?? env.MONOCLE_COMPANION_HOST ?? host.host;
  const dataDir = flags["data-dir"] || env.MONOCLE_DATA_DIR || host.dataDir;
  const stateDir = flags["state-dir"] ?? host.stateDir;
  return {
    ...(hostValue && { host: hostValue }),
    ...(port !== undefined && { port }),
    ...(dataDir && { dataDir }),
    ...(vault && { vault }),
    ...(stateDir && { stateDir }),
    exclude: union(portable.exclude, host.exclude, flags.exclude),
    ...((flags["include-templates"] ?? host.includeTemplates) === true && { includeTemplates: true as const }),
    ...(semantic && { semantic }),
    ...(template && {
      notes: {
        template,
        ...(folder !== undefined && { folder }),
        fields,
        ...(renderer && { renderer }),
        rendererArgs: flags["note-renderer-arg"] ?? host.notes?.rendererArgs ?? [],
      },
    }),
    ...(writesEnabled && {
      writes: {
        reviewAll: flags["review-all"] ?? host.writes?.reviewAll ?? portable.writes?.reviewAll ?? false,
        sensitive: union(portable.writes?.sensitive, host.writes?.sensitive, flags.sensitive),
      },
    }),
    sources: {
      ...(hostPath && { hostConfig: resolve(hostPath) }),
      ...(portablePath && existsSync(portablePath) && { portable: portablePath }),
    },
  };
}
