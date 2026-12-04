import { ItemView, Notice, type ViewStateResult, type WorkspaceLeaf } from "obsidian";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { MergeView, goToNextChunk, goToPreviousChunk, unifiedMergeView } from "@codemirror/merge";
import type { ChangeProposal } from "@monocle/contracts";
import {
  ChangeReviewClient,
  ReviewSession,
  describeBulkApproval,
  type BulkApprovalResult,
  type ReviewDecision,
} from "./review-session.js";
import type { FetchLike } from "./execution-client.js";

export const REVIEW_VIEW_TYPE = "monocle-review";

export type ReviewMode = "inline" | "side-by-side";

export interface ReviewViewState {
  readonly executionId?: string;
  readonly changeId?: string;
  readonly mode?: ReviewMode;
}

export interface ReviewViewHost {
  readonly endpoint: () => string;
  readonly fetch: FetchLike;
}

/** Read-only: the diff is for review only; notes change solely through the companion's guarded apply (D06). */
function readOnly(): Extension[] {
  return [
    EditorState.readOnly.of(true),
    EditorView.editable.of(false),
    EditorView.lineWrapping,
    EditorView.theme(
      {
        "&": { backgroundColor: "var(--background-primary)", color: "var(--text-normal)", fontSize: "var(--font-text-size)" },
        ".cm-content": { fontFamily: "var(--font-monospace)" },
        ".cm-gutters": { backgroundColor: "var(--background-secondary)", color: "var(--text-faint)", border: "none" },
      },
      { dark: document.body.classList.contains("theme-dark") },
    ),
  ];
}

const OPERATION_LABELS: Record<ChangeProposal["operation"], string> = { create: "New note", modify: "Edit", delete: "Delete" };

function describeDecision(path: string, d: ReviewDecision): string {
  if (!d.ok) return `Monocle: ${path}: ${d.message}`;
  const reasons = d.reasons.length > 0 ? ` (${d.reasons.join("; ")})` : "";
  return `Monocle: ${path} ${d.outcome}${reasons}`;
}

/**
 * Document-area review of one execution's proposed changes (IMM-55): inline or side-by-side CodeMirror merge
 * view, previous/next change and hunk, and accept/reject of the shown change through the companion.
 */
export class MonocleReviewView extends ItemView {
  private executionId: string | undefined;
  private session: ReviewSession | undefined;
  private mode: ReviewMode = "inline";
  private editor: { view: EditorView; destroy: () => void } | undefined;
  private busy = false;
  private pendingChangeId: string | undefined;

  constructor(
    leaf: WorkspaceLeaf,
    private readonly host: ReviewViewHost,
  ) {
    super(leaf);
  }

  getViewType(): string {
    return REVIEW_VIEW_TYPE;
  }

  getDisplayText(): string {
    return this.executionId ? `Monocle review · ${this.executionId.slice(0, 8)}` : "Monocle review";
  }

  override getIcon(): string {
    return "git-compare";
  }

  override getState(): Record<string, unknown> {
    return {
      ...(this.executionId !== undefined && { executionId: this.executionId }),
      ...(this.session && { changeId: this.session.current.id }),
      mode: this.mode,
    };
  }

  override async setState(state: unknown, result: ViewStateResult): Promise<void> {
    const s = (state ?? {}) as ReviewViewState;
    if (s.mode === "inline" || s.mode === "side-by-side") this.mode = s.mode;
    this.pendingChangeId = typeof s.changeId === "string" ? s.changeId : undefined;
    if (typeof s.executionId === "string" && s.executionId !== this.executionId) {
      this.executionId = s.executionId;
      this.session = undefined;
    }
    await this.loadSession();
    await super.setState(state, result);
  }

  override async onOpen(): Promise<void> {
    this.contentEl.addClass("monocle-review");
    this.render();
  }

  override async onClose(): Promise<void> {
    this.editor?.destroy();
    this.editor = undefined;
  }

  private client(): ChangeReviewClient {
    return new ChangeReviewClient({ endpoint: this.host.endpoint(), fetch: this.host.fetch });
  }

  private async loadSession(): Promise<void> {
    if (!this.executionId) return this.render();
    try {
      this.session = this.session ?? (await ReviewSession.open(this.client(), this.executionId));
      if (this.session && this.pendingChangeId) this.session.select(this.pendingChangeId);
      this.pendingChangeId = undefined;
      this.render();
    } catch (err) {
      this.session = undefined;
      this.render(`Could not load changes: ${String(err)}`);
    }
  }

  private render(error?: string): void {
    const root = this.contentEl;
    this.editor?.destroy();
    this.editor = undefined;
    root.empty();
    const session = this.session;
    if (!session) {
      root.createDiv({
        cls: "monocle-review-empty",
        text: error ?? (this.executionId ? "This execution proposed no changes." : "No execution selected."),
      });
      return;
    }
    const change = session.current;
    const { index, total } = session.position;
    const pending = session.changes.filter((c) => c.status === "pending").length;

    const header = root.createDiv({ cls: "monocle-review-header" });
    header.createDiv({
      cls: "monocle-review-position",
      text: `Change ${index + 1} of ${total} · ${pending} pending · execution ${session.executionId}`,
    });
    const info = header.createDiv({ cls: "monocle-review-change" });
    info.createSpan({ cls: "monocle-review-operation", text: OPERATION_LABELS[change.operation] });
    const path = info.createEl("a", { cls: "monocle-review-path", text: change.path, href: "#" });
    path.addEventListener("click", (e) => {
      e.preventDefault();
      if (change.operation !== "create" || change.status === "applied") void this.app.workspace.openLinkText(change.path, "", "tab");
    });
    info.createSpan({ cls: "monocle-review-badge", text: change.risk, attr: { "data-risk": change.risk } });
    info.createSpan({ cls: "monocle-review-badge monocle-review-status", text: change.status, attr: { "data-status": change.status } });
    if (change.summary) header.createDiv({ cls: "monocle-review-summary", text: change.summary });

    const toolbar = root.createDiv({ cls: "monocle-review-toolbar" });
    const button = (text: string, cls: string, onClick: () => void, disabled = false) => {
      const b = toolbar.createEl("button", { text, cls });
      b.disabled = disabled || this.busy;
      b.addEventListener("click", onClick);
      return b;
    };
    button("← Previous change", "monocle-review-prev", () => session.previous() && this.render(), index === 0);
    button("Next change →", "monocle-review-next", () => session.next() && this.render(), index === total - 1);
    button("Previous hunk", "monocle-review-prev-hunk", () => this.chunk(goToPreviousChunk));
    button("Next hunk", "monocle-review-next-hunk", () => this.chunk(goToNextChunk));
    button(this.mode === "inline" ? "Side by side" : "Inline", "monocle-review-mode", () => {
      this.mode = this.mode === "inline" ? "side-by-side" : "inline";
      this.render();
      this.app.workspace.requestSaveLayout();
    });
    const decidable = change.status === "pending";
    button("Accept", "mod-cta monocle-review-accept", () => void this.decide("accept"), !decidable);
    button("Reject", "mod-warning monocle-review-reject", () => void this.decide("reject"), !decidable);
    button(`Approve all pending (${pending})`, "monocle-review-approve-all", () => void this.approveAll(), pending === 0);
    button("Refresh", "monocle-review-refresh", () => void session.reload().then(() => this.render()));

    const { before, after } = session.documents();
    const parent = root.createDiv({ cls: "monocle-review-diff", attr: { "data-mode": this.mode } });
    if (this.mode === "inline") {
      const view = new EditorView({
        parent,
        state: EditorState.create({
          doc: after,
          extensions: [...readOnly(), unifiedMergeView({ original: before, mergeControls: false, gutter: true })],
        }),
      });
      this.editor = { view, destroy: () => view.destroy() };
    } else {
      const merge = new MergeView({ parent, a: { doc: before, extensions: readOnly() }, b: { doc: after, extensions: readOnly() }, gutter: true });
      this.editor = { view: merge.b, destroy: () => merge.destroy() };
    }
    this.app.workspace.requestSaveLayout();
  }

  private chunk(command: typeof goToNextChunk): void {
    if (this.editor) command(this.editor.view);
  }

  private async decide(kind: "accept" | "reject"): Promise<void> {
    const session = this.session;
    if (!session || this.busy) return;
    this.busy = true;
    this.render();
    const path = session.current.path;
    let decision: ReviewDecision;
    try {
      decision = kind === "accept" ? await session.accept() : await session.reject();
    } catch (err) {
      decision = { ok: false, status: 0, code: "unreachable", message: String(err) };
    } finally {
      this.busy = false;
    }
    new Notice(describeDecision(path, decision));
    if (decision.ok && (decision.outcome === "applied" || decision.outcome === "rejected")) this.advanceToPending();
    this.render();
  }

  /** Approves the pending changes of this execution only (IMM-56); the Notice lists every change not applied. */
  private async approveAll(): Promise<void> {
    const session = this.session;
    if (!session || this.busy) return;
    this.busy = true;
    this.render();
    let result: BulkApprovalResult;
    try {
      result = await session.approveAllPending();
    } catch (err) {
      result = { ok: false, status: 0, code: "unreachable", message: String(err) };
    } finally {
      this.busy = false;
    }
    new Notice(describeBulkApproval(result), 0);
    if (session.current.status !== "pending") this.advanceToPending();
    this.render();
  }

  /** After a decision, move on to the next pending change of this session, if any. */
  private advanceToPending(): void {
    const session = this.session!;
    const start = session.current.id;
    while (session.next()) if (session.current.status === "pending") return;
    session.select(start);
    while (session.previous()) if (session.current.status === "pending") return;
    session.select(start);
  }
}
