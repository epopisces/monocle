# IMM-62 — [M5] Verify Monocle MVP end to end and on second host

**Source:** [Linear IMM-62](https://linear.app/immoil/issue/IMM-62/monocle-m5-verify-monocle-mvp-end-to-end-and-on-second-host)  
**Parent:** [IMM-6](../EPIC-IMM-6.md)  
**Linear status (export):** Backlog  
**Priority:** High  
**Labels:** `ready-for-agent`, `AI`, `Feature`  
**Blocked by:** [IMM-48](IMM-48.md), [IMM-49](IMM-49.md), [IMM-50](IMM-50.md), [IMM-51](IMM-51.md), [IMM-52](IMM-52.md), [IMM-53](IMM-53.md), [IMM-54](IMM-54.md), [IMM-55](IMM-55.md), [IMM-56](IMM-56.md), [IMM-57](IMM-57.md), [IMM-58](IMM-58.md), [IMM-59](IMM-59.md), [IMM-60](IMM-60.md), [IMM-61](IMM-61.md)  
**Blocks:** None  

## User story

As an operator, I can reproduce the full create/curate/review/index experience on a second supported machine.

## Scope

Exercise D07.7 acceptance checklist on representative fixture vault; verify sync is external, local config/secret split, portable non-secret settings, companion restart, blocked writes, stale rebases, index rebuild, and read-only first path. Document install/upgrade commands.

## Acceptance criteria

Automated integration suite and manual Obsidian smoke test pass; second host setup documented/tested; no production-vault migration required; known limitations captured.

## Tests / evidence

Add automated tests for specified behaviors plus manual verification where Obsidian/agent runtime is involved. Use fixture vault; do not assume access to real vault before inspection.

## Non-goals

No Microsoft 365 or Top Hat integration; no cross-device proposal/chat sync.

## Architecture references

Monocle MVP specification (D01–D08), M5. Markdown authoritative; Cravat owns execution, Monocle owns knowledge services. Prioritize deterministic operations and minimal custom UI.

## Dependency rationale

Requires: 04 Supply active-note context and restricted read-only vault tools; 05 Configure model, context window and thinking effort in Monocle; 06 Persist and resume local Monocle conversations; 07 Route registered deterministic commands and agentic requests; 08 Create schema-valid notes via existing Curator skill; 09 Persist session-scoped portable change proposals; 10 Validate and apply managed changes with risk policy; 11 Review session changes in native Obsidian diff view; 12 Approve all pending eligible changes in current execution session; 13 Rebase stale changes into new pending proposals; 14 Incrementally index synchronized notes in SQLite FTS5; 15 Query metadata, persistent identities and explicit note relationships; 16 Add configurable optional ChromaDB semantic retrieval; 17 Show compact index health and expandable maintenance controls.

---

## Offline execution record (local, not synchronized to Linear)

- [x] Implementation completed
- [x] Automated checks passed (record command and outcome)
- [x] Acceptance criteria validated (fixture vault; real-vault items listed below as pending manual verification)
- [x] Summary and artifacts committed or handed back for synchronization

**Implementation notes:**

- Branch `epopisces-imm-62-implementation`, based on `refactor` @ 3310376 (still the tip when verified).
- **Config split (D03).** `packages/companion/src/settings.ts` → `resolveCompanionSettings`.
  - **Precedence:** CLI flags > `MONOCLE_*` env > host-local JSON config > portable vault settings.
  - **Host-local config** comes from `--config`, `MONOCLE_CONFIG` or `<dataDir>/config.json`. It is refused if it sits inside the vault.
  - **Portable settings** live in `<vault>/.obsidian/plugins/monocle/portable-settings.json`; the host config can relocate them with `portableSettings`. They are restricted to vault-relative, non-secret keys:
    - `exclude`
    - `writes.reviewAll` / `writes.sensitive`
    - `notes.template` / `notes.folder` / `notes.fields`
  - **Refused in the portable file:** secret-looking keys, host-only keys (`writes.enabled`, `semantic`, renderer, paths), unknown keys and non-vault-relative paths. The companion exits with code 2.
  - **Lists:** `exclude` and `sensitive` are unioned across sources.
  - **CLI:** gains `--config`; its listening line reports `hostConfig` and `portableSettings`.
  - **Tests:** 13 unit tests and 2 process tests.
- **MVP acceptance suite (D07.7).** `test/mvp-acceptance.integration.test.ts` runs on a copy of the fixture vault, with built MCP servers and a scripted agent. It has two scenarios.
  1. **Read-only first path, then the create/curate/review/index loop across a companion restart:**
     - Read-only first path: only `monocle_vault` is offered and the vault is unchanged.
     - With writes enabled: a create auto-applies, a modify and a delete stay pending, and a write to an excluded folder is `not_permitted`.
     - `/search` finds the new note.
     - Conversations and the change set survive a restart.
     - An external edit causes a stale rebase: the change becomes `superseded` with a pending successor.
     - Approve-all skips the successor; accepting it merges both edits.
     - The mutation log is complete.
     - Index health stays healthy and a rebuild reproduces the same counts.
     - The only new vault file is the created note.
  2. **Second host from synced Markdown alone:**
     - Monocle state never appears in the vault.
     - Host B runs the built CLI with its own host-local config and the synced portable settings.
     - B builds an identical index from scratch.
     - B has no conversations or proposals (no cross-device sync).
     - A later sync-originated edit is reconciled on B.
- **Docs.** New `docs/INSTALL.md` covers prerequisites, install, host-local vs portable config, second host (no vault migration), upgrade (index rebuilt on schema change) and known limitations. The README links to it, and its stale "no tools" text is fixed.
- **Checks.**
  - `npm ci && npm run check`: 304/304 passed (17 new).
  - `npm run smoke:obsidian` (Obsidian 1.8.9, fake CLI): 80/80.
  - `MONOCLE_SMOKE_LIVE=1 npm run smoke:obsidian` (Copilot CLI 1.0.104): 55/55.
  - The smoke script was unchanged; the stale-rebase path is covered by the acceptance suite instead.
- **Pending manual verification** (not available on this host):
  - the real vault (schema, size, exclusions);
  - the actual sync tool carrying `.obsidian/plugins/monocle/portable-settings.json`;
  - a genuine second physical machine/OS;
  - Curator `create-obsidian-note` as the note renderer;
  - live Chroma and Ollama semantic retrieval.

