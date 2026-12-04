import type { ApprovePendingResponse, BulkApprovalItem, BulkApprovalOutcome, ChangeProposal } from "@monocle/contracts";
import { ChangeRejectedError, type ChangeApplier } from "./change-applier.js";
import type { ProposalStore } from "./proposal-store.js";

export interface BulkApprovalDeps {
  readonly applier: Pick<ChangeApplier, "apply">;
  readonly proposals: Pick<ProposalStore, "changeSetForExecution">;
}

export interface ApprovePendingOptions {
  /** The pending changes the user reviewed; other pending changes are skipped. Omitted: all pending changes. */
  readonly changeIds?: readonly string[];
}

/**
 * "Approve All Pending" for one execution session (D06, IMM-56). Each eligible change goes through the guarded
 * apply on its own, so one conflict or failure never stops the rest. Rebased proposals (with a predecessor) and
 * changes proposed after the user's snapshot are never implicitly accepted; they stay pending. The change list is
 * snapshotted first, so successors re-issued by a stale approval (IMM-57, `superseded`) are not approved in the
 * same pass; `superseded` and `unresolved_conflict` count as skipped.
 */
export function approvePendingChanges(deps: BulkApprovalDeps, executionId: string, options: ApprovePendingOptions = {}): ApprovePendingResponse {
  const set = deps.proposals.changeSetForExecution(executionId);
  const reviewed = options.changeIds ? new Set(options.changeIds) : undefined;
  const results: BulkApprovalItem[] = [];
  for (const change of [...(set?.changes ?? [])]) {
    if (change.status !== "pending") {
      if (reviewed?.has(change.id)) results.push(item(change, "skipped", [`already ${change.status}`]));
      continue;
    }
    if (change.predecessorId !== undefined) {
      results.push(item(change, "skipped", ["rebased proposal; review it individually"]));
    } else if (reviewed && !reviewed.has(change.id)) {
      results.push(item(change, "skipped", ["proposed after the review started; review it individually"]));
    } else {
      results.push(approve(deps.applier, change));
    }
  }
  const counts: Record<BulkApprovalOutcome, number> = { applied: 0, skipped: 0, conflicted: 0, failed: 0 };
  for (const r of results) counts[r.outcome]++;
  return { executionId, changeSetId: set?.id ?? null, results, counts };
}

function approve(applier: Pick<ChangeApplier, "apply">, change: ChangeProposal): BulkApprovalItem {
  try {
    const decided = applier.apply(change.id);
    if (decided.outcome === "superseded") return item(change, "skipped", decided.reasons);
    const outcome = decided.outcome === "applied" || decided.outcome === "conflicted" ? decided.outcome : "failed";
    return item(change, outcome, decided.reasons);
  } catch (err) {
    if (err instanceof ChangeRejectedError && err.code === "unresolved_conflict") return item(change, "skipped", [err.message]);
    return item(change, "failed", [err instanceof Error ? err.message : String(err)]);
  }
}

function item(change: ChangeProposal, outcome: BulkApprovalOutcome, reasons: readonly string[]): BulkApprovalItem {
  return { changeId: change.id, path: change.path, operation: change.operation, outcome, reasons: [...reasons] };
}
