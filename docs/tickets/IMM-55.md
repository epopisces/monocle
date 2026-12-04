# IMM-55 — [M3] Review session changes in native Obsidian diff view

**Source:** [Linear IMM-55](https://linear.app/immoil/issue/IMM-55/monocle-m3-review-session-changes-in-native-obsidian-diff-view)  
**Parent:** [IMM-6](../EPIC-IMM-6.md)  
**Linear status (export):** Backlog  
**Priority:** High  
**Labels:** `ready-for-agent`, `AI`, `Feature`  
**Blocked by:** [IMM-53](IMM-53.md), [IMM-54](IMM-54.md)  
**Blocks:** [IMM-56](IMM-56.md), [IMM-57](IMM-57.md), [IMM-62](IMM-62.md)  

## User story

As a user, I can inspect and act on changes from my current session in Obsidian.

## Scope

Use maintained CodeMirror/editor diff primitives for inline and side-by-side preview; previous/next navigation; accept/reject individual proposal changes; companion retains mutation authority.

## Acceptance criteria

Each changed document displays old/new correctly; navigation is session-scoped; individual approval/rejection persists; no raw file rewrite from UI bypasses guard.

## Tests / evidence

Add automated tests for specified behaviors plus manual verification where Obsidian/agent runtime is involved. Use fixture vault; do not assume access to real vault before inspection.

## Non-goals

Do not recreate complete VS Code editor or depend on community diff plugin.

## Architecture references

Monocle MVP specification (D01–D08), M3. Markdown authoritative; Cravat owns execution, Monocle owns knowledge services. Prioritize deterministic operations and minimal custom UI.

## Dependency rationale

Requires: 09 Persist session-scoped portable change proposals; 10 Validate and apply managed changes with risk policy.

---

## Offline execution record (local, not synchronized to Linear)

- [x] Implementation completed
- [x] Automated checks passed (record command and outcome)
- [x] Acceptance criteria validated
- [x] Summary and artifacts committed or handed back for synchronization

**Implementation notes:**

- **Review model** (`packages/obsidian-plugin/src/review-session.ts`) has no Obsidian dependency.
  - `ChangeReviewClient` wraps the existing companion routes from IMM-53/54: `GET /v1/change-sets` and `/{id}`, and `POST /v1/changes/{id}/apply|reject`. Refusals come back as results; it does not throw.
  - `ReviewSession` is limited to one Cravat execution, which is the "session".
    - Navigation (`next`, `previous`, `select`) covers that execution's change set only. `select` refuses changes from other executions.
    - `documents()` returns old as the base content (`""` for a create) and new as the patch content (`""` for a delete).
    - `accept()` and `reject()` go through the companion, which keeps mutation authority (permissions, validation, risk policy, base-hash guard). A 409 or other refusal reloads the session from the companion.
- **Diff view** (`review-view.ts`): `MonocleReviewView` is an `ItemView` in the document area, with read-only CodeMirror editors.
  - Inline mode uses `unifiedMergeView` and side-by-side mode uses `MergeView` from the maintained `@codemirror/merge`. No community diff plugin is used.
  - The toolbar has previous/next change, previous/next hunk, a mode toggle, accept, reject and refresh.
  - After a decision, the view moves to the next pending change.
  - The UI never writes vault files itself.
- **Bundle:** Obsidian's shared `@codemirror/*` and `@lezer/*` modules stay external, so there is a single state instance. `@codemirror/merge` is bundled.
- **Entry points:**
  - the panel's **Review changes (N pending)** button, for live turns and transcript turns;
  - the palette command `monocle:review-changes`. It uses the current execution, or falls back to the newest change set of the stored conversation.
- **Tests:**
  - `test/plugin-companion-review.integration.test.ts` has 6 tests against a real companion. They cover old/new for modify, create and delete, session-scoped navigation, persisted accept and reject, a stale base that ends up `conflicted` with the file untouched, and an already-decided change that reloads.
  - `packages/obsidian-plugin/test/bundle.test.ts` checks that the bundle's runtime requires are only `obsidian` and Obsidian's CodeMirror modules.
- **Checks:**
  - `npm ci && npm run check` passed 274/274.
  - `npm run smoke:obsidian` passed 73/73 (fake CLI, Obsidian 1.8.9). The fake agent proposes a modify and a create. The panel button opens the review in the root split. The smoke test checks the inline and side-by-side diffs and the read-only editor, then:
    - navigates next/previous and confirms navigation stops at the last change;
    - accepts the modify, which applies Home.md;
    - rejects the create, which writes no file;
    - confirms other notes are unchanged and the companion counts are applied 1 / rejected 1;
    - confirms the palette command reopens the review.
- **Not yet done:**
  - approve-all (IMM-56);
  - rebasing a conflicted change (IMM-57);
  - Markdown syntax highlighting in the diff;
  - the current execution is held in memory only.

