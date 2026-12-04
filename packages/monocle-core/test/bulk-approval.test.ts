import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChangeApplier, MutationLog, ProposalStore, approvePendingChanges, openNoteIndex, type NoteIndex } from "@monocle/core";

const fixtureVault = fileURLToPath(new URL("../../../fixtures/vault/", import.meta.url));
const mine = { executionId: "exec-1", conversationId: "conv-1" };
const theirs = { executionId: "exec-2", conversationId: "conv-1" };

let work: string;
let vault: string;
let index: NoteIndex;
let proposals: ProposalStore;
let mutations: MutationLog;
let applier: ChangeApplier;

beforeEach(async () => {
  work = mkdtempSync(join(tmpdir(), "monocle-bulk-"));
  vault = join(work, "vault");
  cpSync(fixtureVault, vault, { recursive: true });
  index = openNoteIndex({ vaultRoot: vault, dbPath: join(work, "index.db"), excludeFolders: ["templates"] });
  index.reconcile();
  proposals = await ProposalStore.open();
  mutations = await MutationLog.open();
  applier = new ChangeApplier({ index, proposals, mutations, policy: { autoApply: false } });
});

afterEach(() => {
  index.close();
  rmSync(work, { recursive: true, force: true });
});

const read = (path: string) => readFileSync(join(vault, path), "utf8");
const newNote = (id: string, title: string) => `---\nid: ${id}\ntitle: ${title}\n---\n# ${title}\n`;
const statusOf = (id: string) => proposals.getChange(id)!.status;

describe("approve all pending changes of one execution", () => {
  it("applies every pending change of the execution, reports conflicts and failures, and leaves other executions alone", () => {
    const harbor = applier.propose({ ...mine, operation: "create", path: "inbox/Harbor.md", content: newNote("fx-0100", "Harbor") }).change;
    const stale = applier.propose({ ...mine, operation: "modify", path: "people/Ada Example.md", content: `${read("people/Ada Example.md")}\nMore.\n` }).change;
    const clash = applier.propose({ ...mine, operation: "create", path: "inbox/Clash.md", content: newNote("fx-0200", "Clash") }).change;
    const raced = applier.propose({ ...mine, operation: "create", path: "inbox/Raced.md", content: newNote("fx-0201", "Raced") }).change;
    const declined = applier.propose({ ...mine, operation: "delete", path: "projects/Project Lantern.md" }).change;
    applier.reject(declined.id);
    const other = applier.propose({ ...theirs, operation: "create", path: "inbox/Other.md", content: newNote("fx-0300", "Other") }).change;
    writeFileSync(join(vault, "people/Ada Example.md"), `${read("people/Ada Example.md")}\nEdited by the user meanwhile.\n`);
    writeFileSync(join(vault, "inbox/Raced.md"), "created by the user meanwhile\n");
    applier.propose({ ...theirs, operation: "create", path: "inbox/Taken.md", content: newNote("fx-0200", "Taken") });
    applier.apply(proposals.changeSetForExecution("exec-2")!.changes[1]!.id);

    const result = approvePendingChanges({ applier, proposals }, "exec-1");

    expect(result.executionId).toBe("exec-1");
    expect(result.changeSetId).toBe(harbor.changeSetId);
    expect(result.results.map((r) => [r.path, r.outcome])).toEqual([
      ["inbox/Harbor.md", "applied"],
      ["people/Ada Example.md", "skipped"],
      ["inbox/Clash.md", "failed"],
      ["inbox/Raced.md", "conflicted"],
    ]);
    expect(result.results[1]!.reasons).toEqual(expect.arrayContaining([expect.stringMatching(/rebased onto the current note as new pending change/)]));
    expect(result.results[2]!.reasons[0]).toMatch(/fx-0200/);
    expect(result.results[3]!.reasons[0]).toMatch(/never overwritten/);
    expect(result.counts).toEqual({ applied: 1, skipped: 1, conflicted: 1, failed: 1 });
    expect(read("inbox/Harbor.md")).toBe(newNote("fx-0100", "Harbor"));
    expect([statusOf(harbor.id), statusOf(stale.id), statusOf(clash.id), statusOf(raced.id), statusOf(declined.id)]).toEqual([
      "applied",
      "superseded",
      "failed",
      "conflicted",
      "rejected",
    ]);
    const successor = proposals.changeSetForExecution("exec-1")!.changes.find((c) => c.predecessorId === stale.id)!;
    expect(successor.status).toBe("pending");
    expect(read("people/Ada Example.md")).not.toContain("More.");
    expect(statusOf(other.id)).toBe("pending");
    expect(existsSync(join(vault, "inbox/Other.md"))).toBe(false);
    expect(mutations.list({ executionId: "exec-1" }).map((m) => [m.path, m.decision, m.actor])).toEqual([
      ["projects/Project Lantern.md", "rejected", "user"],
      ["inbox/Harbor.md", "approved", "user"],
      ["people/Ada Example.md", "superseded", "user"],
      ["inbox/Clash.md", "failed", "user"],
      ["inbox/Raced.md", "conflicted", "user"],
    ]);
  });

  it("skips rebased proposals and changes proposed after the user's review snapshot", () => {
    const reviewed = applier.propose({ ...mine, operation: "create", path: "inbox/Harbor.md", content: newNote("fx-0100", "Harbor") }).change;
    const rebased = proposals.propose({
      ...mine,
      operation: "create",
      path: "inbox/Rebased.md",
      base: { content: null },
      patch: { format: "replace", content: newNote("fx-0101", "Rebased") },
      risk: "low",
      predecessorId: reviewed.id,
    });
    const late = applier.propose({ ...mine, operation: "create", path: "inbox/Late.md", content: newNote("fx-0102", "Late") }).change;

    const result = approvePendingChanges({ applier, proposals }, "exec-1", { changeIds: [reviewed.id, rebased.id] });

    expect(result.results.map((r) => [r.path, r.outcome])).toEqual([
      ["inbox/Harbor.md", "applied"],
      ["inbox/Rebased.md", "skipped"],
      ["inbox/Late.md", "skipped"],
    ]);
    expect(result.results[1]!.reasons[0]).toMatch(/rebased/);
    expect(result.results[2]!.reasons[0]).toMatch(/after the review/);
    expect([statusOf(rebased.id), statusOf(late.id)]).toEqual(["pending", "pending"]);
    expect(existsSync(join(vault, "inbox/Rebased.md"))).toBe(false);
  });

  it("keeps a change pending with the error when the write policy refuses it", () => {
    const held = applier.propose({ ...mine, operation: "delete", path: "projects/Project Lantern.md" }).change;
    const strict = new ChangeApplier({ index, proposals, mutations, policy: { operations: ["create", "modify"] } });

    const result = approvePendingChanges({ applier: strict, proposals }, "exec-1");

    expect(result.results).toEqual([
      { changeId: held.id, path: "projects/Project Lantern.md", operation: "delete", outcome: "failed", reasons: [expect.stringMatching(/not permitted/)] },
    ]);
    expect(statusOf(held.id)).toBe("pending");
    expect(existsSync(join(vault, "projects/Project Lantern.md"))).toBe(true);
  });

  it("reports nothing for an execution without changes", () => {
    expect(approvePendingChanges({ applier, proposals }, "exec-none")).toEqual({
      executionId: "exec-none",
      changeSetId: null,
      results: [],
      counts: { applied: 0, skipped: 0, conflicted: 0, failed: 0 },
    });
  });
});
