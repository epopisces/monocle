import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, openSync, readFileSync, writeSync, closeSync, rmSync } from "node:fs";
import { join } from "node:path";
import { COMPANION_TOKEN_FILE } from "@monocle/contracts";

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,}$/;

const newToken = (): string => randomBytes(32).toString("base64url");

/**
 * The companion's per-host bearer credential (D01). Kept in `<dataDir>/companion-token`, created owner-only on first
 * start and reused afterwards so the plugin's stored copy stays valid. Without a data dir it lives in memory only.
 */
export function loadOrCreateToken(dataDir: string | undefined): { token: string; file?: string } {
  if (dataDir === undefined) return { token: newToken() };
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = join(dataDir, COMPANION_TOKEN_FILE);
  let existing: string | undefined;
  try {
    existing = readFileSync(file, "utf8").trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (existing !== undefined && TOKEN_PATTERN.test(existing)) return { token: existing, file };
  if (existing !== undefined) rmSync(file, { force: true });
  const token = newToken();
  const fd = openSync(file, "wx", 0o600);
  try {
    writeSync(fd, `${token}\n`);
  } finally {
    closeSync(fd);
  }
  return { token, file };
}

const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();

/** Constant-time check of an `Authorization: Bearer <token>` header. */
export function hasBearer(header: string | string[] | undefined, token: string): boolean {
  if (typeof header !== "string") return false;
  const match = /^Bearer[ ]+(\S+)$/i.exec(header.trim());
  return match !== null && timingSafeEqual(digest(match[1]!), digest(token));
}
