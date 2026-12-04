# IMM-57 — [M3] Rebase stale changes into new pending proposals

**Source:** [Linear IMM-57](https://linear.app/immoil/issue/IMM-57/monocle-m3-rebase-stale-changes-into-new-pending-proposals)  
**Parent:** [IMM-6](../EPIC-IMM-6.md)  
**Linear status (export):** Backlog  
**Priority:** High  
**Labels:** `ready-for-agent`, `AI`, `Feature`  
**Blocked by:** [IMM-54](IMM-54.md), [IMM-55](IMM-55.md)  
**Blocks:** [IMM-62](IMM-62.md)  

## User story

As a user, I get a new reviewable change when the note has moved ahead since proposal generation.

## Scope

Detect source hash mismatch; try deterministic three-way rebase against current content; optionally request Cravat reconciliation for ambiguous cases; generate new proposal ID and lineage, never transfer prior approval.

## Acceptance criteria

Original proposal marked superseded; new proposal targets current hash; approved predecessor does not authorize successor; ambiguous merge remains pending.

## Tests / evidence

Add automated tests for specified behaviors plus manual verification where Obsidian/agent runtime is involved. Use fixture vault; do not assume access to real vault before inspection.

## Non-goals

No silent force overwrite or distributed locking.

## Architecture references

Monocle MVP specification (D01–D08), M3. Markdown authoritative; Cravat owns execution, Monocle owns knowledge services. Prioritize deterministic operations and minimal custom UI.

## Dependency rationale

Requires: 10 Validate and apply managed changes with risk policy; 11 Review session changes in native Obsidian diff view.

---

## Offline execution record (local, not synchronized to Linear)

- [x] Implementation completed
- [x] Automated checks passed (record command and outcome)
- [x] Acceptance criteria validated
- [x] Summary and artifacts committed or handed back for synchronization

**Implementation notes:**

- **Detection:** `ChangeApplier.commit` (the guarded apply behind `POST /v1/changes/{id}/apply`) compares the note's current hash with `change.base.hash`. A mismatch on a `modify`/`delete` whose note still exists is now rebased instead of being settled `conflicted`. A `create` whose path now exists, or a `modify`/`delete` whose note is gone, stays `conflicted` (nothing to rebase onto; never overwritten).
- **Rebase** (`packages/monocle-core/src/proposals/three-way-merge.ts`): deterministic line-based diff3 of base → proposed onto base → current. One-sided changes are taken, identical changes are taken once, and regions both sides changed differently (including adjacent lines) are conflicts that keep both versions between `<<<<<<< current note` / `=======` / `>>>>>>> proposed change` (`REBASE_CONFLICT_MARKERS` in contracts). A stale `delete` is re-issued as a delete of the current content.
- **Lineage:** the successor is a new proposal (new ID) in the same execution's change set with `predecessorId` = the stale change, `base` = the current note, and is **always `pending`**, even when low-risk with auto-apply on. The stale change becomes `superseded`, with a `superseded` mutation record (before = after = current hash). The apply response is `outcome: "superseded"` with `successor`. The approval of the predecessor never authorizes the successor.
- **Ambiguous merges** stay pending: the successor is high-risk with a "conflicting region" reason, and `apply` refuses it with `unresolved_conflict` (HTTP 409) without deciding it, so it stays pending until the user rejects it. A clean rebase that would introduce a validation violation (e.g. duplicate ID) settles the stale change `conflicted` instead.
- **Cravat reconciliation** for ambiguous cases (optional in the ticket) is not implemented: the user rejects the marked successor and asks the agent again.
- **Plugin:** `ReviewSession.accept()` reloads the change set and moves to the successor when the outcome is `superseded`, so the user reviews current → rebased content next.
- **Contracts:** `ChangeOutcome` and `MutationDecision` gain `superseded`; `ChangeDecisionResponse.successor?`; `ChangeRejectionCode` gains `unresolved_conflict`. `CONTRACT_VERSION` and the change-set format version are unchanged (additive).
- **Tests:** `packages/monocle-core/test/change-applier.test.ts` (clean rebase + apply of successor, low-risk successor not auto-applied, ambiguous successor refused and still pending, stale delete, deleted note stays conflicted), `three-way-merge.test.ts`, `packages/companion/test/guarded-changes.test.ts` (route outcome, successor in the same change set, 409 `unresolved_conflict`), `test/plugin-companion-review.integration.test.ts` (review moves to the successor).
- **Checks:** `npm ci && npm run check`: 281/281 passed; `npm run smoke:obsidian`: 73/73 passed (fake CLI; the smoke script itself is unchanged).

