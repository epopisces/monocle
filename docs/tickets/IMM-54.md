# IMM-54 — [M3] Validate and apply managed changes with risk policy

**Source:** [Linear IMM-54](https://linear.app/immoil/issue/IMM-54/monocle-m3-validate-and-apply-managed-changes-with-risk-policy)  
**Parent:** [IMM-6](../EPIC-IMM-6.md)  
**Linear status (export):** Backlog  
**Priority:** High  
**Labels:** `ready-for-agent`, `AI`, `Feature`  
**Blocked by:** [IMM-53](IMM-53.md)  
**Blocks:** [IMM-55](IMM-55.md), [IMM-57](IMM-57.md), [IMM-62](IMM-62.md)  

## User story

As a user, low-risk allowed changes apply safely and high-risk edits await review.

## Scope

Implement progressive before/after schema validation, unique ID rule, risk policy, write permissions, optimistic version guards, lightweight mutation records; reject new violations while tolerating unrelated legacy ones.

## Acceptance criteria

Low-risk operation commits; high-risk operation stays pending; duplicate ID and unsafe overwrite rejected; changed note hash prevents unsafe application.

## Tests / evidence

Add automated tests for specified behaviors plus manual verification where Obsidian/agent runtime is involved. Use fixture vault; do not assume access to real vault before inspection.

## Non-goals

Not an OS-enforced sandbox for every trusted direct writer.

## Architecture references

Monocle MVP specification (D01–D08), M3. Markdown authoritative; Cravat owns execution, Monocle owns knowledge services. Prioritize deterministic operations and minimal custom UI.

## Dependency rationale

Requires: 09 Persist session-scoped portable change proposals.

---

## Offline execution record (local, not synchronized to Linear)

- [x] Implementation completed
- [x] Automated checks passed (record command and outcome)
- [x] Acceptance criteria validated
- [x] Summary and artifacts committed or handed back for synchronization

**Implementation notes:**

- **Core `ChangeApplier`** (`packages/monocle-core/src/proposals/change-applier.ts`) runs the IMM-53 proposals through these steps:
  - **Write permissions:** the path must be portable; the operation must be allowed; dot-folders and index-excluded paths are refused; `--exclude` paths are refused; the realpath must stay inside the vault.
  - **Progressive before/after validation:** only *new* violations are rejected (frontmatter, missing ID, duplicate ID). Legacy duplicates and ID-less notes are tolerated.
  - **Unique-ID rule** and **no unsafe overwrite:** a create uses an exclusive open, and `path_exists` is checked case-insensitively.
  - **Risk policy (D06):** a delete, a rewrite of existing text, or a sensitive path is high risk. Creates and appends are low risk and auto-apply.
  - **Optimistic base-hash guard:** at commit, a changed note becomes `conflicted` and is left untouched.
  - **Lightweight `MutationLog`:** `<dataDir>/mutations.jsonl` stores one record per decision, with actor, before/after hashes and the git HEAD.
- **Agent writes** go through a separate MCP server, `monocle_changes` (`propose_change`). `monocle_vault` stays read-only.
  - The companion offers the server only when `--writes` is set.
  - Each execution gets a per-execution token, sent in the `x-monocle-execution-token` header, so proposals are attributed to their execution and conversation.
- **Routes:**
  - `POST /v1/changes` (agent)
  - `POST /v1/changes/{id}/apply` and `/reject` (user decision)
- **CLI flags:** `--writes`, `--review-all`, `--sensitive`.
- **Tests:**
  - `packages/monocle-core/test/change-applier.test.ts` (9) runs against a copy of the fixture vault.
  - `packages/companion/test/guarded-changes.test.ts` (4) runs end to end: a fake agent launches the built `monocle_changes` server and proposes against the fixture vault.
- **Checks:** `npm ci && npm run check` passed 268/268, and `npm run smoke:obsidian` passed 60/60 (fake CLI).
- **Manual verification** against the live agent and Obsidian review UI is left to IMM-55, which owns the UI.
- **Not yet done:** there is no OS-level sandbox (non-goal), and no GET route for mutation records.
