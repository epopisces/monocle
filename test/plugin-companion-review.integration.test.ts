import { authorizedFetch } from "../packages/companion/test/support/auth.js";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startCompanion, type RunningCompanion } from "@monocle/companion";
import { openIndexService, type IndexService } from "@monocle/core";
import { ChangeReviewClient, ReviewSession, describeBulkApproval } from "@monocle/obsidian-plugin";

let work: string;
let vault: string;
let index: IndexService | undefined;
let companion: RunningCompanion | undefined;

afterEach(async () => {
  await companion?.close();
  index?.close();
  rmSync(work, { recursive: true, force: true });
  companion = index = undefined;
});

const ADA = "people/Ada Example.md";
const read = (path: string) => readFileSync(join(vault, path), "utf8");

async function start(writes = true): Promise<{ client: ChangeReviewClient; running: RunningCompanion }> {
  work = mkdtempSync(join(tmpdir(), "monocle-plugin-review-"));
  vault = join(work, "vault");
  cpSync(fileURLToPath(new URL("../fixtures/vault/", import.meta.url)), vault, { recursive: true });
  index = openIndexService({ vaultRoot: vault, stateDir: join(work, "state"), excludeFolders: ["templates"], watch: false });
  companion = await startCompanion({ port: 0, index, vault: { root: vault }, ...(writes && { writes: {} }) });
  return { client: new ChangeReviewClient({ endpoint: companion.url, fetch: authorizedFetch(() => companion) }), running: companion };
}

const note = (id: string, title: string, body = "") => `---\nid: ${id}\ntype: note\n---\n# ${title}\n${body}`;

/** Seeds a session with a rewrite of Ada, a new note and a delete, plus one change from another execution. */
function seed(running: RunningCompanion) {
  const ada = read(ADA);
  const modify = running.proposals.propose({
    executionId: "exec-1",
    operation: "modify",
    path: ADA,
    base: { content: ada },
    patch: { format: "replace", content: ada.replace("# Ada Example", "# Ada Example (reviewed)") },
    risk: "high",
    summary: "Rename heading",
  });
  const create = running.proposals.propose({
    executionId: "exec-1",
    operation: "create",
    path: "inbox/Harbor.md",
    base: { content: null },
    patch: { format: "replace", content: note("fx-0100", "Harbor") },
    risk: "high",
  });
  const home = read("Home.md");
  const remove = running.proposals.propose({
    executionId: "exec-1",
    operation: "delete",
    path: "Home.md",
    base: { content: home },
    patch: { format: "delete" },
    risk: "high",
  });
  const foreign = running.proposals.propose({
    executionId: "exec-2",
    operation: "create",
    path: "inbox/Other.md",
    base: { content: null },
    patch: { format: "replace", content: note("fx-0101", "Other") },
    risk: "high",
  });
  return { ada, home, modify, create, remove, foreign };
}

describe("Obsidian plugin change review → companion", () => {
  it("shows each changed document of one execution as old/new text, in proposal order", async () => {
    const { client, running } = await start();
    const { ada, home } = seed(running);

    const session = await ReviewSession.open(client, "exec-1");

    expect(session?.changes.map((c) => c.path)).toEqual([ADA, "inbox/Harbor.md", "Home.md"]);
    expect(session?.documents()).toEqual({ before: ada, after: ada.replace("# Ada Example", "# Ada Example (reviewed)") });
    session!.next();
    expect(session?.documents()).toEqual({ before: "", after: note("fx-0100", "Harbor") });
    session!.next();
    expect(session?.documents()).toEqual({ before: home, after: "" });
  });

  it("navigates previous/next only within the execution's own changes", async () => {
    const { client, running } = await start();
    const { modify, create, remove, foreign } = seed(running);

    const session = (await ReviewSession.open(client, "exec-1"))!;

    expect(session.position).toEqual({ index: 0, total: 3 });
    expect(session.previous()).toBe(false);
    expect(session.next() && session.next()).toBe(true);
    expect(session.current.id).toBe(remove.id);
    expect(session.next()).toBe(false);
    expect(session.previous()).toBe(true);
    expect(session.current.id).toBe(create.id);
    expect(session.select(foreign.id)).toBe(false);
    expect(session.current.id).toBe(create.id);
    expect(session.select(modify.id)).toBe(true);
    expect(session.position).toEqual({ index: 0, total: 3 });
  });

  it("accepts and rejects individual changes through the companion, and the decisions persist", async () => {
    const { client, running } = await start();
    const { ada, home, foreign } = seed(running);
    const session = (await ReviewSession.open(client, "exec-1"))!;

    expect(await session.accept()).toMatchObject({ ok: true, outcome: "applied" });
    expect(session.current.status).toBe("applied");
    session.next();
    expect(await session.reject()).toMatchObject({ ok: true, outcome: "rejected" });

    expect(read(ADA)).toBe(ada.replace("# Ada Example", "# Ada Example (reviewed)"));
    expect(() => read("inbox/Harbor.md")).toThrow();
    expect(read("Home.md")).toBe(home);
    const reopened = (await ReviewSession.open(client, "exec-1"))!;
    expect(reopened.changes.map((c) => c.status)).toEqual(["applied", "rejected", "pending"]);
    expect(running.proposals.getChange(foreign.id)?.status).toBe("pending");
  });

  it("cannot write past the companion's guard: a stale change is re-issued as a new pending change to review", async () => {
    const { client, running } = await start();
    const { modify } = seed(running);
    const session = (await ReviewSession.open(client, "exec-1"))!;
    const edited = `${read(ADA)}\nEdited in Obsidian meanwhile.\n`;
    writeFileSync(join(vault, ADA), edited);

    const decision = await session.accept();

    expect(decision).toMatchObject({ ok: true, outcome: "superseded", change: { id: modify.id, status: "superseded" } });
    expect(read(ADA)).toBe(edited);
    expect(session.changes.map((c) => c.status)).toEqual(["superseded", "pending", "pending", "pending"]);
    expect(session.current).toMatchObject({ status: "pending", predecessorId: modify.id });
    expect(session.documents()).toEqual({ before: edited, after: edited.replace("# Ada Example", "# Ada Example (reviewed)") });
  });

  it("reports a change decided elsewhere and shows its current status", async () => {
    const { client, running } = await start();
    const { modify } = seed(running);
    const session = (await ReviewSession.open(client, "exec-1"))!;
    running.proposals.setStatus(modify.id, "rejected");

    expect(await session.accept()).toMatchObject({ ok: false, status: 409 });
    expect(session.current).toMatchObject({ id: modify.id, status: "rejected" });
  });

  it("has nothing to review for an execution that proposed no changes", async () => {
    const { client } = await start();
    expect(await ReviewSession.open(client, "exec-none")).toBeUndefined();
  });

  it("approves all pending changes of the reviewed execution only and reports each outcome", async () => {
    const { client, running } = await start();
    const { modify, create, remove, foreign } = seed(running);
    const session = (await ReviewSession.open(client, "exec-1"))!;
    const edited = `${read(ADA)}\nEdited in Obsidian meanwhile.\n`;
    writeFileSync(join(vault, ADA), edited);
    const late = running.proposals.propose({
      executionId: "exec-1",
      operation: "create",
      path: "inbox/Late.md",
      base: { content: null },
      patch: { format: "replace", content: note("fx-0102", "Late") },
      risk: "high",
    });

    const result = await session.approveAllPending();

    expect(result).toMatchObject({
      ok: true,
      response: {
        executionId: "exec-1",
        counts: { applied: 2, skipped: 2, conflicted: 0, failed: 0 },
        results: [
          { changeId: modify.id, outcome: "skipped" },
          { changeId: create.id, outcome: "applied" },
          { changeId: remove.id, outcome: "applied" },
          { changeId: late.id, outcome: "skipped" },
        ],
      },
    });
    const lines = describeBulkApproval(result).split("\n");
    expect(lines[0]).toBe("Monocle: approve all pending: 2 applied, 2 skipped, 0 conflicted, 0 failed");
    expect(lines[1]).toMatch(new RegExp(`^skipped: ${ADA} \\(${ADA} changed since the proposal was made; rebased onto the current note as new pending change `));
    expect(lines[2]).toBe("skipped: inbox/Late.md (proposed after the review started; review it individually)");
    expect(lines).toHaveLength(3);
    expect(session.changes.map((c) => c.status)).toEqual(["superseded", "applied", "applied", "pending", "pending"]);
    expect(session.changes[4]?.predecessorId).toBe(modify.id);
    expect(read(ADA)).toBe(edited);
    expect(read("inbox/Harbor.md")).toBe(note("fx-0100", "Harbor"));
    expect(() => read("Home.md")).toThrow();
    expect(() => read("inbox/Late.md")).toThrow();
    expect(running.proposals.getChange(foreign.id)?.status).toBe("pending");
    expect(() => read("inbox/Other.md")).toThrow();
  });

  it("reports the companion's refusal of approve all when managed writes are off", async () => {
    const { client, running } = await start(false);
    seed(running);
    const session = (await ReviewSession.open(client, "exec-1"))!;

    const result = await session.approveAllPending();

    expect(result).toMatchObject({ ok: false, status: 403, code: "not_permitted" });
    expect(describeBulkApproval(result)).toMatch(/^Monocle: approve all pending failed: managed writes are not enabled/);
    expect(session.changes.map((c) => c.status)).toEqual(["pending", "pending", "pending"]);
  });
});
