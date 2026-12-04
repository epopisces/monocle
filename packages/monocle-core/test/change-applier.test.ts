import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChangeApplier, MutationLog, ProposalStore, contentHash, openNoteIndex, type NoteIndex, type WritePolicy } from "@monocle/core";

const fixtureVault = fileURLToPath(new URL("../../../fixtures/vault/", import.meta.url));
const session = { executionId: "exec-1", conversationId: "conv-1" };

let work: string;
let vault: string;
let index: NoteIndex;
let proposals: ProposalStore;
let mutations: MutationLog;

beforeEach(async () => {
  work = mkdtempSync(join(tmpdir(), "monocle-apply-"));
  vault = join(work, "vault");
  cpSync(fixtureVault, vault, { recursive: true });
  index = openNoteIndex({ vaultRoot: vault, dbPath: join(work, "index.db"), excludeFolders: ["templates"] });
  index.reconcile();
  proposals = await ProposalStore.open();
  mutations = await MutationLog.open();
});

afterEach(() => {
  index.close();
  rmSync(work, { recursive: true, force: true });
});

const applier = (policy: WritePolicy = {}) => new ChangeApplier({ index, proposals, mutations, policy });
const read = (path: string) => readFileSync(join(vault, path), "utf8");
const newNote = (id: string, title: string) => `---\nid: ${id}\ntitle: ${title}\n---\n# ${title}\n`;

describe("change applier", () => {
  it("commits a low-risk create immediately and records the mutation", () => {
    const result = applier().propose({ ...session, operation: "create", path: "inbox/Harbor.md", content: newNote("fx-0100", "Harbor") });

    expect(result).toMatchObject({ outcome: "applied", change: { status: "applied", risk: "low", noteId: "fx-0100" } });
    expect(read("inbox/Harbor.md")).toBe(newNote("fx-0100", "Harbor"));
    expect(index.findById("fx-0100").map((n) => n.path)).toEqual(["inbox/Harbor.md"]);
    expect(mutations.list()).toEqual([
      expect.objectContaining({
        changeId: result.change.id,
        executionId: "exec-1",
        decision: "auto-applied",
        actor: "agent",
        operation: "create",
        path: "inbox/Harbor.md",
        noteId: "fx-0100",
        beforeHash: null,
        afterHash: contentHash(newNote("fx-0100", "Harbor")),
      }),
    ]);
  });

  it("keeps a high-risk rewrite pending against the note as read, and applies it only when the user approves", () => {
    const path = "people/Ada Example.md";
    const before = read(path);
    const rewritten = before.replace(/\n[^\n]*\n?$/, "\nRewritten closing line.\n");

    const proposed = applier().propose({ ...session, operation: "modify", path, content: rewritten });

    expect(proposed).toMatchObject({ outcome: "pending", change: { status: "pending", risk: "high", base: { hash: contentHash(before) } } });
    expect(proposed.reasons).toEqual([expect.stringContaining("removes or rewrites existing text")]);
    expect(read(path)).toBe(before);
    expect(mutations.list()).toEqual([]);

    const approved = applier().apply(proposed.change.id);

    expect(approved).toMatchObject({ outcome: "applied", change: { status: "applied" } });
    expect(read(path)).toBe(rewritten);
    expect(mutations.list()).toEqual([
      expect.objectContaining({ decision: "approved", actor: "user", beforeHash: contentHash(before), afterHash: contentHash(rewritten), noteId: "fx-0001" }),
    ]);
  });

  it("rebases an approved but stale change into a new pending successor instead of writing it", () => {
    const path = "people/Ada Example.md";
    const sentence = "Synthetic person. Leads [[Project Lantern]] and proposed [[2026-01 Adopt Fixture Vaults|the fixture decision]].";
    const original = read(path);
    const proposed = applier().propose({
      ...session,
      operation: "modify",
      path,
      content: original.replace(sentence, "Synthetic person who leads [[Project Lantern]]."),
    });
    const edited = original.replace("  - fixture\n", "  - fixture\n  - reviewed\n");
    writeFileSync(join(vault, path), edited);

    const result = applier().apply(proposed.change.id);

    expect(result).toMatchObject({ outcome: "superseded", change: { id: proposed.change.id, status: "superseded" } });
    expect(read(path)).toBe(edited);
    const merged = edited.replace(sentence, "Synthetic person who leads [[Project Lantern]].");
    expect(result.successor).toMatchObject({
      status: "pending",
      predecessorId: proposed.change.id,
      changeSetId: proposed.change.changeSetId,
      executionId: "exec-1",
      operation: "modify",
      path,
      base: { hash: contentHash(edited), content: edited },
      patch: { format: "replace", content: merged },
    });
    expect(result.successor!.id).not.toBe(proposed.change.id);
    expect(mutations.list()).toEqual([
      expect.objectContaining({ changeId: proposed.change.id, decision: "superseded", actor: "user", beforeHash: contentHash(edited), afterHash: contentHash(edited) }),
    ]);

    expect(applier().apply(result.successor!.id)).toMatchObject({ outcome: "applied", change: { status: "applied" } });
    expect(read(path)).toBe(merged);
  });

  it("never auto-applies a rebased successor, even when it is low-risk and auto-apply is on", () => {
    const path = "people/Ada Example.md";
    const original = read(path);
    const proposed = applier({ autoApply: false }).propose({ ...session, operation: "modify", path, content: `${original}\nAppended by the agent.\n` });
    const edited = original.replace("# Ada Example\n", "# Ada Example (edited)\n");
    writeFileSync(join(vault, path), edited);

    const result = applier().apply(proposed.change.id);

    expect(result.outcome).toBe("superseded");
    expect(result.successor).toMatchObject({ status: "pending", risk: "low", patch: { content: `${edited}\nAppended by the agent.\n` } });
    expect(read(path)).toBe(edited);
  });

  it("keeps an ambiguous rebase pending with both versions marked, and refuses to apply it until resolved", () => {
    const path = "people/Ada Example.md";
    const original = read(path);
    const proposed = applier().propose({ ...session, operation: "modify", path, content: original.replace("Synthetic person.", "Agent wording.") });
    const edited = original.replace("Synthetic person.", "User wording.");
    writeFileSync(join(vault, path), edited);

    const result = applier().apply(proposed.change.id);

    expect(result).toMatchObject({ outcome: "superseded", change: { status: "superseded" } });
    expect(result.successor).toMatchObject({ status: "pending", risk: "high", base: { hash: contentHash(edited) } });
    const after = (result.successor!.patch as { content: string }).content;
    expect(after).toContain("<<<<<<< current note\nUser wording.");
    expect(after).toContain("=======\nAgent wording.");
    expect(after).toContain(">>>>>>> proposed change\n");
    expect(result.reasons).toEqual(expect.arrayContaining([expect.stringContaining("1 conflicting region")]));

    expect(() => applier().apply(result.successor!.id)).toThrow(expect.objectContaining({ code: "unresolved_conflict" }));
    expect(proposals.getChange(result.successor!.id)!.status).toBe("pending");
    expect(read(path)).toBe(edited);

    expect(applier().reject(result.successor!.id).outcome).toBe("rejected");
  });

  it("rebases a stale delete onto the current note and keeps it pending", () => {
    const path = "people/Ada Example.md";
    const proposed = applier().propose({ ...session, operation: "delete", path });
    const edited = `${read(path)}\nEdited in Obsidian meanwhile.\n`;
    writeFileSync(join(vault, path), edited);

    const result = applier().apply(proposed.change.id);

    expect(result.successor).toMatchObject({ status: "pending", operation: "delete", base: { content: edited }, patch: { format: "delete" } });
    expect(read(path)).toBe(edited);
  });

  it("marks an approved change conflicted, without writing or rebasing, when its note was deleted since", () => {
    const path = "people/Ada Example.md";
    const proposed = applier().propose({ ...session, operation: "modify", path, content: newNote("fx-0001", "Replaced") });
    rmSync(join(vault, path));

    const result = applier().apply(proposed.change.id);

    expect(result).toMatchObject({ outcome: "conflicted", change: { status: "conflicted" } });
    expect(result.successor).toBeUndefined();
    expect(result.reasons).toEqual([expect.stringContaining("deleted or moved")]);
    expect(existsSync(join(vault, path))).toBe(false);
    expect(mutations.list()).toEqual([expect.objectContaining({ decision: "conflicted", actor: "user", beforeHash: null, afterHash: null })]);
  });

  it("rejects proposals that would overwrite a note or introduce a duplicate, missing or unparseable ID", () => {
    const untouched = read("inbox/Untyped Capture.md");
    const attempts = {
      path_exists: { operation: "create", path: "inbox/untyped capture.md", content: newNote("fx-0100", "Clash") },
      duplicate_id: { operation: "create", path: "inbox/Twin.md", content: newNote("fx-0001", "Twin") },
      missing_id: { operation: "create", path: "inbox/Anonymous.md", content: "# Anonymous\n" },
      frontmatter_invalid: { operation: "modify", path: "people/Ada Example.md", content: "---\nid: [fx-0001\n---\n" },
      id_removed: { operation: "modify", path: "people/Ada Example.md", content: "# Ada without an ID\n" },
    } as const;

    for (const [code, attempt] of Object.entries(attempts)) {
      expect(() => applier().propose({ ...session, ...attempt }), code).toThrow(
        expect.objectContaining({ name: "ChangeRejectedError", code: code === "id_removed" ? "missing_id" : code }),
      );
    }
    expect(proposals.list()).toEqual([]);
    expect(read("inbox/Untyped Capture.md")).toBe(untouched);
    expect(existsSync(join(vault, "inbox/Twin.md"))).toBe(false);
  });

  it("tolerates legacy duplicate IDs and ID-less legacy notes that a change leaves as they were", () => {
    const duplicate = "work/Duplicate Id Note.md";
    const legacy = "work/Legacy Note Without Frontmatter.md";

    const appended = applier().propose({ ...session, operation: "modify", path: duplicate, content: `${read(duplicate)}\nMore.\n` });
    const legacyAppend = applier().propose({ ...session, operation: "modify", path: legacy, content: `${read(legacy)}\nMore.\n` });

    expect(appended).toMatchObject({ outcome: "applied", change: { risk: "low", noteId: "fx-0002" } });
    expect(legacyAppend).toMatchObject({ outcome: "applied", change: { risk: "low" } });
    expect(read(legacy).endsWith("\nMore.\n")).toBe(true);
  });

  it("fails an approved create whose ID another note took after it was proposed", () => {
    const proposed = applier({ autoApply: false }).propose({ ...session, operation: "create", path: "inbox/Harbor.md", content: newNote("fx-0100", "Harbor") });
    expect(proposed).toMatchObject({ outcome: "pending", change: { risk: "low" } });
    writeFileSync(join(vault, "work/Synced Elsewhere.md"), newNote("fx-0100", "Synced Elsewhere"));

    const result = applier().apply(proposed.change.id);

    expect(result).toMatchObject({ outcome: "failed", change: { status: "failed" } });
    expect(result.reasons).toEqual([expect.stringContaining('"fx-0100" is already used by: work/Synced Elsewhere.md')]);
    expect(existsSync(join(vault, "inbox/Harbor.md"))).toBe(false);
    expect(mutations.list()).toEqual([expect.objectContaining({ decision: "failed", beforeHash: null, afterHash: null })]);
  });

  it("refuses operations and paths the write policy does not permit, and holds sensitive notes for review", () => {
    const policy: WritePolicy = { operations: ["create", "modify"], exclude: ["people"], sensitive: ["work"] };
    const attempt = (operation: "create" | "modify" | "delete", path: string, content?: string) => () =>
      applier(policy).propose({ ...session, operation, path, ...(content !== undefined && { content }) });

    expect(attempt("delete", "projects/Project Lantern.md")).toThrow(expect.objectContaining({ code: "not_permitted", message: expect.stringContaining("delete") }));
    expect(attempt("modify", "people/Ada Example.md", read("people/Ada Example.md") + "x")).toThrow(expect.objectContaining({ code: "not_permitted" }));
    expect(attempt("create", ".obsidian/Sneaky.md", newNote("fx-0100", "Sneaky"))).toThrow(expect.objectContaining({ code: "not_permitted" }));
    expect(attempt("create", "templates/Sneaky.md", newNote("fx-0100", "Sneaky"))).toThrow(expect.objectContaining({ code: "not_permitted" }));
    expect(attempt("create", "../outside.md", newNote("fx-0100", "Outside"))).toThrow(expect.objectContaining({ code: "invalid_change" }));
    expect(proposals.list()).toEqual([]);

    const sensitive = applier(policy).propose({ ...session, operation: "create", path: "work/Memo.md", content: newNote("fx-0100", "Memo") });
    expect(sensitive).toMatchObject({ outcome: "pending", change: { risk: "high" }, reasons: [expect.stringContaining("sensitive")] });
  });

  it("stamps mutation records with the vault's Git HEAD when the vault is a Git work tree", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    mkdirSync(join(vault, ".git/refs/heads"), { recursive: true });
    writeFileSync(join(vault, ".git/HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(vault, ".git/refs/heads/main"), `${sha}\n`);

    applier().propose({ ...session, operation: "create", path: "inbox/Harbor.md", content: newNote("fx-0100", "Harbor") });

    expect(mutations.list()).toEqual([expect.objectContaining({ gitRef: sha })]);
  });

  it("deletes only with approval, and records rejected changes without touching the note", () => {
    const doomed = applier().propose({ ...session, operation: "delete", path: "projects/Project Lantern.md" });
    const declined = applier().propose({ ...session, operation: "delete", path: "people/Ada Example.md" });
    expect(doomed).toMatchObject({ outcome: "pending", change: { risk: "high", patch: { format: "delete" } }, reasons: ["deletes a note"] });

    expect(applier().apply(doomed.change.id)).toMatchObject({ outcome: "applied" });
    expect(applier().reject(declined.change.id)).toMatchObject({ outcome: "rejected", change: { status: "rejected" } });

    expect(existsSync(join(vault, "projects/Project Lantern.md"))).toBe(false);
    expect(index.getNote("projects/Project Lantern.md")).toBeUndefined();
    expect(existsSync(join(vault, "people/Ada Example.md"))).toBe(true);
    expect(mutations.list().map((m) => [m.path, m.decision, m.afterHash === null])).toEqual([
      ["projects/Project Lantern.md", "approved", true],
      ["people/Ada Example.md", "rejected", false],
    ]);
    expect(() => applier().apply(declined.change.id)).toThrow(expect.objectContaining({ code: "invalid_change", message: expect.stringContaining("already rejected") }));
  });
});
