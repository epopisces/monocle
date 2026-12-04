# IMM-56 — [M3] Approve all pending eligible changes in current execution session

**Source:** [Linear IMM-56](https://linear.app/immoil/issue/IMM-56/monocle-m3-approve-all-pending-eligible-changes-in-current-execution-session)  
**Parent:** [IMM-6](../EPIC-IMM-6.md)  
**Linear status (export):** Backlog  
**Priority:** High  
**Labels:** `ready-for-agent`, `AI`, `Feature`  
**Blocked by:** [IMM-55](IMM-55.md)  
**Blocks:** [IMM-62](IMM-62.md)  

## User story

As a user, I can approve the remaining pending changes from one execution in one action.

## Scope

Implement explicit session-scoped bulk approval; call guarded writes for eligible changes; summarize applied/skipped/conflicted/failed; ensure new rebased proposals are not implicitly accepted.

## Acceptance criteria

Bulk approve touches only selected execution ID; other sessions untouched; partial results shown; errors retained for review.

## Tests / evidence

Add automated tests for specified behaviors plus manual verification where Obsidian/agent runtime is involved. Use fixture vault; do not assume access to real vault before inspection.

## Non-goals

No vault-wide approve-all.

## Architecture references

Monocle MVP specification (D01–D08), M3. Markdown authoritative; Cravat owns execution, Monocle owns knowledge services. Prioritize deterministic operations and minimal custom UI.

## Dependency rationale

Requires: 11 Review session changes in native Obsidian diff view.

---

## Offline execution record (local, not synchronized to Linear)

- [x] Implementation completed
- [x] Automated checks passed (record command and outcome)
- [x] Acceptance criteria validated
- [x] Summary and artifacts committed or handed back for synchronization

**Implementation notes:**

- **Contract** (`packages/contracts/src/proposals.ts`):
  - `POST /v1/executions/{executionId}/approve-pending` (`executionApprovePendingPath`), with body `{changeIds?}` holding the pending changes the user was shown.
  - It returns `ApprovePendingResponse`: `results` per change (`applied | skipped | conflicted | failed` plus `reasons`) and `counts`.
- **Core** (`packages/monocle-core/src/proposals/bulk-approval.ts`):
  - `approvePendingChanges` walks only the execution's own change set and sends each pending change through the existing guarded `ChangeApplier.apply`, so one conflict or failure does not stop the rest.
  - Rebased successors (`predecessorId`) and pending changes missing from the snapshot are **skipped** and stay pending (D06: they are never implicitly accepted).
  - A policy refusal is reported as `failed`, and the change stays pending.
  - Conflicted and failed changes keep their status, and their mutation records keep the reasons, so they remain available for review.
- **Companion:** the route requires a JSON content-type, returns 403 when writes are off, and returns 200 with an empty result for an execution without changes.
- **Plugin:**
  - `ChangeReviewClient.approvePending` and `ReviewSession.approveAllPending()` send the session's pending snapshot and then reload.
  - `describeBulkApproval` builds the summary.
  - The review view's **Approve all pending (N)** button shows a sticky Notice with the counts and every change that was not applied, with its reasons.
- **Tests:**
  - `packages/monocle-core/test/bulk-approval.test.ts` (4 tests): scoping to the execution, partial results, skipping rebased and late changes, a policy refusal leaving the change pending, and an empty execution.
  - `test/plugin-companion-review.integration.test.ts` (+2 tests): against a real companion, applied and skipped outcomes (stale modify superseded, with a pending successor; late proposal), the other execution untouched, the summary text, and 403 when writes are off.
- **Checks:**
  - `npm ci && npm run check` passed 287/287 (after merging origin/refactor 864bdf8 with IMM-57; a stale modify is now `superseded` by IMM-57 and approve-all reports it as `skipped`, as it does an `unresolved_conflict` refusal; the rebased successor stays pending).
  - `npm run smoke:obsidian` passed 80/80 (fake CLI, Obsidian 1.8.9). A new IMM-56 section has a second execution propose two notes, one of which already exists on disk. Approve all then reports 1 applied and 1 conflicted, never overwrites the existing note, disables the button, and leaves the IMM-55 execution's counts unchanged.
- **Not done (non-goals or later):** vault-wide approve-all; a palette command; a "bulk" marker on mutation records.