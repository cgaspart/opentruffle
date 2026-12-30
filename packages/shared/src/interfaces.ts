import type { Hono } from 'hono';
import type { AppManifest, Connection, CycleResult, InstallSession, InstallStep, ToolAnnotations } from './apps.js';
import type { Card, CardDraft, ContextItemDraft } from './cards.js';
import type { JSONSchema, JsonObject } from './common.js';
import type { EngineProfile, EngineUnit, LogLevel, OtConfig, Settings, SettingsKey } from './config.js';
import type {
  Approval,
  ApprovalDraft,
  AttachmentMeta,
  Citation,
  Node,
  NodeDraft,
  NodeStatus,
  Run,
  RunTrigger,
  SendMessage,
  Thread,
  ThreadCreate,
  ThreadKind,
  UserActionRequest,
} from './convo.js';
import type { DreamStatus } from './dream.js';
import type { BusEvent, EventPayloadInput, EventType } from './events.js';
import type {
  AssistantChatMessage,
  ChatChunk,
  ChatMessage,
  ChatRequest,
  ChatResult,
  EngineArgs,
  EngineHealth,
  EngineStatus,
  FrontierProvider,
  ModelManifest,
  PullProgress,
  SlotId,
  ToolSpec,
} from './inference.js';
import type { MapQueryResult } from './map.js';
import type {
  ChunkOwner,
  Insight,
  InsightChange,
  InsightScope,
  Memory,
  MemoryCreate,
  MemoryTrust,
  ProfileEntry,
  RecallPack,
  RetrievedItem,
  RetrieveOpts,
} from './memory.js';
import type { ReminderDraft, Schedule, ScheduleCreate, ScheduleSpec } from './schedules.js';
import type { CustomModelEntry, DiscoveredModelCandidate, SenderOrigin } from './server-tasks.js';
import type {
  ActivitySource,
  AmbientSetArgs,
  AmbientState,
  Job,
  NotificationDraft,
  PresencePing,
  Transcript,
} from './system.js';

// ===========================================================================
// Storage (structural so `shared` does not depend on better-sqlite3)
// ===========================================================================

export interface SqlRunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

export interface SqlStatement<Row = unknown> {
  run(...params: unknown[]): SqlRunResult;
  get(...params: unknown[]): Row | undefined;
  all(...params: unknown[]): Row[];
  iterate(...params: unknown[]): IterableIterator<Row>;
}

// biome-ignore lint/suspicious/noExplicitAny: mirrors better-sqlite3's VariableArgFunction
export type SqlVariableArgFunction = (...params: any[]) => unknown;
export type SqlArgumentTypes<F extends SqlVariableArgFunction> = F extends (...args: infer A) => unknown ? A : never;

/** better-sqlite3's transaction function: call it for BEGIN (deferred), or pick the lock mode. */
export interface SqlTransaction<F extends SqlVariableArgFunction> {
  (...params: SqlArgumentTypes<F>): ReturnType<F>;
  deferred(...params: SqlArgumentTypes<F>): ReturnType<F>;
  /** BEGIN IMMEDIATE: take the write lock up front (waits busy_timeout); use for read-then-write across processes. */
  immediate(...params: SqlArgumentTypes<F>): ReturnType<F>;
  exclusive(...params: SqlArgumentTypes<F>): ReturnType<F>;
}

/** The subset of better-sqlite3's `Database` every package may rely on. */
export interface SqlDb {
  // biome-ignore lint/suspicious/noExplicitAny: mirrors better-sqlite3's generic prepare()
  prepare<Row = any>(sql: string): SqlStatement<Row>;
  exec(sql: string): unknown;
  transaction<F extends SqlVariableArgFunction>(fn: F): SqlTransaction<F>;
  pragma(source: string, options?: { simple?: boolean }): unknown;
  close(): unknown;
  readonly open: boolean;
  readonly inTransaction: boolean;
  readonly name: string;
  readonly memory: boolean;
}

// ===========================================================================
// Kernel (§8.1)
// ===========================================================================

export interface Clock {
  now(): number;
  /** Schedule `fn` after `ms`; returns a cancel function. */
  setTimeout(fn: () => void, ms: number): () => void;
}

export interface Logger {
  level: LogLevel;
  trace(msg: string, fields?: Record<string, unknown>): void;
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
}

export interface EventBus {
  /**
   * Emits an event; returns its seq. Ephemeral events (`node.delta`, or `persist:false`) are not
   * persisted and do not advance the seq: they carry the seq of the latest persisted event, which
   * is what SSE writes as `id:` so Last-Event-ID replay never skips persisted events.
   */
  emit<T extends EventType>(type: T, payload: EventPayloadInput<T>, opts?: { persist?: boolean }): number;
  on<T extends EventType>(type: T | '*', fn: (e: BusEvent<T>) => void): () => void;
  /** Persisted events with seq > sinceSeq, ascending. */
  replay(sinceSeq: number): BusEvent[];
}

export interface EnqueueOptions {
  /** Unix ms; default now. */
  runAt?: number;
  /** Higher runs first (default 50). */
  priority?: number;
  /**
   * While a job with this key is queued, enqueue returns that job's id instead of adding one.
   * Debounce semantics: the key stays on the job while it runs, but an enqueue with the same key
   * during the run takes the key and creates exactly one follow-up job. A job re-queued for a
   * retry (or by a graceful stop) keeps the key if no follow-up took it, so enqueue returns the
   * retrying job; if a follow-up holds the key, the retry is queued without it and both run.
   * Terminal jobs release the key.
   */
  dedupeKey?: string;
  maxAttempts?: number;
}

export interface JobCtx {
  jobId: string;
  type: string;
  /** 1-based attempt number. */
  attempt: number;
  maxAttempts: number;
  /** Aborted on cancel() or queue stop. */
  signal: AbortSignal;
  /**
   * Hold the lease until at least now + `ms` (default: the queue's lease length). Never shortens a
   * lease; automatic renewal keeps the later of its own deadline and this one. If the lease was
   * lost (expired and re-leased elsewhere, or cancelled by another process), `signal` is aborted.
   */
  extendLease(ms?: number): void;
  log: Logger;
}

// biome-ignore lint/suspicious/noExplicitAny: handler payloads are typed by each registering package
export type JobHandler = (payload: any, ctx: JobCtx) => Promise<unknown>;

export interface JobQueue {
  enqueue(type: string, payload: unknown, o?: EnqueueOptions): string;
  register(type: string, handler: JobHandler, o?: { concurrency?: number }): void;
  cancel(id: string): void;
}

/** Lifecycle and inspection used by the composition root, tests and `ot`. */
export interface JobQueueControl extends JobQueue {
  start(): void;
  stop(): Promise<void>;
  /** Run every ready job (and retries that become ready) until none are ready; resolves when idle. */
  drain(): Promise<void>;
  get(id: string): Job | undefined;
  list(filter?: { state?: Job['state']; type?: string; limit?: number }): Job[];
}

export interface SettingsRepo {
  get<K extends SettingsKey>(key: K): Settings[K];
  set<K extends SettingsKey>(key: K, value: Settings[K]): void;
  patch(values: Partial<Settings>): Settings;
  all(): Settings;
  onChange(fn: (key: SettingsKey, value: unknown) => void): () => void;
}

/** What every domain package's factory receives from the composition root. */
export interface KernelDeps {
  db: SqlDb;
  bus: EventBus;
  jobs: JobQueue;
  clock: Clock;
  log: Logger;
  settings: SettingsRepo;
  config: OtConfig;
}

// ===========================================================================
// Inference (§8.1)
// ===========================================================================

export interface ChatEngine {
  chat(req: ChatRequest, o?: { signal?: AbortSignal; slot?: SlotId }): AsyncIterable<ChatChunk>;
  /** Non-streaming; supports json_schema response format. */
  complete(req: ChatRequest, o?: { signal?: AbortSignal; slot?: SlotId }): Promise<ChatResult>;
  saveSlot(slot: SlotId, name: string): Promise<void>;
  restoreSlot(slot: SlotId, name: string): Promise<boolean>;
  setAdapterScales(scales: { id: number; scale: number }[]): Promise<void>;
  health(): Promise<EngineHealth>;
}

export interface EmbedEngine {
  embed(texts: string[], kind: 'query' | 'doc'): Promise<Float32Array[]>;
  dim: number;
}

export interface RerankResult {
  index: number;
  score: number;
}

/** Optional cross-encoder reranker backed by `llama-server --reranking` (§4.6). */
export interface RerankEngine {
  rerank(query: string, documents: string[], o?: { topN?: number; signal?: AbortSignal }): Promise<RerankResult[]>;
}

export interface Supervisor {
  start(unit: EngineUnit, args?: EngineArgs): Promise<void>;
  stop(unit: EngineUnit): Promise<void>;
  restartCore(adapters: { activePath?: string; previousPath?: string; candidatePath?: string }): Promise<void>;
  status(): Promise<EngineStatus[]>;
}

/**
 * The supervisor the composition root drives (`PUT /system/profile`, §2.4 profiles): the
 * Supervisor plus runtime profile switching. `createSupervisor` returns one; packages that only
 * start/stop units (Dream) keep depending on Supervisor and may read `profile()` when present.
 */
export interface ProfileSupervisor extends Supervisor {
  /**
   * Switch to `profile`: check its model files and memory budget, stop the units it does not use,
   * start (or restart) its own; on failure bring the previous profile back and rethrow.
   */
  applyProfile(profile: EngineProfile): Promise<void>;
  /** The profile the engines run now (ChatEngine resolution follows it). */
  profile(): EngineProfile;
}

export interface ModelRegistry {
  manifest(): ModelManifest | null;
  pull(
    o: { profile: string; includeDreamBase?: boolean; signal?: AbortSignal },
    onProgress?: (p: PullProgress) => void,
  ): Promise<ModelManifest>;
  verify(): Promise<{ ok: boolean; problems: string[] }>;
}

export interface FrontierClient {
  available(): boolean;
  provider(): FrontierProvider | null;
  ask(prompt: string, o?: { signal?: AbortSignal }): Promise<string>;
}

// ===========================================================================
// Tools and permissions (§4.2, §4.3)
// ===========================================================================

export interface ToolResult {
  /** Text returned to the model. */
  content: string;
  /** Structured payload persisted on the tool_result node. */
  data?: unknown;
  isError?: boolean;
  /** Citations surfaced on the assistant answer. */
  citations?: Citation[];
  /** Attachments created by the tool to link onto the assistant reply. */
  attachment_ids?: string[];
}

export interface TrustedRequest {
  nodeId: number;
  text: string;
  origin: SenderOrigin;
}

export interface AgentSendOptions {
  /** Authenticated sender provenance captured at the HTTP/MCP/Shortcuts boundary. */
  origin?: SenderOrigin;
}

export interface ToolCtx {
  runId: string;
  threadId: number;
  trigger: RunTrigger;
  connectionId?: string;
  /** Set when the call originates from a Home card (card action, live card poll). */
  cardId?: string;
  /** Server-captured initiating user request and provenance for owner-gated tools. */
  trustedRequest?: TrustedRequest;
  signal: AbortSignal;
  /** Live status for the tool's action chip; emitted as `node.delta` channel 'progress' (C8). */
  progress(msg: string): void;
}

/** Context for AgentApi.callTool: a ToolCtx without the run-loop-only fields. */
export type CallToolCtx = Omit<ToolCtx, 'progress' | 'signal'> & { signal?: AbortSignal; cardId?: string };

/** AgentApi.callTool outcome: the tool ran (possibly with isError), or it is parked on an approval. */
export type CallToolResult = ToolResult | { approval: Approval };

/** Permission-relevant annotations of a tool (§4.3). */
export type ToolCallAnnotations = { readOnlyHint?: boolean; destructiveHint?: boolean; payment?: boolean };

export interface Tool {
  name: string;
  description: string;
  inputSchema: JSONSchema;
  /** Static annotations: what any call of the tool may do (the conservative reading). */
  annotations: ToolCallAnnotations;
  /**
   * Optional per-call classification (§4.3, §4.10). When present, the permission gate uses the
   * annotations it returns for this call in place of `annotations`, e.g. a browser click on a
   * link is not destructive while one on "Place order" is a payment. It must be cheap, pure with
   * respect to the call (no side effects) and must not throw; a gate that does not know the hook
   * falls back to the static annotations, so those stay the conservative reading.
   */
  classify?(args: unknown): ToolCallAnnotations;
  execute(args: unknown, ctx: ToolCtx): Promise<ToolResult>;
}

export interface ToolProvider {
  id: string;
  tools(ctx: { threadKind: ThreadKind }): Tool[];
}

/** A tool call resolved against the registry / tool_index. */
export interface ResolvedToolCall {
  callId: string;
  /** Built-in name or qualified `<app>.<connection>.<tool>`. */
  name: string;
  args: unknown;
  annotations: ToolAnnotations;
  appId?: string;
  connection?: Pick<Connection, 'id' | 'permission' | 'allow_proactive_writes' | 'review_notes'>;
  tool?: Tool;
}

export type PermissionDecision = 'allow' | 'deny' | { approve: ApprovalDraft };

export interface PermissionGate {
  check(call: ResolvedToolCall, ctx: ToolCtx): Promise<PermissionDecision>;
}

export interface ToolRegistry {
  registerProvider(p: ToolProvider): void;
  /** The fixed toolset for a thread kind (§4.2). */
  toolset(threadKind: ThreadKind): Tool[];
  resolve(name: string): ResolvedToolCall['tool'] | undefined;
}

// ===========================================================================
// Agent, memory, proactive (§8.1)
// ===========================================================================

export interface RunOutcome {
  run: Run;
  /** Content of the run's final assistant message node (null if it produced none). */
  finalText: string | null;
  /** Every node written by the run, ascending id. */
  nodes: Node[];
}

/** AgentApi.reconstructPrompt result: exactly what the engine received for one run step. */
export interface ReconstructedPrompt {
  messages: ChatMessage[];
  /** Recovered from `run_steps.manifest.toolset_hash` via the agent's `toolsets` table. */
  tools: ToolSpec[];
  /** The recorded assistant turn for this step (`run_steps.completion_node_id`, with tool calls). */
  completion: AssistantChatMessage;
  /** `chat_template_kwargs` the request used (e.g. `{enable_thinking:true}`). */
  chatTemplateKwargs: Record<string, unknown>;
}

/** Options for storing a blob as an attachment (AttachmentWriter). */
export interface AttachmentPut {
  /** Content type; sniffed/guessed from the filename when absent or generic. */
  mime?: string;
  filename?: string | null;
  /** Shown under the attachment (e.g. a meeting title). */
  caption?: string | null;
}

/**
 * Content-addressed attachment storage (`blobs/sha256/ab/cd/<hash>` plus an `attachments` row,
 * §2.3): the in-process counterpart of `POST /attachments`. Implemented by the agent (its
 * AttachmentStore: documents are text-extracted and indexed, images queued for captioning) and
 * handed to packages that produce files: speech (meeting recordings), browser (screenshots),
 * connectors through ConnectionCtx (email attachments), devworld.
 */
export interface AttachmentWriter {
  /** Store bytes (at most MAX_ATTACHMENT_BYTES); idempotent per content. */
  put(bytes: Uint8Array, o?: AttachmentPut): Promise<AttachmentMeta>;
  /**
   * Store a file without buffering it (long recordings may exceed the upload limit). The file is
   * moved into the blob store when `move` is set (same filesystem), else copied.
   */
  putFile(path: string, o?: AttachmentPut & { move?: boolean }): Promise<AttachmentMeta>;
  get(id: string): AttachmentMeta | undefined;
  /**
   * Read the raw bytes of a stored attachment, or `null` if the blob file is missing on disk.
   * Throws when `maxBytes` is supplied and the blob exceeds it.
   */
  read(id: string, o?: { maxBytes?: number }): Uint8Array | null;
}

/** One entry in the persistent shared workspace (`<dataDir>/workspace`). */
export interface WorkspaceFileEntry {
  /** Workspace-relative POSIX path (never leading `/`, never `..`). */
  path: string;
  kind: 'file' | 'dir';
  bytes: number;
  mtime: number;
}

/**
 * Persistent shared file workspace (`<dataDir>/workspace`, mounted as `/workspace` inside sandbox
 * executions). Bridges chat attachments, agent tools, and sandbox runs without exposing raw
 * content-addressed blobs or host paths.
 */
export interface WorkspacePort {
  /** Absolute host directory backing the persistent shared workspace. */
  readonly rootDir: string;
  /** Resolve a workspace-relative path safely (rejecting traversal, symlinks and escape). */
  resolve(relPath: string): string;
  /** List files and directories under `relDir` (default: workspace root). */
  list(relDir?: string, o?: { recursive?: boolean; limit?: number }): WorkspaceFileEntry[];
  /** Read raw file bytes safely (O_NOFOLLOW + containment + maxBytes cap). */
  readBytes(relPath: string, o?: { maxBytes?: number }): Uint8Array;
  /** Write raw file bytes atomically (enforcing per-file and workspace quotas). */
  writeBytes(relPath: string, bytes: Uint8Array): WorkspaceFileEntry;
  /** Remove a file or directory inside the workspace. Returns true if something was removed. */
  remove(relPath: string, o?: { recursive?: boolean }): boolean;
  /**
   * Copy a stored attachment into the workspace (default: `uploads/<safe-name>` or `dest`) so
   * sandbox code and workspace tools can read/process it directly on disk.
   */
  stageAttachment(attachmentId: string, dest?: string): { entry: WorkspaceFileEntry; meta: AttachmentMeta };
  /**
   * Promote a workspace file into AttachmentStore via `putFile()` (zero stdio base64 overhead,
   * supporting files up to MAX_ATTACHMENT_BYTES).
   */
  exportAttachment(relPath: string, o?: AttachmentPut): Promise<AttachmentMeta>;
}

/** AgentApi.updateNode: the fields other packages may change on a stored node. */
export interface NodePatch {
  content?: string;
  data?: JsonObject | null;
  /** Merge `data` into the stored object instead of replacing it. */
  mergeData?: boolean;
  status?: NodeStatus;
  pending_user_response?: boolean;
}

/**
 * Inline setup and sign-in prompts in Convo (§1.2 C5, A5, A7, C17; see USER_ACTION_KEY in
 * convo.ts). Implemented by the agent (`AgentModule.userActions`), which keeps the prompt nodes;
 * apps reports through it (AppsDeps.convo) how install sessions end, connections that need a new
 * sign-in, sign-ins that work again and removals, so a prompt stops waiting whether the user
 * finishes it inline, in Settings → Apps or from the Home sign-in card.
 */
export interface UserActionsPort {
  /** An install session ended: done, error or cancelled. */
  installEnded(s: Pick<InstallSession, 'id' | 'app_id' | 'connection_id' | 'status' | 'error'>): void;
  /** A connection needs the user to sign in again (A5): tell them in Convo. */
  needsSignIn(req: UserActionRequest): void;
  /**
   * A connection that needed a new sign-in works again without a reconnect (a call or background
   * cycle that was already in flight succeeded): its sign-in prompts stop waiting.
   */
  signedIn(o: { appId: string; connectionId: string }): void;
  /** A connection, or the whole app when `connectionId` is absent, was removed. */
  removed(o: { appId: string; connectionId?: string | null }): void;
}

export interface AgentApi {
  send(threadId: number, msg: SendMessage, opts?: AgentSendOptions): Promise<{ nodeId: number; runId: string }>;
  startRun(threadId: number, trigger: RunTrigger, seed?: NodeDraft[]): Promise<string>;
  interrupt(threadId: number): void;
  appendNode(threadId: number, node: NodeDraft): number;
  /**
   * Change a stored node (only the agent writes `nodes`, §3.1) and emit `node.updated` with the
   * full node. `data` replaces the whole object unless `mergeData` is set. Throws when the node
   * does not exist.
   */
  updateNode(id: number, patch: NodePatch): Node;
  registerProvider(p: ToolProvider): void;

  /** Create a card/side/meeting/automation thread (§3.1: only the agent writes `threads`). */
  createThread(t: ThreadCreate): Thread;
  /** First thread matching every given field (e.g. the card thread for `card_id`, H4). */
  findThread(q: { card_id?: string; kind?: ThreadKind }): Thread | undefined;
  /** A thread by id (hidden ones included); other packages never read the `threads` table. */
  getThread(id: number): Thread | undefined;

  /**
   * Execute a tool outside the run loop (card actions H5, live cards, schedule `gate_tool` and
   * `{type:'tool'}` actions §4.8, sandbox `ot.call_tool` §4.10). Resolves built-ins and qualified
   * app tools, runs the PermissionGate with `ctx.trigger`, writes `audit_log`, and when approval
   * is needed creates the approval (and approval card when `ctx.cardId` is set) and returns it
   * instead of executing.
   */
  callTool(name: string, args: unknown, ctx: CallToolCtx): Promise<CallToolResult>;

  /**
   * Resolve when the run reaches a terminal status (`ok`, `error`, `interrupted`, `timeout`,
   * `fence_lost`) or parks on `interaction_required`. Rejects on timeout or abort; the run itself
   * keeps going. Used by `POST /shortcuts/ask` (60 s), MCP `convo_send` and Dream datagen.
   */
  waitRun(runId: string, o?: { timeoutMs?: number; signal?: AbortSignal }): Promise<RunOutcome>;

  /**
   * Rebuild the exact prompt of a recorded run step from `run_steps.manifest` using the same
   * assembler as live runs (§4.4), optionally swapping the insight set and inserting a `<lesson>`
   * block into the system section (Dream export, §4.7.2 step 7).
   */
  reconstructPrompt(
    runId: string,
    step: number,
    override?: { insights?: Insight[]; lesson?: string },
  ): Promise<ReconstructedPrompt>;

  /** Record a client presence ping (`POST /presence`); drives "unread++ if no client is viewing" (§4.1). */
  notePresence(p: PresencePing & { device_id: string; at?: number }): void;
}

export interface Retriever {
  search(q: string, o: RetrieveOpts): Promise<RetrievedItem[]>;
  index(owner: ChunkOwner, text: string, occurredAt?: number): void;
}

export interface MemoryApi {
  recallFor(threadId: number, query: string, budgetTokens: number): Promise<RecallPack>;
  insightsAsOf(ts: number, scope?: InsightScope): Insight[];
  profile(): ProfileEntry[];
  customInstructions(): string;
  /** `insight_changes`, oldest first; `undreamed` = `dreamed_in IS NULL` (Dream datagen, §4.7.2 step 1). */
  insightChanges(o: { undreamed?: boolean; since?: number; limit?: number }): InsightChange[];
  /** Set `dreamed_in = dreamId` on these changes (after a dream consumed them). */
  markDreamed(changeIds: string[], dreamId: string): void;
}

/**
 * Memory writes as the user makes them (Settings → Memory, `POST /memory/items`,
 * `POST /memory/profile`, `PUT /memory/custom-instructions`): trust `user`, dedupe/supersede as
 * the memory writer does, `memory.changed` emitted. Used by the HTTP routes, devworld seeding and
 * any composition-root tooling, instead of reaching into memory's internals.
 */
export interface MemoryWritePort {
  /** Create (or reinforce/supersede) a memory; throws on invalid input (unknown entity ids …). */
  writeMemory(m: MemoryCreate, o?: { trust?: MemoryTrust; cause?: string }): Promise<Memory>;
  /** Upsert a profile entry by key; null when the trust gate kept it out of the profile. */
  setProfile(key: string, value: string, o?: { trust?: MemoryTrust; cause?: string }): Promise<ProfileEntry | null>;
  setCustomInstructions(text: string): void;
}

/** Implemented by proactive. */
export interface ContextSink {
  submit(item: ContextItemDraft): Promise<void>;
}

export interface Notifier {
  notify(n: NotificationDraft): Promise<void>;
}

export interface CardStore {
  upsert(c: CardDraft): Card;
  remove(id: string): void;
  active(): Card[];
}

export interface Scheduler {
  start(): void;
  stop(): void;
  create(s: ScheduleCreate & { owner?: Schedule['owner']; app_id?: string | null }): Schedule;
  remove(id: string): void;
  runNow(id: string): Promise<{ runId: string | null; jobId: string | null }>;
  reminder(r: ReminderDraft): Schedule;
}

export interface ProactiveApi extends ContextSink {
  cards: CardStore;
  scheduler: Scheduler;
}

// ===========================================================================
// Apps (§4.9)
// ===========================================================================

export interface Vault {
  get(ref: string): Promise<Record<string, unknown> | null>;
  put(ref: string, value: Record<string, unknown>): Promise<void>;
  delete(ref: string): Promise<void>;
}

export interface ConnectionCtx {
  appId: string;
  connectionId: string;
  label: string;
  /** Read a secret value or OAuth token from the vault. */
  secret(key: string): Promise<string | undefined>;
  /** Persisted per-connection cursor (e.g. Gmail historyId). */
  cursor: { get(): string | undefined; set(v: string): void };
  /** Report an auth failure (3 consecutive → needs_auth, A5). */
  authFailed(detail?: string): void;
  dataDir: string;
  log: Logger;
  fetch: typeof fetch;
  /**
   * Store a downloaded file (an email attachment, a shared document) as an attachment the user
   * and the model can open (`GET /attachments/:id`). Absent when the runtime has no blob store.
   */
  attachments?: AttachmentWriter;
}

export interface BuiltinApp {
  manifest: AppManifest;
  /** The connection's tools now (synchronous; may be a cached or curated list). */
  foreground?(conn: ConnectionCtx): Tool[];
  /**
   * Re-discover the connection's tools (a remote MCP preset's `tools/list`). The apps runtime
   * awaits it when it indexes tools (install, reconnect, rename, `apps.tool_index_refresh`, and
   * once after start) and indexes what it returns; on failure it falls back to `foreground`.
   * A built-in with `manifest.remote_mcp` and neither hook is served by the MCP pool directly.
   */
  discover?(conn: ConnectionCtx, signal?: AbortSignal): Promise<Tool[]>;
  background?: {
    defaultSchedule: ScheduleSpec;
    cycle(conn: ConnectionCtx, sink: ContextSink, signal: AbortSignal): Promise<CycleResult>;
  };
  installSteps?: InstallStep[];
}

export interface AppsApi {
  vault: Vault;
  /**
   * Run one background cycle for a connection now (also the `JOB_TYPES.appCycle` handler that
   * apps registers). Ingests through the ContextSink; three auth failures → needs_auth (A5).
   */
  runCycle(connectionId: string, signal?: AbortSignal): Promise<CycleResult>;
  /** Call an indexed app tool by qualified name (behind the permission gate in the agent). */
  callTool(qualifiedName: string, args: unknown, ctx: ToolCtx): Promise<ToolResult>;
  connections(appId?: string): Connection[];
}

// ===========================================================================
// Other domains (§8.1)
// ===========================================================================

export interface DreamApi {
  status(): DreamStatus;
  runNow(): Promise<void>;
  wake(): Promise<void>;
  activate(adapterId: string | null): Promise<void>;
  /**
   * Report user activity; resets the idle timer (§4.7.1: idle = no user message, PWA foreground
   * ping or /v1 request for 45 min). Called by the agent (user messages), and by the server
   * (`POST /presence` foreground, `/v1/*`, API-key requests).
   */
  noteActivity(source: ActivitySource, at?: number): void;
}

export interface SpeechApi {
  transcribe(audio: Buffer, mime: string): Promise<Transcript>;
  synthesize(text: string, voice?: string): Promise<Buffer>;
}

export interface MapApi {
  rebuild(o: { full: boolean }): Promise<void>;
  query(q: string): Promise<MapQueryResult>;
}

export interface AmbientApi {
  set(args: AmbientSetArgs): Promise<void>;
  state(): AmbientState;
}

export interface BrowserApi {
  /** URL of the authenticated noVNC proxy for a login profile. */
  vncUrl(profile: string): string;
  close(profile?: string): Promise<void>;
}

export interface SandboxApi {
  run(name: string, args: unknown, ctx: ToolCtx): Promise<ToolResult>;
}

// ===========================================================================
// Package factory contract (§3.1 rule, §8.2 "Chunk 11 can start against stubs")
// Every domain package exports `create<X>(deps): X`, `http(deps): Hono` and
// `tools(deps): ToolProvider`. Only packages/server/src/main.ts wires them.
// ===========================================================================

export type HttpFactory<D> = (deps: D) => Hono;
export type ToolsFactory<D> = (deps: D) => ToolProvider;

// --- inference ---
export interface InferenceDeps extends Pick<KernelDeps, 'clock' | 'log' | 'config'> {
  fetch?: typeof fetch;
}
export type CreateChatEngine = (deps: InferenceDeps & { baseUrl: string; model?: string }) => ChatEngine;
export type CreateEmbedEngine = (deps: InferenceDeps & { baseUrl: string; dim?: number }) => EmbedEngine;
export type CreateRerankEngine = (deps: InferenceDeps & { baseUrl: string; model?: string }) => RerankEngine;
export type CreateSupervisor = (
  deps: InferenceDeps & {
    run?: (cmd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
  },
) => ProfileSupervisor;
export type CreateModelRegistry = (deps: InferenceDeps & { dataDir: string }) => ModelRegistry;
export type CreateFrontier = (
  deps: InferenceDeps & { settings: SettingsRepo; secret(key: string): Promise<string | undefined> },
) => FrontierClient;

// --- server tasks host boundary (docs/server-tasks.md) ---
export interface TailscaleInspection {
  installed: boolean;
  daemon_running: boolean;
  backend_state: 'not_installed' | 'stopped' | 'needs_login' | 'running';
  dns_name: string | null;
  tailscale_ips: string[];
  login_url: string | null;
  serve_configured: boolean;
  serve_ours: boolean;
  serve_funnel: boolean;
  serve_conflict: boolean;
  existing_serve_routes: string[];
}

export interface TailscaleConnectResult {
  state: 'running' | 'needs_login' | 'stopped';
  dns_name: string | null;
  tailscale_ips: string[];
  login_url: string | null;
}

export interface TailscaleHostPort {
  inspect(): Promise<TailscaleInspection>;
  install(signal?: AbortSignal): Promise<{ ok: boolean; detail: string }>;
  connect(loginServer?: string | null, signal?: AbortSignal): Promise<TailscaleConnectResult>;
  enableServe(loginServer?: string | null): Promise<{ url: string | null; detail: string }>;
  snapshotServe(): Promise<string | null>;
  restoreServe(snapshot: string | null): Promise<void>;
}

export interface CustomModelDownloadProgress {
  file: string;
  bytes_done: number;
  bytes_total: number;
  phase: 'resolving' | 'downloading' | 'verifying' | 'done' | 'error';
  error?: string;
}

export interface CustomModelCatalogPort {
  discover(
    query: string,
    opts?: { trustedOrgs?: readonly string[]; signal?: AbortSignal; maxMemoryBytes?: number },
  ): Promise<DiscoveredModelCandidate>;
  download(
    candidate: DiscoveredModelCandidate,
    opts?: { budgetBytes?: number; reserveFreeBytes?: number; signal?: AbortSignal },
    onProgress?: (p: CustomModelDownloadProgress) => void,
  ): Promise<CustomModelEntry>;
  list(): CustomModelEntry[];
  totalBytes(): number;
  verify(id?: string): Promise<{ ok: boolean; problems: string[] }>;
  remove(id: string): boolean;
  readonly customModelsDir: string;
}

export interface HostCommandResult {
  code: number;
  stdout: string;
  stderr: string;
  signal?: string | null;
  timedOut?: boolean;
}

export type HostCommandRunner = (
  cmd: string,
  args: string[],
  opts?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal },
) => Promise<HostCommandResult>;

export interface ServerTaskHostPort {
  customModels?: CustomModelCatalogPort;
  tailscale?: TailscaleHostPort;
  runCommand?: HostCommandRunner;
  freeDiskBytes?: () => number;
  platformInfo?: () => {
    platform: string;
    arch: string;
    distro?: string;
    packageManager?: 'apt' | 'dnf' | 'pacman' | null;
  };
  backupsDir?: string;
}

// --- agent ---
export interface AgentDeps extends KernelDeps {
  chat: ChatEngine;
  memory?: MemoryApi;
  retriever?: Retriever;
  notifier?: Notifier;
  apps?: AppsApi;
  /**
   * Lazy because dream is built after the agent. While `status().current?.status === 'training'`
   * the agent queues user messages ("Dreaming — back by …") and calls `wake()`; every user message
   * calls `noteActivity('user_message')`.
   */
  dream?: () => Pick<DreamApi, 'status' | 'wake' | 'noteActivity'>;
  blobsDir: string;
  /** Persistent shared workspace root (`<dataDir>/workspace`). When set, registers `workspace_*` tools. */
  workspaceDir?: string;
  /** Host boundary services for background server tasks (models, Tailscale, isolated host ops). */
  serverTaskHost?: ServerTaskHostPort;
}
export type AgentModule = AgentApi & {
  tools: ToolRegistry;
  gate: PermissionGate;
  attachments: AttachmentWriter;
  /** Persistent shared workspace (`<dataDir>/workspace`), handed to sandbox as `SandboxDeps.workspace`. */
  workspace?: WorkspacePort;
  /** Convo's setup and sign-in prompts, handed to apps as AppsDeps.convo. */
  userActions: UserActionsPort;
};
export type CreateAgent = (deps: AgentDeps) => AgentModule;

// --- memory ---
export interface MemoryDeps extends KernelDeps {
  chat: ChatEngine;
  embed: EmbedEngine;
  /** Optional cross-encoder reranker (§4.6); retrieval degrades to RRF+MMR when absent. */
  rerank?: RerankEngine;
  /** Weekly review's automation-proposal cards (H9). Lazy: proactive is built after memory. */
  cards?: () => CardStore;
}
export type MemoryModule = MemoryApi & { retriever: Retriever; writes: MemoryWritePort };
export type CreateMemory = (deps: MemoryDeps) => MemoryModule;

// --- proactive ---
/**
 * Built before apps. Schedule actions reach other packages without direct deps: `{type:'tool'}` and
 * `gate_tool` go through `agent.callTool` (trigger 'schedule'), `{type:'app_cycle'}` enqueues
 * `JOB_TYPES.appCycle` with an AppCycleJobPayload (apps registers the handler), and
 * `{type:'job'}` enqueues the named job.
 */
export interface ProactiveDeps extends KernelDeps {
  agent: AgentApi;
  retriever: Retriever;
  memory: MemoryApi;
  notifier: Notifier;
  chat: ChatEngine;
}
export type CreateProactive = (deps: ProactiveDeps) => ProactiveApi;

// --- apps ---
export interface AppsDeps extends KernelDeps {
  sink: ContextSink;
  notifier: Notifier;
  /** Creates/removes `owner:'app'` schedules from `background.default_schedule` (live, not via SQL). */
  scheduler: Scheduler;
  /** A5 sign-in cards, O6 app-update cards. */
  cards: CardStore;
  embed?: EmbedEngine;
  builtinApps: BuiltinApp[];
  /** Podman libpod socket path; absent → ProcessRunner only. */
  podmanSocket?: string;
  /** Blob store handed to built-in apps as ConnectionCtx.attachments (the agent's). */
  attachments?: AttachmentWriter;
  /** Convo's inline setup and sign-in prompts (the agent's `userActions`); absent: nothing to tell. */
  convo?: UserActionsPort;
}
export type CreateApps = (deps: AppsDeps) => AppsApi;

// --- browser / sandbox ---
export interface BrowserDeps extends KernelDeps {
  vault?: Vault;
  /** Where screenshots are stored (the agent's AttachmentWriter). */
  attachments?: AttachmentWriter;
}
export type CreateBrowser = (deps: BrowserDeps) => BrowserApi;
/** `ot.call_tool` goes through `agent.callTool` (built-ins and app tools, gate, audit). */
export interface SandboxDeps extends KernelDeps {
  agent: AgentApi;
  gate: PermissionGate;
  apps: AppsApi;
  notifier: Notifier;
  sink: ContextSink;
  /** Blob store for files self-authored tools attach via `ot.attach()` (the agent's). */
  attachments?: AttachmentWriter;
  /** Persistent shared workspace mounted at `/workspace` inside sandbox runs (the agent's). */
  workspace?: WorkspacePort;
}
export type CreateSandbox = (deps: SandboxDeps) => SandboxApi;

// --- speech ---
export interface SpeechDeps extends KernelDeps {
  modelsDir: string;
  agent: AgentApi;
  /** Where meeting recordings are stored (the agent's AttachmentWriter). */
  attachments?: AttachmentWriter;
}
export type CreateSpeech = (deps: SpeechDeps) => SpeechApi;

// --- map ---
export interface MapDeps extends KernelDeps {
  chat: ChatEngine;
  embed: EmbedEngine;
  retriever: Retriever;
  agent: AgentApi;
  /** `project_create` confirmation and M8 moodboard cards. Lazy for symmetry with MemoryDeps. */
  cards?: () => CardStore;
}
export type CreateMap = (deps: MapDeps) => MapApi;

// --- dream ---
export interface DreamDeps extends KernelDeps {
  chat: ChatEngine;
  supervisor: Supervisor;
  agent: AgentApi;
  memory: MemoryApi;
  retriever: Retriever;
  notifier: Notifier;
  /** Runs the trainer container; injectable for FakeTrainer. */
  trainer?: {
    run(configPath: string, signal: AbortSignal, onLine: (line: unknown) => void): Promise<{ code: number }>;
  };
}
export type CreateDream = (deps: DreamDeps) => DreamApi;

// --- notify / ambient ---
export interface NotifyDeps extends KernelDeps {
  vault?: Vault;
}
export type CreateNotifier = (deps: NotifyDeps) => Notifier;
export type CreateAmbient = (deps: KernelDeps) => AmbientApi;
