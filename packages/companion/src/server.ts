import { randomBytes, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  ALLOWED_CLIENT_ORIGINS,
  AUTH_CHECK_PATH,
  AUTHORIZATION_HEADER,
  CAPABILITIES_PATH,
  CHANGE_SETS_PATH,
  CHANGES_PATH,
  COMMANDS_PATH,
  VAULT_SEARCH_PATH,
  type VaultSearchResponse,
  COMPANION_SERVICE_ID,
  CONVERSATIONS_PATH,
  CONTRACT_VERSION,
  DEFAULT_COMPANION_HOST,
  DEFAULT_COMPANION_PORT,
  EXECUTION_TOKEN_HEADER,
  EXECUTION_STREAM_CONTENT_TYPE,
  EXECUTIONS_PATH,
  HEALTH_PATH,
  MAX_CONTEXT_LENGTH,
  MAX_PROMPT_LENGTH,
  isLoopbackHostname,
  isTerminalExecutionEvent,
  parseExecutionRequest,
  type ApprovePendingRequest,
  type ApprovePendingResponse,
  type ChangeDecisionResponse,
  type ChangeRejectionCode,
  type ChangeSetListResponse,
  type ProposeChangeRequest,
  type Conversation,
  type ConversationListResponse,
  type ExecutionError,
  type HealthResponse,
  type ProviderSessionInfo,
} from "@monocle/contracts";
import {
  CHANGE_MCP_SERVER_NAME,
  CHANGE_MCP_STDIO_ENTRY,
  CHANGE_TOOL_NAMES,
  ChangeApplier,
  ChangeRejectedError,
  ConversationStore,
  EXECUTION_TOKEN_ENV,
  MutationLog,
  ProposalStore,
  VAULT_MCP_SERVER_NAME,
  VaultExclusions,
  approvePendingChanges,
  conversationTitle,
  createRetriever,
  type IndexService,
  type WritePolicy,
} from "@monocle/core";
import { handleIndexRoute, INDEX_ROUTE_PREFIX } from "./index-routes.js";
import { readJsonBody, sendJson, SMALL_BODY_BYTES, type BodyError } from "./http.js";
import { hasBearer, loadOrCreateToken } from "./auth.js";
import { handleCommandRoute, planAgenticCommand, type CompanionNotesOptions } from "./command-routes.js";
import { CopilotCliAdapter, ExecutionManager, type ExecutionToolset, type ProviderAdapter } from "@monocle/cravat";
import { ContextError, prepareExecution, type CompanionVaultOptions, type PreparedExecution } from "./context.js";

export interface CompanionOptions {
  /** Loopback address to bind. Non-loopback hosts are refused; remote exposure is out of MVP scope (D01). */
  readonly host?: string;
  /** TCP port; `0` picks a free port. */
  readonly port?: number;
  /** Derived indexes for the configured vault; index routes answer 404 without one. Owned by the caller. */
  readonly index?: IndexService;
  /** Cravat provider adapter; defaults to the installed Copilot CLI. */
  readonly adapter?: ProviderAdapter;
  /** Vault the agent may read (context assembly and read-only tools). Without it the agent gets no tools. */
  readonly vault?: CompanionVaultOptions;
  /** Enables `/new-note` in the vault of `index` (IMM-52). Omitted: the companion never creates notes. */
  readonly notes?: CompanionNotesOptions;
  /**
   * Machine-local directory for companion state such as conversations and change proposals (never the vault). Omitted: state is kept
   * in memory and lost when the companion stops.
   */
  readonly dataDir?: string;
  /**
   * Lets agents propose managed changes to the vault of `index` under this policy (IMM-54, D06): executions get the
   * `monocle_changes` tools and `/v1/changes` decisions are accepted. Omitted: the agent can only read.
   */
  readonly writes?: WritePolicy;
  /**
   * Bearer credential every route except health requires (D01). Default: the token in `<dataDir>/companion-token`,
   * created on first start; without `dataDir`, a fresh in-memory token.
   */
  readonly authToken?: string;
  /** Launch command for the change MCP server; defaults to the built `@monocle/core` entry. For tests. */
  readonly changeToolServer?: { readonly command: string; readonly args: readonly string[] };
}

export interface RunningCompanion {
  /** Base URL clients should use, e.g. `http://127.0.0.1:48765`. */
  readonly url: string;
  readonly health: HealthResponse;
  /** Bearer credential clients must send (`Authorization: Bearer <token>`). */
  readonly authToken: string;
  /** Where the credential is kept, when it is persisted under `dataDir`. */
  readonly authTokenFile?: string;
  /** Session-scoped change proposals (IMM-53), persisted under `dataDir`. In-process API for guarded mutation. */
  readonly proposals: ProposalStore;
  /** Managed mutation records (IMM-54), persisted as `mutations.jsonl` under `dataDir`. */
  readonly mutations: MutationLog;
  close(): Promise<void>;
}

/** UTF-16 prompt and context limits times the worst-case UTF-8 expansion, plus JSON overhead. */
const MAX_BODY_BYTES = (MAX_PROMPT_LENGTH + MAX_CONTEXT_LENGTH) * 4 + 64_000;
const CANCEL_PATH = new RegExp(`^${EXECUTIONS_PATH}/([^/]+)/cancel$`);
const APPROVE_PENDING_PATH = new RegExp(`^${EXECUTIONS_PATH}/([^/]+)/approve-pending$`);
const CONVERSATION_PATH = new RegExp(`^${CONVERSATIONS_PATH}/([^/]+)$`);
const CHANGE_SET_PATH = new RegExp(`^${CHANGE_SETS_PATH}/([^/]+)$`);
const CHANGE_DECISION_PATH = new RegExp(`^${CHANGES_PATH}/([^/]+)/(apply|reject)$`);

const REJECTION_STATUS: Record<ChangeRejectionCode, number> = {
  invalid_change: 400,
  missing_id: 400,
  frontmatter_invalid: 400,
  not_permitted: 403,
  not_found: 404,
  path_exists: 409,
  duplicate_id: 409,
  unresolved_conflict: 409,
};

function hostnameOf(hostHeader: string | undefined): string | undefined {
  if (!hostHeader) return undefined;
  try {
    return new URL(`http://${hostHeader}`).hostname;
  } catch {
    return undefined;
  }
}

const sendError = (res: ServerResponse, status: number, error: ExecutionError) => sendJson(res, status, { error });

/** Validates an agent's `POST /v1/changes` body; returns the reason when it is malformed. */
function parseProposeChange(body: unknown): ProposeChangeRequest | string {
  if (typeof body !== "object" || body === null) return "body must be a JSON object";
  const { operation, path, content, summary, risk } = body as Record<string, unknown>;
  if (operation !== "create" && operation !== "modify" && operation !== "delete") return "operation must be create, modify or delete";
  if (typeof path !== "string" || !path) return "path must be a vault-relative note path";
  if (operation === "delete" ? content !== undefined : typeof content !== "string") {
    return operation === "delete" ? "delete takes no content" : `${operation} needs the complete note content`;
  }
  if (summary !== undefined && typeof summary !== "string") return "summary must be a string";
  if (risk !== undefined && risk !== "low" && risk !== "high") return "risk must be low or high";
  return {
    operation,
    path,
    ...(typeof content === "string" && { content }),
    ...(summary !== undefined && { summary }),
    ...(risk !== undefined && { risk }),
  };
}

interface ResumePlan {
  /** Provider session to continue, when the previous one belongs to the current provider. */
  readonly resumeId?: string;
  /** Why earlier context cannot be carried over, when the conversation has earlier executions. */
  readonly unavailable?: string;
}

/** Decides how a new execution relates to the provider context of earlier executions in its conversation. */
function planResume(conversation: Conversation, providerId: string): ResumePlan {
  if (conversation.executions.length === 0) return {};
  const previous = [...conversation.executions].reverse().find((e) => e.providerSession?.id !== undefined);
  if (!previous) return { unavailable: "no provider session was recorded for earlier messages" };
  if (previous.provider !== providerId) {
    return { unavailable: `provider changed from ${previous.provider} to ${providerId}` };
  }
  return { resumeId: previous.providerSession!.id! };
}

/** Combines the adapter's report with what the companion asked for into the recorded session outcome. */
function sessionOutcome(plan: ResumePlan, reported: ProviderSessionInfo | undefined): ProviderSessionInfo | undefined {
  if (reported?.continuity === "unavailable") return reported;
  if (plan.unavailable !== undefined) {
    return { ...(reported?.id !== undefined && { id: reported.id }), continuity: "unavailable", reason: plan.unavailable };
  }
  if (plan.resumeId !== undefined && reported?.continuity !== "resumed") {
    return {
      ...(reported?.id !== undefined && { id: reported.id }),
      continuity: "unavailable",
      reason: `provider did not confirm resuming session ${plan.resumeId}`,
    };
  }
  return reported;
}

/** Starts the companion's loopback HTTP endpoint. Its lifetime is owned by the caller, never by Obsidian. */
export async function startCompanion(options: CompanionOptions = {}): Promise<RunningCompanion> {
  const host = options.host ?? DEFAULT_COMPANION_HOST;
  const port = options.port ?? DEFAULT_COMPANION_PORT;
  if (!isLoopbackHostname(host)) {
    throw new Error(`Companion host must be a loopback address, got "${host}"`);
  }
  if (options.vault && !statSync(options.vault.root, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Vault folder not found: ${options.vault.root}`);
  }
  if (options.writes && !options.index) throw new Error("Managed writes need the vault index");
  const credential = options.authToken !== undefined ? { token: options.authToken } : loadOrCreateToken(options.dataDir);
  const authToken = credential.token;

  const health: HealthResponse = {
    service: COMPANION_SERVICE_ID,
    status: "ok",
    contractVersion: CONTRACT_VERSION,
    instanceId: randomUUID(),
    startedAt: new Date().toISOString(),
  };
  const cravat = new ExecutionManager({ adapter: options.adapter ?? new CopilotCliAdapter(), instanceId: health.instanceId });
  const conversations = await ConversationStore.open({
    instanceId: health.instanceId,
    ...(options.dataDir !== undefined && { dir: options.dataDir }),
  });
  const proposals = await ProposalStore.open({ ...(options.dataDir !== undefined && { dir: options.dataDir }) });
  const mutations = await MutationLog.open({ ...(options.dataDir !== undefined && { dir: options.dataDir }) });
  const index = options.index;
  const changes =
    options.writes && index
      ? new ChangeApplier({
          index: index.noteIndex,
          proposals,
          mutations,
          policy: options.writes,
          reconcile: () => void index.reconcile(),
          reindexNote: (path) => void index.reindexNote(path),
        })
      : undefined;
  /** Per-execution secrets handed to the agent's change toolset; a proposal is attributed to the execution it names. */
  const executionTokens = new Map<string, { executionId: string; conversationId: string }>();
  let baseUrl = "";

  function changeToolset(token: string): ExecutionToolset["mcpServers"][number] {
    const launch = options.changeToolServer ?? { command: process.execPath, args: [CHANGE_MCP_STDIO_ENTRY] };
    return {
      name: CHANGE_MCP_SERVER_NAME,
      command: launch.command,
      args: [...launch.args, "--companion", baseUrl],
      env: { [EXECUTION_TOKEN_ENV]: token },
      tools: [...CHANGE_TOOL_NAMES],
    };
  }

  /** Lets the vault tools rank `search_notes` with the companion's index (FTS5 + semantic) instead of scanning files. */
  function indexedSearch(server: ExecutionToolset["mcpServers"][number], token: string): ExecutionToolset["mcpServers"][number] {
    return { ...server, args: [...server.args, `--companion=${baseUrl}`], env: { ...server.env, [EXECUTION_TOKEN_ENV]: token } };
  }

  /** `POST /v1/vault/search`, for a running execution's vault tools only. */
  async function searchVault(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const token = req.headers[EXECUTION_TOKEN_HEADER];
    if (typeof token !== "string" || !executionTokens.has(token)) {
      req.resume();
      return sendJson(res, 401, { error: { code: "not_permitted", message: "search needs a running execution's token" } });
    }
    if (!options.index) {
      req.resume();
      return sendJson(res, 404, { error: { code: "not_found", message: "no index is configured" } });
    }
    let body: unknown;
    try {
      body = await readJsonBody(req, SMALL_BODY_BYTES);
    } catch (err) {
      return sendJson(res, (err as BodyError).status ?? 400, { error: { code: "invalid_request", message: (err as Error).message } });
    }
    const { query, limit } = (body ?? {}) as { query?: unknown; limit?: unknown };
    if (typeof query !== "string" || !query.trim()) {
      return sendJson(res, 400, { error: { code: "invalid_request", message: "query must be a non-empty string" } });
    }
    const max = typeof limit === "number" && Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 100) : 20;
    const exclusions = new VaultExclusions(options.vault?.exclude ?? []);
    const result = await createRetriever({ noteIndex: options.index.noteIndex, semantic: options.index.semantic }).search(query, { limit: max });
    const hits = result.hits
      .filter((h) => !exclusions.has(h.path))
      .map((h) => ({ path: h.path, snippet: (h.snippet ?? h.passages[0]?.text ?? "").replace(/\s+/g, " ").trim() }));
    sendJson(res, 200, { hits } satisfies VaultSearchResponse);
  }

  /** Replies only once the decision is on disk; an unpersisted decision would be undone by a restart. */
  async function sendPersisted(res: ServerResponse, body: unknown): Promise<void> {
    try {
      await Promise.all([proposals.flush(), mutations.flush()]);
    } catch (err) {
      return sendJson(res, 500, { error: { code: "persistence_failed", message: (err as Error).message } });
    }
    sendJson(res, 200, body);
  }

  async function decideChange(req: IncomingMessage, res: ServerResponse, decide: () => ChangeDecisionResponse): Promise<void> {
    // Requiring JSON forces a CORS preflight for browser callers, so a web page cannot fire a "simple" POST.
    if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
      req.resume();
      return sendJson(res, 415, { error: { code: "invalid_change", message: "content-type must be application/json" } });
    }
    try {
      await readJsonBody(req, SMALL_BODY_BYTES);
    } catch (err) {
      return sendJson(res, (err as BodyError).status ?? 400, { error: { code: "invalid_change", message: (err as Error).message } });
    }
    let decided: ChangeDecisionResponse;
    try {
      decided = decide();
    } catch (err) {
      if (!(err instanceof ChangeRejectedError)) throw err;
      // The change exists (checked by the router), so `invalid_change` here means it was already decided.
      const status = err.code === "invalid_change" ? 409 : REJECTION_STATUS[err.code];
      return sendJson(res, status, { error: { code: err.code, message: err.message } });
    }
    await sendPersisted(res, decided);
  }

  /** IMM-56: approves the pending changes of one execution only; the body may carry the user's reviewed snapshot. */
  async function approvePending(req: IncomingMessage, res: ServerResponse, executionId: string): Promise<void> {
    if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
      req.resume();
      return sendJson(res, 415, { error: { code: "invalid_change", message: "content-type must be application/json" } });
    }
    let body: unknown;
    try {
      body = await readJsonBody(req, SMALL_BODY_BYTES);
    } catch (err) {
      return sendJson(res, (err as BodyError).status ?? 400, { error: { code: "invalid_change", message: (err as Error).message } });
    }
    const changeIds = (body as ApprovePendingRequest | null)?.changeIds;
    if (
      typeof body !== "object" ||
      body === null ||
      (changeIds !== undefined && (!Array.isArray(changeIds) || !changeIds.every((id) => typeof id === "string")))
    ) {
      return sendJson(res, 400, { error: { code: "invalid_change", message: "changeIds must be an array of change IDs" } });
    }
    const result = approvePendingChanges({ applier: changes!, proposals }, executionId, {
      ...(changeIds !== undefined && { changeIds }),
    });
    await sendPersisted(res, result satisfies ApprovePendingResponse);
  }

  async function proposeChange(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const token = req.headers[EXECUTION_TOKEN_HEADER];
    const owner = typeof token === "string" ? executionTokens.get(token) : undefined;
    if (!owner) {
      req.resume();
      return sendJson(res, 401, { error: { code: "not_permitted", message: "proposals need a running execution's token" } });
    }
    if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
      req.resume();
      return sendJson(res, 415, { error: { code: "invalid_change", message: "content-type must be application/json" } });
    }
    let body: unknown;
    try {
      body = await readJsonBody(req, MAX_BODY_BYTES);
    } catch (err) {
      return sendJson(res, (err as BodyError).status ?? 400, { error: { code: "invalid_change", message: (err as Error).message } });
    }
    const input = parseProposeChange(body);
    if (typeof input === "string") return sendJson(res, 400, { error: { code: "invalid_change", message: input } });
    let proposed;
    try {
      proposed = changes!.propose({ ...input, ...owner });
    } catch (err) {
      if (!(err instanceof ChangeRejectedError)) throw err;
      return sendJson(res, REJECTION_STATUS[err.code], { error: { code: err.code, message: err.message } });
    }
    await sendPersisted(res, proposed);
  }

  async function startExecution(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Requiring JSON forces a CORS preflight for browser callers, so a web page cannot fire a "simple" POST.
    if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
      return sendError(res, 415, { code: "invalid_request", message: "content-type must be application/json" });
    }
    let body: unknown;
    try {
      body = await readJsonBody(req, MAX_BODY_BYTES);
    } catch (err) {
      return sendError(res, (err as BodyError).status ?? 400, { code: "invalid_request", message: (err as Error).message });
    }
    const parsed = parseExecutionRequest(body);
    if (!parsed.ok) return sendError(res, 400, { code: "invalid_request", message: parsed.error });
    const planned = planAgenticCommand(parsed.request, options.vault !== undefined);
    if (!planned.ok) return sendError(res, 400, planned.error);
    const unsupported = await cravat.validate(planned.request);
    if (unsupported) return sendError(res, 400, { code: "invalid_request", message: unsupported });
    let prepared: PreparedExecution;
    try {
      prepared = prepareExecution(planned.request, options.vault);
    } catch (err) {
      if (err instanceof ContextError) return sendError(res, 400, { code: "invalid_request", message: err.message });
      throw err;
    }

    const { conversationId } = parsed.request;
    const prompt = planned.recordedPrompt;
    let conversation;
    if (conversationId === undefined) {
      conversation = conversations.create(conversationTitle(prompt));
    } else {
      conversation = conversations.get(conversationId);
      if (!conversation) return sendError(res, 404, { code: "invalid_request", message: `unknown conversation ${conversationId}` });
      if (conversations.running(conversationId)) {
        return sendError(res, 409, { code: "invalid_request", message: "this conversation already has a running execution" });
      }
    }

    const plan = planResume(conversation, cravat.providerId);
    // The token lets this execution's tools (and only them) propose changes and search the index.
    const token = changes || (options.index && prepared.tools) ? randomBytes(32).toString("base64url") : undefined;
    const tools: ExecutionToolset | undefined =
      token !== undefined && prepared.tools !== undefined
        ? {
            mcpServers: [
              ...prepared.tools.mcpServers.map((s) => (s.name === VAULT_MCP_SERVER_NAME && options.index ? indexedSearch(s, token) : s)),
              ...(changes ? [changeToolset(token)] : []),
            ],
          }
        : token !== undefined && changes
          ? { mcpServers: [changeToolset(token)] }
          : prepared.tools;
    const execution = cravat.start(prepared.request, {
      ...(plan.resumeId !== undefined && { resumeProviderSessionId: plan.resumeId }),
      ...(tools && { tools }),
    });
    if (token !== undefined) executionTokens.set(token, { executionId: execution.id, conversationId: conversation.id });
    conversations.beginExecution(conversation.id, {
      executionId: execution.id,
      provider: cravat.providerId,
      instanceId: health.instanceId,
      startedAt: new Date().toISOString(),
      prompt,
      contextReferences: prepared.references,
    });
    let terminal = false;
    let streamed = "";
    // Closing the stream early (panel closed, client aborted) cancels the work instead of orphaning it.
    res.once("close", () => {
      if (!terminal) cravat.cancel(execution.id);
    });
    res.writeHead(200, {
      "content-type": `${EXECUTION_STREAM_CONTENT_TYPE}; charset=utf-8`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    try {
      for await (let event of execution.events) {
        if (event.type === "started") event = { ...event, conversationId: conversation.id };
        else if (event.type === "delta") streamed += event.text;
        else if (isTerminalExecutionEvent(event)) {
          terminal = true;
          const providerSession = sessionOutcome(plan, event.providerSession);
          if (providerSession) event = { ...event, providerSession };
          conversations.finishExecution(conversation.id, execution.id, {
            status: event.type,
            ...(providerSession && { providerSession }),
            ...(event.type === "completed" ? { response: event.text } : streamed && { response: streamed }),
            ...(event.type === "failed" && { error: event.error }),
          });
        }
        if (!res.writableEnded && !res.destroyed) res.write(`${JSON.stringify(event)}\n`);
      }
    } finally {
      if (token !== undefined) executionTokens.delete(token);
    }
    res.end();
  }

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    // Guards against DNS-rebinding: browsers send the attacker's hostname in Host.
    const reqHost = hostnameOf(req.headers.host);
    if (!reqHost || !isLoopbackHostname(reqHost)) return sendJson(res, 403, { error: "forbidden host" });
    // Browsers always send Origin on cross-origin requests; only Obsidian's renderer may call us.
    const origin = req.headers.origin;
    if (origin !== undefined) {
      if (!ALLOWED_CLIENT_ORIGINS.includes(origin)) return sendJson(res, 403, { error: "forbidden origin" });
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("vary", "Origin");
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-methods": "GET, POST",
        "access-control-allow-headers": `content-type, ${AUTHORIZATION_HEADER}`,
        "access-control-max-age": "600",
        ...(req.headers["access-control-request-private-network"] === "true" && {
          "access-control-allow-private-network": "true",
        }),
      });
      return res.end();
    }

    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    if (req.method === "GET" && path === HEALTH_PATH) return sendJson(res, 200, health);
    // The agent's proposals carry their execution token instead: the agent must never hold the user's credential.
    const agentCall = req.method === "POST" && (path === CHANGES_PATH || path === VAULT_SEARCH_PATH);
    if (!agentCall && !hasBearer(req.headers[AUTHORIZATION_HEADER], authToken)) {
      req.resume();
      return sendJson(res, 401, { error: { code: "unauthorized", message: "missing or wrong companion token" } });
    }
    if (req.method === "POST" && path === VAULT_SEARCH_PATH) {
      return void searchVault(req, res).catch((err: unknown) => {
        if (!res.headersSent) sendJson(res, 500, { error: { code: "search_failed", message: String(err) } });
        else res.destroy();
      });
    }
    if (req.method === "GET" && path === AUTH_CHECK_PATH) {
      res.writeHead(204, { "cache-control": "no-store" });
      return res.end();
    }
    if (path.startsWith(INDEX_ROUTE_PREFIX)) return void handleIndexRoute(options.index, req, res, path, sendJson);
    if (path === COMMANDS_PATH) {
      handleCommandRoute(options.index, { notes: options.notes, mutations }, req, res, sendJson).catch((err: unknown) => {
        if (!res.headersSent) sendError(res, 500, { code: "provider_error", message: String(err) });
        else res.destroy();
      });
      return;
    }
    if (req.method === "GET" && path === CAPABILITIES_PATH) {
      cravat.capabilities().then(
        (caps) => sendJson(res, 200, caps),
        (err: unknown) => sendError(res, 500, { code: "provider_error", message: `capability discovery failed: ${String(err)}` }),
      );
      return;
    }
    if (req.method === "GET" && path === CONVERSATIONS_PATH) {
      return sendJson(res, 200, { conversations: conversations.list() } satisfies ConversationListResponse);
    }
    const conversationMatch = req.method === "GET" ? CONVERSATION_PATH.exec(path) : null;
    if (conversationMatch) {
      const conversation = conversations.get(decodeURIComponent(conversationMatch[1]!));
      return conversation ? sendJson(res, 200, conversation) : sendJson(res, 404, { error: "no conversation with that ID" });
    }
    if (req.method === "GET" && path === CHANGE_SETS_PATH) {
      const executionId = url.searchParams.get("executionId") ?? undefined;
      const conversationId = url.searchParams.get("conversationId") ?? undefined;
      const changeSets = proposals.list({
        ...(executionId !== undefined && { executionId }),
        ...(conversationId !== undefined && { conversationId }),
      });
      return sendJson(res, 200, { changeSets } satisfies ChangeSetListResponse);
    }
    const changeSetMatch = req.method === "GET" ? CHANGE_SET_PATH.exec(path) : null;
    if (changeSetMatch) {
      const set = proposals.get(decodeURIComponent(changeSetMatch[1]!));
      return set ? sendJson(res, 200, set) : sendJson(res, 404, { error: "no change set with that ID" });
    }
    if (req.method === "POST" && path === EXECUTIONS_PATH) {
      startExecution(req, res).catch((err: unknown) => {
        if (!res.headersSent) sendError(res, 500, { code: "provider_error", message: String(err) });
        else res.destroy();
      });
      return;
    }
    const decision = req.method === "POST" ? CHANGE_DECISION_PATH.exec(path) : null;
    const approveAll = req.method === "POST" ? APPROVE_PENDING_PATH.exec(path) : null;
    if ((req.method === "POST" && path === CHANGES_PATH) || decision || approveAll) {
      const failed = (err: unknown) => {
        if (!res.headersSent) sendJson(res, 500, { error: { code: "invalid_change", message: String(err) } });
        else res.destroy();
      };
      if (!changes) {
        req.resume();
        return sendJson(res, 403, { error: { code: "not_permitted", message: "managed writes are not enabled in this companion" } });
      }
      if (approveAll) return void approvePending(req, res, decodeURIComponent(approveAll[1]!)).catch(failed);
      if (!decision) return void proposeChange(req, res).catch(failed);
      const changeId = decodeURIComponent(decision[1]!);
      if (!proposals.getChange(changeId)) {
        req.resume();
        return sendJson(res, 404, { error: { code: "not_found", message: "no change with that ID" } });
      }
      const decide = decision[2] === "apply" ? () => changes.apply(changeId) : () => changes.reject(changeId);
      return void decideChange(req, res, decide).catch(failed);
    }
    const cancel = req.method === "POST" ? CANCEL_PATH.exec(path) : null;
    if (cancel) {
      req.resume();
      const id = decodeURIComponent(cancel[1]!);
      return cravat.cancel(id)
        ? sendJson(res, 202, { executionId: id, status: "cancelling" })
        : sendJson(res, 404, { error: "no running execution with that ID" });
    }
    return sendJson(res, 404, { error: "not found" });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  const urlHost = address.family === "IPv6" ? `[${address.address}]` : address.address;
  baseUrl = `http://${urlHost}:${address.port}`;
  return {
    url: baseUrl,
    health,
    authToken,
    ...(credential.file !== undefined && { authTokenFile: credential.file }),
    proposals,
    mutations,
    close: () =>
      new Promise<void>((resolve, reject) => {
        cravat.cancelAll();
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      }).then(() => Promise.all([conversations.close(), proposals.close(), mutations.flush()]).then(() => undefined)),
  };
}
