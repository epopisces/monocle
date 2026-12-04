/**
 * Session-scoped portable change proposals (IMM-53).
 *
 * A change set groups the proposed note changes produced by **one** Cravat execution (the "agent execution
 * session" of D06). Proposals are Monocle-owned, stored machine-locally (never in the vault) and never ingested
 * into the authoritative note index; applying them is a separate guarded step (IMM-54).
 *
 * The portable serialized form is {@link PortableChangeSet}. It carries only vault-relative paths and content, so a
 * change set can later move between hosts; synchronization itself is out of MVP scope.
 */

export const CHANGE_SETS_PATH = "/v1/change-sets";

export function changeSetPath(changeSetId: string): string {
  return `${CHANGE_SETS_PATH}/${encodeURIComponent(changeSetId)}`;
}

/** `format` of {@link PortableChangeSet}. */
export const CHANGE_SET_FORMAT = "monocle.change-set";
/** Bump on incompatible changes to the serialized shape. */
export const CHANGE_SET_FORMAT_VERSION = 1;

/**
 * - `create`: a new note at `path` (which must not exist);
 * - `modify`: replace the content of an existing note;
 * - `delete`: remove an existing note.
 */
export type ChangeOperation = "create" | "modify" | "delete";

/** Proposer's risk classification (D06). `low` may apply without review where policy allows; `high` needs review. */
export type ChangeRisk = "low" | "high";

/**
 * - `pending`: awaiting decision;
 * - `applied`: written to the vault;
 * - `rejected`: declined by the user;
 * - `conflicted`: the note no longer matches `base` (stale);
 * - `failed`: application was attempted and failed;
 * - `superseded`: replaced by a rebased proposal (see {@link ChangeProposal.predecessorId}).
 *
 * Only `pending` proposals can change status.
 */
export type ChangeStatus = "pending" | "applied" | "rejected" | "conflicted" | "failed" | "superseded";

/** `sha256:` followed by the lowercase hex SHA-256 of the UTF-8 content (no line-ending normalization). */
export type ContentHash = `sha256:${string}`;

/**
 * Note state the proposal was made against. `hash: null` means the note must not exist (`create`). For `modify`
 * and `delete`, `content` is the base text itself, so a reviewer can diff against it and a stale proposal can be
 * rebased even after the note changed on disk.
 */
export type ChangeBase = { readonly hash: null } | { readonly hash: ContentHash; readonly content: string };

/** `replace`: the complete proposed note content. `delete`: remove the note. */
export type ChangePatch = { readonly format: "replace"; readonly content: string } | { readonly format: "delete" };

export interface ChangeProposal {
  readonly id: string;
  readonly changeSetId: string;
  readonly executionId: string;
  readonly operation: ChangeOperation;
  /** Vault-relative, `/`-separated Markdown path. */
  readonly path: string;
  /** Persistent note ID (frontmatter), when the note has or will get one. */
  readonly noteId?: string;
  readonly base: ChangeBase;
  readonly patch: ChangePatch;
  readonly risk: ChangeRisk;
  readonly status: ChangeStatus;
  /** One-line human summary of the change. */
  readonly summary?: string;
  /** Proposal this one was rebased from (IMM-57). */
  readonly predecessorId?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** All proposals of one execution. Body of `GET {@link changeSetPath}(id)`. */
export interface ChangeSet {
  readonly id: string;
  readonly executionId: string;
  /** Conversation the execution belongs to, when known. */
  readonly conversationId?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Oldest first. */
  readonly changes: readonly ChangeProposal[];
}

export interface PortableChangeSet {
  readonly format: typeof CHANGE_SET_FORMAT;
  readonly version: typeof CHANGE_SET_FORMAT_VERSION;
  readonly changeSet: ChangeSet;
}

export interface ChangeSetSummary {
  readonly id: string;
  readonly executionId: string;
  readonly conversationId?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly counts: Readonly<Record<ChangeStatus, number>>;
}

/**
 * Body of `GET {@link CHANGE_SETS_PATH}`, optionally filtered by `?executionId=` and/or `?conversationId=`;
 * most recently updated first.
 */
export interface ChangeSetListResponse {
  readonly changeSets: readonly ChangeSetSummary[];
}

// --- Guarded application (IMM-54) ---------------------------------------------------------------------------

/** `POST` here (agent toolset only, with {@link EXECUTION_TOKEN_HEADER}) to propose a change: {@link ProposeChangeRequest}. */
export const CHANGES_PATH = "/v1/changes";
/** Header carrying the per-execution secret the companion gives the agent's change toolset. */
export const EXECUTION_TOKEN_HEADER = "x-monocle-execution-token";

/**
 * `POST` here (agent toolset only, with {@link EXECUTION_TOKEN_HEADER}): ranked note search over the companion's
 * index (FTS5, fused with semantic results when enabled), for the agent's `search_notes` tool.
 */
export const VAULT_SEARCH_PATH = "/v1/vault/search";

export interface VaultSearchRequest {
  readonly query: string;
  readonly limit?: number;
}

export interface VaultSearchResponse {
  /** Best first; never notes the companion excludes. */
  readonly hits: readonly { readonly path: string; readonly snippet: string }[];
}

export function changePath(changeId: string): string {
  return `${CHANGES_PATH}/${encodeURIComponent(changeId)}`;
}
/** `POST` (JSON body `{}`) approves and applies one pending change: {@link ChangeDecisionResponse}. */
export function changeApplyPath(changeId: string): string {
  return `${changePath(changeId)}/apply`;
}
/** `POST` (JSON body `{}`) rejects one pending change: {@link ChangeDecisionResponse}. */
export function changeRejectPath(changeId: string): string {
  return `${changePath(changeId)}/reject`;
}

/** What an agent sends to propose a change; the companion reads the base note itself. */
export interface ProposeChangeRequest {
  readonly operation: ChangeOperation;
  readonly path: string;
  /** Full proposed note content (`create`, `modify`). */
  readonly content?: string;
  readonly summary?: string;
  /** The agent may raise the risk to `high`; it can never lower the policy's classification. */
  readonly risk?: ChangeRisk;
}

/**
 * - `applied`: written to the vault (auto-applied low-risk change, or an approved one);
 * - `pending`: recorded for review;
 * - `rejected` / `conflicted` / `failed`: see {@link ChangeStatus};
 * - `superseded` (IMM-57): the approved change was stale, so it was not written; it was rebased onto the note's
 *   current content and re-issued as {@link ChangeDecisionResponse.successor}, a new `pending` change that the
 *   approval does not cover.
 */
export type ChangeOutcome = "applied" | "pending" | "rejected" | "conflicted" | "failed" | "superseded";

/** Body of `POST {@link CHANGES_PATH}`, `.../apply` and `.../reject`. */
export interface ChangeDecisionResponse {
  readonly change: ChangeProposal;
  readonly outcome: ChangeOutcome;
  /** Why the change was classified high-risk, or why it conflicted/failed/was superseded. */
  readonly reasons: readonly string[];
  /** With outcome `superseded`: the rebased change (`predecessorId` = `change.id`), always `pending`. */
  readonly successor?: ChangeProposal;
}

/** Marker lines framing an unresolved region in an ambiguous rebase; such a change cannot be applied. */
export const REBASE_CONFLICT_MARKERS = {
  current: "<<<<<<< current note",
  separator: "=======",
  proposed: ">>>>>>> proposed change",
} as const;

/** Why a proposal was refused outright (nothing recorded) or why an approved change failed validation. */
export type ChangeRejectionCode =
  | "invalid_change"
  | "not_permitted"
  | "path_exists"
  | "not_found"
  | "duplicate_id"
  | "missing_id"
  | "frontmatter_invalid"
  | "unresolved_conflict";

/** Who decided: the agent's own low-risk auto-apply, or the user. */
export type MutationActor = "agent" | "user";
export type MutationDecision = "auto-applied" | "approved" | "rejected" | "conflicted" | "failed" | "superseded";

/**
 * Lightweight managed mutation record (D06 "minimal change history"): one per decision on a change. Not an audit
 * subsystem; Git/filesystem history stays the version history. Hashes are {@link ContentHash}es of the note before
 * and after (null = absent); a rejected/conflicted/failed change has `afterHash` equal to the untouched note.
 * A user command that writes directly (`/new-note`) is recorded as the user approving its own `create`, with
 * `command` set and no change set or execution.
 */
export interface MutationRecord {
  readonly id: string;
  readonly at: string;
  /** The change decided; for a direct user command, a fresh ID for that one write. */
  readonly changeId: string;
  /** Absent for direct user commands. */
  readonly changeSetId?: string;
  /** Absent for direct user commands. */
  readonly executionId?: string;
  /** The deterministic command that wrote directly, e.g. `new-note`. */
  readonly command?: string;
  readonly conversationId?: string;
  readonly actor: MutationActor;
  readonly decision: MutationDecision;
  readonly operation: ChangeOperation;
  readonly path: string;
  readonly noteId?: string;
  readonly beforeHash: ContentHash | null;
  readonly afterHash: ContentHash | null;
  readonly reasons?: readonly string[];
  /** Vault Git `HEAD` commit at decision time, when the vault is a Git work tree. */
  readonly gitRef?: string;
}

// --- Approve all pending of one execution (IMM-56) -----------------------------------------------------------

/**
 * `POST` (JSON {@link ApprovePendingRequest}) approves the pending changes of exactly one execution, each through
 * the guarded apply: {@link ApprovePendingResponse}. Changes of other executions are never touched.
 */
export function executionApprovePendingPath(executionId: string): string {
  return `/v1/executions/${encodeURIComponent(executionId)}/approve-pending`;
}

export interface ApprovePendingRequest {
  /**
   * The pending changes the user was shown. Pending changes not listed (proposed after the review started) are
   * skipped. Omitted: every pending change of the execution as it is now.
   */
  readonly changeIds?: readonly string[];
}

/**
 * - `applied`: written through the guarded apply;
 * - `skipped`: left `pending` for individual review (rebased proposal, or not in the reviewed snapshot),
 *   already decided, or `superseded` by the approval (IMM-57: stale, re-issued as a new pending successor that this
 *   pass does not approve) or refused as an `unresolved_conflict`;
 * - `conflicted` / `failed`: the guarded apply refused it; `reasons` say why. A change the write policy refuses
 *   stays `pending` (`failed` here, with the error).
 */
export type BulkApprovalOutcome = "applied" | "skipped" | "conflicted" | "failed";

export interface BulkApprovalItem {
  readonly changeId: string;
  readonly path: string;
  readonly operation: ChangeOperation;
  readonly outcome: BulkApprovalOutcome;
  readonly reasons: readonly string[];
}

/** Body of `POST {@link executionApprovePendingPath}`; `results` in change-set order. */
export interface ApprovePendingResponse {
  readonly executionId: string;
  /** `null` when the execution proposed nothing. */
  readonly changeSetId: string | null;
  readonly results: readonly BulkApprovalItem[];
  readonly counts: Readonly<Record<BulkApprovalOutcome, number>>;
}

/** Vault-relative, `/`-separated `.md` path without drive, root, empty, `.` or `..` segments. */
export function isPortableNotePath(path: string): boolean {
  if (!path.toLowerCase().endsWith(".md") || /^[a-zA-Z]:|\\|^\//.test(path)) return false;
  return path.split("/").every((s) => s !== "" && s !== "." && s !== "..");
}
