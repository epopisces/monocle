import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { MutationRecord } from "@monocle/contracts";

export interface MutationLogOptions {
  /** Machine-local data directory (never inside a vault); records go to `<dir>/mutations.jsonl`. Omitted: memory only. */
  readonly dir?: string;
}

export type NewMutationRecord = Omit<MutationRecord, "id">;

/**
 * Append-only managed mutation records (IMM-54, D06 "minimal change history"). One JSON line per decision; unreadable
 * lines are skipped on open. Not an audit subsystem and not version history.
 */
export class MutationLog {
  private readonly records: MutationRecord[] = [];
  private writes: Promise<void> = Promise.resolve();
  private failure: string | undefined;

  private constructor(private readonly file: string | undefined) {}

  static async open(options: MutationLogOptions = {}): Promise<MutationLog> {
    if (options.dir === undefined) return new MutationLog(undefined);
    await mkdir(options.dir, { recursive: true, mode: 0o700 });
    const log = new MutationLog(join(options.dir, "mutations.jsonl"));
    let text = "";
    try {
      text = await readFile(log.file!, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line) as MutationRecord;
        if (typeof record?.id === "string" && typeof record.changeId === "string") log.records.push(record);
      } catch {
        console.error("Monocle: skipping unreadable mutation record");
      }
    }
    return log;
  }

  append(input: NewMutationRecord): MutationRecord {
    const record: MutationRecord = { id: randomUUID(), ...input };
    this.records.push(record);
    const file = this.file;
    if (file) {
      this.writes = this.writes
        .then(() => appendFile(file, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 }))
        .then(
          () => void (this.failure = undefined),
          (err: unknown) => {
            this.failure = `could not persist mutation record: ${(err as Error).message}`;
            console.error(`Monocle: ${this.failure}`);
          },
        );
    }
    return record;
  }

  /** Oldest first. */
  list(filter: { readonly executionId?: string; readonly changeId?: string; readonly path?: string } = {}): MutationRecord[] {
    return this.records.filter(
      (r) =>
        (filter.executionId === undefined || r.executionId === filter.executionId) &&
        (filter.changeId === undefined || r.changeId === filter.changeId) &&
        (filter.path === undefined || r.path === filter.path),
    );
  }

  /** Rejects when the latest record could not be written. */
  async flush(): Promise<void> {
    await this.writes;
    if (this.failure !== undefined) throw new Error(this.failure);
  }
}
