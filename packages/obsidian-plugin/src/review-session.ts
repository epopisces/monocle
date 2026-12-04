import {
  CHANGE_SETS_PATH,
  changeApplyPath,
  changeRejectPath,
  changeSetPath,
  executionApprovePendingPath,
  type ApprovePendingRequest,
  type ApprovePendingResponse,
  type ChangeDecisionResponse,
  type ChangeOutcome,
  type ChangeProposal,
  type ChangeSet,
  type ChangeSetListResponse,
  type ChangeSetSummary,
} from "@monocle/contracts";
import type { FetchLike } from "./execution-client.js";

/**
 * Result of a review decision. `ok` means the companion decided (the outcome may still be `conflicted` or
 * `failed`, with `reasons`, or `superseded` with the rebased `successor`); otherwise the companion refused the
 * request (e.g. 409 already decided or unresolved rebase conflict, 403 writes off).
 */
export type ReviewDecision =
  | {
      readonly ok: true;
      readonly outcome: ChangeOutcome;
      readonly reasons: readonly string[];
      readonly change: ChangeProposal;
      readonly successor?: ChangeProposal;
    }
  | ReviewRefusal;

export interface ReviewRefusal {
  readonly ok: false;
  readonly status: number;
  readonly code: string;
  readonly message: string;
}

/** Result of "Approve all pending": per-change outcomes, or the companion's refusal (e.g. 403 writes off). */
export type BulkApprovalResult = { readonly ok: true; readonly response: ApprovePendingResponse } | ReviewRefusal;

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return undefined;
  }
}

function refusal(status: number, body: unknown): ReviewRefusal {
  const error = (body as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
  return {
    ok: false,
    status,
    code: typeof error?.code === "string" ? error.code : "http_error",
    message: typeof error?.message === "string" ? error.message : `companion returned HTTP ${status}`,
  };
}

export interface ChangeReviewClientOptions {
  readonly endpoint: string;
  readonly fetch: FetchLike;
}

/**
 * Reads change sets from the companion and sends review decisions to it. Obsidian-free so it is testable in
 * Node. It has no way to write notes: the companion's guarded apply is the only mutation path (D06).
 */
export class ChangeReviewClient {
  private readonly endpoint: string;
  private readonly fetch: FetchLike;

  constructor(options: ChangeReviewClientOptions) {
    this.endpoint = options.endpoint;
    this.fetch = options.fetch;
  }

  /** Change set summaries (with per-status counts), most recently updated first. */
  async list(filter: { executionId?: string; conversationId?: string } = {}): Promise<readonly ChangeSetSummary[]> {
    const query = new URLSearchParams();
    if (filter.executionId !== undefined) query.set("executionId", filter.executionId);
    if (filter.conversationId !== undefined) query.set("conversationId", filter.conversationId);
    const qs = query.toString();
    const list = await this.getJson<ChangeSetListResponse>(`${CHANGE_SETS_PATH}${qs ? `?${qs}` : ""}`);
    return Array.isArray(list?.changeSets) ? list.changeSets : [];
  }

  /** The change set of one execution, or `undefined` if it proposed nothing. */
  async changeSetForExecution(executionId: string): Promise<ChangeSet | undefined> {
    const summary = (await this.list({ executionId })).find((s) => s.executionId === executionId);
    return summary ? this.changeSet(summary.id) : undefined;
  }

  async changeSet(id: string): Promise<ChangeSet | undefined> {
    return this.getJson<ChangeSet>(changeSetPath(id));
  }

  /** Asks the companion to approve the pending changes of one execution (IMM-56). Never throws for refusals. */
  async approvePending(executionId: string, changeIds?: readonly string[]): Promise<BulkApprovalResult> {
    const res = await this.fetch(new URL(executionApprovePendingPath(executionId), this.endpoint).href, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(changeIds ? ({ changeIds } satisfies ApprovePendingRequest) : {}),
    });
    const body = await readJson(res);
    return res.ok ? { ok: true, response: body as ApprovePendingResponse } : refusal(res.status, body);
  }

  /** Asks the companion to apply (guarded) or reject one change. Never throws for refusals. */
  async decide(changeId: string, decision: "apply" | "reject"): Promise<ReviewDecision> {
    const path = decision === "apply" ? changeApplyPath(changeId) : changeRejectPath(changeId);
    const res = await this.fetch(new URL(path, this.endpoint).href, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const body = await readJson(res);
    if (res.ok) {
      const decided = body as ChangeDecisionResponse;
      return {
        ok: true,
        outcome: decided.outcome,
        reasons: decided.reasons,
        change: decided.change,
        ...(decided.successor !== undefined && { successor: decided.successor }),
      };
    }
    return refusal(res.status, body);
  }

  private async getJson<T>(path: string): Promise<T | undefined> {
    const res = await this.fetch(new URL(path, this.endpoint).href, { method: "GET" });
    if (res.status === 404) {
      await res.body?.cancel();
      return undefined;
    }
    if (!res.ok) throw new Error(`companion returned HTTP ${res.status}`);
    return (await res.json()) as T;
  }
}

/**
 * User-facing summary of "Approve all pending": the counts, then every change that was not applied with its
 * reasons, so conflicts and failures stay visible for review.
 */
export function describeBulkApproval(result: BulkApprovalResult): string {
  if (!result.ok) return `Monocle: approve all pending failed: ${result.message}`;
  const { counts, results } = result.response;
  if (results.length === 0) return "Monocle: no pending changes to approve.";
  const lines = [
    `Monocle: approve all pending: ${counts.applied} applied, ${counts.skipped} skipped, ${counts.conflicted} conflicted, ${counts.failed} failed`,
  ];
  for (const r of results) {
    if (r.outcome !== "applied") lines.push(`${r.outcome}: ${r.path}${r.reasons.length > 0 ? ` (${r.reasons.join("; ")})` : ""}`);
  }
  return lines.join("\n");
}

/** Old and new text of a change: a created note has no old text, a deleted note no new text. */
export interface ReviewDocuments {
  readonly before: string;
  readonly after: string;
}

export function reviewDocuments(change: ChangeProposal): ReviewDocuments {
  return {
    before: change.base.hash === null ? "" : change.base.content,
    after: change.patch.format === "replace" ? change.patch.content : "",
  };
}

/**
 * Review state for the changes of exactly one execution (D06 "session"). Navigation and decisions never reach
 * changes of other executions.
 */
export class ReviewSession {
  private set: ChangeSet;
  private cursor = 0;

  private constructor(
    private readonly client: ChangeReviewClient,
    set: ChangeSet,
  ) {
    this.set = set;
  }

  /** `undefined` when the execution proposed no changes. */
  static async open(client: ChangeReviewClient, executionId: string): Promise<ReviewSession | undefined> {
    const set = await client.changeSetForExecution(executionId);
    return set && set.changes.length > 0 ? new ReviewSession(client, set) : undefined;
  }

  get executionId(): string {
    return this.set.executionId;
  }

  get changes(): readonly ChangeProposal[] {
    return this.set.changes;
  }

  get current(): ChangeProposal {
    return this.set.changes[this.cursor]!;
  }

  documents(): ReviewDocuments {
    return reviewDocuments(this.current);
  }

  next(): boolean {
    if (this.cursor >= this.set.changes.length - 1) return false;
    this.cursor++;
    return true;
  }

  previous(): boolean {
    if (this.cursor === 0) return false;
    this.cursor--;
    return true;
  }

  /** Moves to a change of this session; `false` (and no move) for any other change. */
  select(changeId: string): boolean {
    const i = this.set.changes.findIndex((c) => c.id === changeId);
    if (i < 0) return false;
    this.cursor = i;
    return true;
  }

  get position(): { readonly index: number; readonly total: number } {
    return { index: this.cursor, total: this.set.changes.length };
  }

  /** Approves the current change; the companion's guarded apply decides whether it is written. */
  accept(): Promise<ReviewDecision> {
    return this.decide("apply");
  }

  reject(): Promise<ReviewDecision> {
    return this.decide("reject");
  }

  /**
   * "Approve all pending" for this execution only. Sends the pending changes this session has shown, so changes
   * proposed since the last load are skipped rather than implicitly accepted; then reloads the change set.
   */
  async approveAllPending(): Promise<BulkApprovalResult> {
    const shown = this.set.changes.filter((c) => c.status === "pending").map((c) => c.id);
    const result = await this.client.approvePending(this.set.executionId, shown);
    await this.reload();
    return result;
  }

  private async decide(decision: "apply" | "reject"): Promise<ReviewDecision> {
    const change = this.current;
    const result = await this.client.decide(change.id, decision);
    if (result.ok && result.successor) {
      // A stale change was re-issued as a new pending change: show that one for review next.
      await this.reload();
      this.select(result.successor.id);
    } else if (result.ok) this.replace(result.change);
    else await this.reload();
    return result;
  }

  /** Re-reads the change set from the companion, keeping the cursor on the same change. */
  async reload(): Promise<void> {
    const currentId = this.current.id;
    const set = await this.client.changeSet(this.set.id);
    if (!set || set.changes.length === 0) return;
    this.set = set;
    if (!this.select(currentId)) this.cursor = Math.min(this.cursor, set.changes.length - 1);
  }

  private replace(change: ChangeProposal): void {
    this.set = { ...this.set, changes: this.set.changes.map((c) => (c.id === change.id ? change : c)) };
  }
}
