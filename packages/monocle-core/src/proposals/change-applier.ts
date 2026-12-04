import { closeSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { isPortableNotePath } from "@monocle/contracts";
import type {
  ChangeDecisionResponse,
  ChangeOperation,
  ChangeProposal,
  ChangeRisk,
  ChangeRejectionCode,
  ContentHash,
  MutationActor,
  MutationDecision,
} from "@monocle/contracts";
import { noteId, parseNote } from "../note-index/markdown.js";
import { DuplicateNoteIdError, type NoteIndex } from "../note-index/note-index.js";
import { VaultExclusions } from "../vault-tools/vault-reader.js";
import type { MutationLog } from "./mutation-log.js";
import { contentHash, type ProposalStore } from "./proposal-store.js";
import { hasRebaseConflict, threeWayMerge } from "./three-way-merge.js";

/** Write permissions and risk policy for managed changes (D06). */
export interface WritePolicy {
  /** Apply low-risk changes as soon as they are proposed. Default true. */
  readonly autoApply?: boolean;
  /** Operations agents may propose at all. Default all three. */
  readonly operations?: readonly ChangeOperation[];
  /** Vault-relative notes or folders that are never written (on top of dot-folders and index exclusions). */
  readonly exclude?: readonly string[];
  /** Vault-relative notes or folders whose every change needs review. */
  readonly sensitive?: readonly string[];
}

export interface ChangeApplierOptions {
  readonly index: NoteIndex;
  readonly proposals: ProposalStore;
  readonly mutations: MutationLog;
  readonly policy?: WritePolicy;
  /** Frontmatter field holding the persistent note ID. Default `id`. */
  readonly idField?: string;
  /** Re-reads one note into the derived indexes after a write; default `index.reindexNote`. */
  readonly reindexNote?: (path: string) => void;
  /** Brings the derived indexes in line with the vault before validating; default `index.reconcile`. */
  readonly reconcile?: () => void;
  readonly now?: () => Date;
}

export interface ProposeChangeInput {
  readonly executionId: string;
  readonly conversationId?: string;
  readonly operation: ChangeOperation;
  readonly path: string;
  readonly content?: string;
  readonly summary?: string;
  readonly risk?: ChangeRisk;
}

export class ChangeRejectedError extends Error {
  constructor(
    readonly code: ChangeRejectionCode,
    message: string,
  ) {
    super(message);
    this.name = "ChangeRejectedError";
  }
}

interface Violation {
  readonly code: ChangeRejectionCode;
  readonly message: string;
}

const OPERATIONS: readonly ChangeOperation[] = ["create", "modify", "delete"];

/**
 * Guarded application of managed changes (IMM-54): risk policy, write permissions, before/after validation,
 * optimistic base-hash guard and mutation records. The only Monocle component that writes proposals to the vault.
 */
export class ChangeApplier {
  private readonly idField: string;
  private readonly now: () => Date;

  constructor(private readonly options: ChangeApplierOptions) {
    this.idField = options.idField ?? "id";
    this.now = options.now ?? (() => new Date());
  }

  /** Records an agent's change against the note as it is on disk now; applies it at once when low-risk and allowed. */
  propose(input: ProposeChangeInput): ChangeDecisionResponse {
    const { proposals, policy = {} } = this.options;
    this.checkPermitted(input.operation, input.path);
    const base = input.operation === "create" ? null : this.readCurrent(input.path);
    const after = input.operation === "delete" ? null : (input.content ?? "");
    this.reconcile();
    const violation = this.violations(input.operation, input.path, base, after)[0];
    if (violation) throw new ChangeRejectedError(violation.code, violation.message);
    const id = noteId(parseNote(after ?? base ?? ""), this.idField);
    const reasons = this.riskReasons(input.operation, input.path, base, after);
    const risk: ChangeRisk = reasons.length > 0 || input.risk === "high" ? "high" : "low";
    if (input.risk === "high" && reasons.length === 0) reasons.push("the agent marked it high-risk");
    const change = proposals.propose({
      executionId: input.executionId,
      ...(input.conversationId !== undefined && { conversationId: input.conversationId }),
      operation: input.operation,
      path: input.path,
      ...(id !== null && { noteId: id }),
      base: { content: base },
      patch: after === null ? { format: "delete" } : { format: "replace", content: after },
      risk,
      ...(input.summary !== undefined && { summary: input.summary }),
    });
    if (risk === "high" || policy.autoApply === false) return { change, outcome: "pending", reasons };
    return this.commit(change, "agent", "auto-applied");
  }

  /**
   * The user's approval of one pending change. A stale change (its note changed since) is never written: it is
   * rebased onto the current note and re-issued as a new pending successor that this approval does not cover.
   */
  apply(changeId: string): ChangeDecisionResponse {
    const change = this.pending(changeId);
    this.checkPermitted(change.operation, change.path);
    if (change.patch.format === "replace" && hasRebaseConflict(change.patch.content) && !(change.base.hash !== null && hasRebaseConflict(change.base.content))) {
      throw new ChangeRejectedError(
        "unresolved_conflict",
        `change ${changeId} still has conflicting regions from an ambiguous rebase; reject it and ask for a new change`,
      );
    }
    return this.commit(change, "user", "approved");
  }

  /** The user's rejection of one pending change; the note is left as it is. */
  reject(changeId: string): ChangeDecisionResponse {
    const change = this.pending(changeId);
    const current = this.readCurrent(change.path);
    return this.settle(change, "rejected", "user", [], current === null ? null : contentHash(current));
  }

  private pending(changeId: string): ChangeProposal {
    const change = this.options.proposals.getChange(changeId);
    if (!change) throw new ChangeRejectedError("invalid_change", `unknown change ${changeId}`);
    if (change.status !== "pending") throw new ChangeRejectedError("invalid_change", `change ${changeId} is already ${change.status}`);
    return change;
  }

  private checkPermitted(operation: ChangeOperation, path: string): void {
    const { index, policy = {} } = this.options;
    if (!isPortableNotePath(path)) throw new ChangeRejectedError("invalid_change", `"${path}" is not a vault-relative note path`);
    if (!(policy.operations ?? OPERATIONS).includes(operation)) {
      throw new ChangeRejectedError("not_permitted", `${operation} is not permitted by the write policy`);
    }
    if (!index.isIndexable(path) || new VaultExclusions(policy.exclude).has(path) || !this.insideVault(path)) {
      throw new ChangeRejectedError("not_permitted", `${path} is not writable`);
    }
  }

  /** The nearest existing ancestor must resolve inside the vault, so symlinks/junctions cannot redirect a write. */
  private insideVault(path: string): boolean {
    const root = realpathSync.native(this.options.index.vaultRoot);
    let probe = join(this.options.index.vaultRoot, path);
    for (;;) {
      try {
        const real = realpathSync.native(probe);
        const rel = relative(root, real);
        return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        const parent = dirname(probe);
        if (parent === probe) return false;
        probe = parent;
      }
    }
  }

  private reconcile(): void {
    (this.options.reconcile ?? (() => void this.options.index.reconcile()))();
  }

  /**
   * Progressive before/after validation: only problems the change itself introduces count. A legacy note that
   * already lacked an ID, already had unparseable frontmatter or already shared its ID keeps being editable as
   * long as the change leaves that as it was.
   */
  private violations(operation: ChangeOperation, path: string, base: string | null, after: string | null): Violation[] {
    const { index } = this.options;
    if (operation === "create") {
      const clash =
        index.listNotes().find((n) => n.path.toLowerCase() === path.toLowerCase())?.path ??
        (this.readCurrent(path) !== null ? path : undefined);
      if (clash) return [{ code: "path_exists", message: `${clash} already exists; a new note never replaces one` }];
    } else if (base === null) {
      return [{ code: "not_found", message: `${path} does not exist` }];
    }
    if (after === null) return [];

    const before = base === null ? undefined : parseNote(base);
    const next = parseNote(after);
    if (next.frontmatterError && !before?.frontmatterError) {
      return [{ code: "frontmatter_invalid", message: `the proposed frontmatter does not parse: ${next.frontmatterError}` }];
    }
    const beforeId = before ? noteId(before, this.idField) : null;
    const afterId = noteId(next, this.idField);
    if (afterId === null) {
      if (operation === "create") return [{ code: "missing_id", message: `new notes need a unique \`${this.idField}\` in their frontmatter` }];
      if (beforeId !== null && !next.frontmatterError) {
        return [{ code: "missing_id", message: `the change removes the note's persistent ID "${beforeId}"` }];
      }
      return [];
    }
    if (afterId === beforeId) return [];
    try {
      index.assertNoteIdAvailable(afterId, path);
    } catch (err) {
      if (err instanceof DuplicateNoteIdError) return [{ code: "duplicate_id", message: err.message }];
      throw err;
    }
    return [];
  }

  private riskReasons(operation: ChangeOperation, path: string, base: string | null, after: string | null): string[] {
    const reasons: string[] = [];
    if (new VaultExclusions(this.options.policy?.sensitive).has(path)) reasons.push(`${path} is in a sensitive location`);
    if (operation === "delete") reasons.push("deletes a note");
    if (operation === "modify" && base !== null && after !== null && !after.startsWith(base)) {
      reasons.push("removes or rewrites existing text");
    }
    return reasons;
  }

  private readCurrent(path: string): string | null {
    try {
      return readFileSync(join(this.options.index.vaultRoot, path), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  private commit(change: ChangeProposal, actor: MutationActor, decision: MutationDecision): ChangeDecisionResponse {
    const { index, proposals } = this.options;
    const target = join(index.vaultRoot, change.path);
    const beforeHash = change.base.hash;
    const current = this.readCurrent(change.path);
    const currentHash = current === null ? null : contentHash(current);
    if (currentHash !== beforeHash) {
      if (change.base.hash !== null && current !== null) return this.rebase(change, current, actor);
      const reason =
        beforeHash === null
          ? `${change.path} was created since the proposal; it is never overwritten`
          : current === null
            ? `${change.path} was deleted or moved since the proposal`
            : `${change.path} changed since the proposal was made`;
      return this.settle(change, "conflicted", actor, [reason], currentHash);
    }
    this.reconcile();
    const after = change.patch.format === "replace" ? change.patch.content : null;
    const violations = this.violations(change.operation, change.path, current, after);
    if (violations.length > 0) return this.settle(change, "failed", actor, violations.map((v) => v.message), currentHash);
    try {
      this.write(change, target);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return this.settle(change, "conflicted", actor, [`${change.path} was created since the proposal; it is never overwritten`], null);
      return this.settle(change, "failed", actor, [`could not write ${change.path}: ${(err as Error).message}`], currentHash);
    }
    (this.options.reindexNote ?? ((p: string) => void index.reindexNote(p)))(change.path);
    const applied = proposals.setStatus(change.id, "applied");
    const afterHash = change.patch.format === "delete" ? null : contentHash(change.patch.content);
    this.record(applied, actor, decision, beforeHash, afterHash);
    return { change: applied, outcome: "applied", reasons: [] };
  }

  /**
   * Re-issues a stale change against the note's `current` content (D06, IMM-57): a deterministic three-way merge
   * of the change onto what the note has become. The successor is a new, always-pending proposal linked by
   * `predecessorId`; the stale change becomes `superseded`. Ambiguous regions keep both versions between markers
   * and make the successor high-risk and unappliable until replaced.
   */
  private rebase(change: ChangeProposal, current: string, actor: MutationActor): ChangeDecisionResponse {
    const { proposals } = this.options;
    const stale = `${change.path} changed since the proposal was made`;
    const merge = change.patch.format === "replace" && change.base.hash !== null ? threeWayMerge(change.base.content, current, change.patch.content) : undefined;
    const after = merge?.content ?? null;
    const conflicts = merge?.conflicts ?? 0;
    const currentHash = contentHash(current);
    if (conflicts === 0) {
      this.reconcile();
      const violations = this.violations(change.operation, change.path, current, after);
      if (violations.length > 0) {
        return this.settle(change, "conflicted", actor, [stale, ...violations.map((v) => `the rebased change is invalid: ${v.message}`)], currentHash);
      }
    }
    const riskReasons =
      conflicts > 0
        ? [`the rebase left ${conflicts} conflicting region${conflicts === 1 ? "" : "s"} for review`]
        : this.riskReasons(change.operation, change.path, current, after);
    const id = noteId(parseNote(after ?? current), this.idField);
    const set = proposals.get(change.changeSetId);
    const successor = proposals.propose({
      executionId: change.executionId,
      ...(set?.conversationId !== undefined && { conversationId: set.conversationId }),
      operation: change.operation,
      path: change.path,
      ...(id !== null && { noteId: id }),
      base: { content: current },
      patch: after === null ? { format: "delete" } : { format: "replace", content: after },
      risk: riskReasons.length > 0 || change.risk === "high" ? "high" : "low",
      ...(change.summary !== undefined && { summary: change.summary }),
      predecessorId: change.id,
    });
    const reasons = [stale, `rebased onto the current note as new pending change ${successor.id}`, ...riskReasons];
    const superseded = proposals.setStatus(change.id, "superseded");
    this.record(superseded, actor, "superseded", currentHash, currentHash, reasons);
    return { change: superseded, outcome: "superseded", reasons, successor };
  }

  private write(change: ChangeProposal, target: string): void {
    if (change.patch.format === "delete") return unlinkSync(target);
    if (change.operation === "create") {
      mkdirSync(dirname(target), { recursive: true });
      // Exclusive create: a file that appeared since the guard ran is never replaced.
      const fd = openSync(target, "wx");
      try {
        writeSync(fd, change.patch.content);
      } finally {
        closeSync(fd);
      }
      return;
    }
    const temp = join(dirname(target), `.${basename(target)}.monocle-${process.pid}.tmp`);
    writeFileSync(temp, change.patch.content, "utf8");
    try {
      renameSync(temp, target);
    } catch (err) {
      unlinkSync(temp);
      throw err;
    }
  }

  /** Ends a change without writing; `noteHash` is the untouched note's current hash. */
  private settle(
    change: ChangeProposal,
    status: "rejected" | "conflicted" | "failed",
    actor: MutationActor,
    reasons: readonly string[],
    noteHash: ContentHash | null,
  ): ChangeDecisionResponse {
    const settled = this.options.proposals.setStatus(change.id, status);
    this.record(settled, actor, status, noteHash, noteHash, reasons);
    return { change: settled, outcome: status, reasons };
  }

  private record(
    change: ChangeProposal,
    actor: MutationActor,
    decision: MutationDecision,
    beforeHash: ContentHash | null,
    afterHash: ContentHash | null,
    reasons: readonly string[] = [],
  ): void {
    const set = this.options.proposals.get(change.changeSetId);
    this.options.mutations.append({
      at: this.now().toISOString(),
      changeId: change.id,
      changeSetId: change.changeSetId,
      executionId: change.executionId,
      ...(set?.conversationId !== undefined && { conversationId: set.conversationId }),
      actor,
      decision,
      operation: change.operation,
      path: change.path,
      ...(change.noteId !== undefined && { noteId: change.noteId }),
      beforeHash,
      afterHash,
      ...(reasons.length > 0 && { reasons }),
      ...gitHead(this.options.index.vaultRoot),
    });
  }
}

/** Commit the vault's Git `HEAD` points at, when the vault root is a plain Git work tree; best effort. */
function gitHead(vaultRoot: string): { gitRef?: string } {
  try {
    const head = readFileSync(join(vaultRoot, ".git", "HEAD"), "utf8").trim();
    const ref = /^ref: (refs\/\S+)$/.exec(head)?.[1];
    if (!ref) return /^[0-9a-f]{40,64}$/.test(head) ? { gitRef: head } : {};
    let sha: string | undefined;
    try {
      sha = readFileSync(join(vaultRoot, ".git", ...ref.split("/")), "utf8").trim();
    } catch {
      const packed = readFileSync(join(vaultRoot, ".git", "packed-refs"), "utf8");
      sha = packed.split("\n").find((l) => l.endsWith(` ${ref}`))?.split(" ")[0];
    }
    return sha && /^[0-9a-f]{40,64}$/.test(sha) ? { gitRef: sha } : {};
  } catch {
    return {};
  }
}
