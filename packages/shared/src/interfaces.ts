import type { Hono } from 'hono';
import type { AppManifest, Connection, CycleResult, InstallStep, ToolAnnotations } from './apps.js';
import type { Card, CardDraft, ContextItemDraft } from './cards.js';
import type { JSONSchema } from './common.js';
import type { EngineUnit, LogLevel, OtConfig, Settings, SettingsKey } from './config.js';
import type { ApprovalDraft, Citation, NodeDraft, RunTrigger, SendMessage, ThreadKind } from './convo.js';
import type { DreamStatus } from './dream.js';
import type { BusEvent, EventPayloadInput, EventType } from './events.js';
import type {
  ChatChunk,
  ChatRequest,
  ChatResult,
  EngineArgs,
  EngineHealth,
  EngineStatus,
  FrontierProvider,
  ModelManifest,
  PullProgress,
  SlotId,
} from './inference.js';
import type { MapQueryResult } from './map.js';
import type {
  ChunkOwner,
  Insight,
  InsightScope,
  ProfileEntry,
  RecallPack,
  RetrievedItem,
  RetrieveOpts,
} from './memory.js';
import type { ReminderDraft, Schedule, ScheduleCreate, ScheduleSpec } from './schedules.js';
import type { AmbientSetArgs, AmbientState, Job, NotificationDraft, Transcript } from './system.js';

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

/** The subset of better-sqlite3's `Database` every package may rely on. */
export interface SqlDb {
  // biome-ignore lint/suspicious/noExplicitAny: mirrors better-sqlite3's generic prepare()
  prepare<Row = any>(sql: string): SqlStatement<Row>;
  exec(sql: string): unknown;
  transaction<F extends SqlVariableArgFunction>(fn: F): (...params: SqlArgumentTypes<F>) => ReturnType<F>;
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
  /** Emits an event; returns its seq. `node.delta` is never persisted. */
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
  /** While a job with this key is queued, enqueue returns that job's id. */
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
  /** Extend the lease (default: by the queue's lease length). */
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

export interface Supervisor {
  start(unit: EngineUnit, args?: EngineArgs): Promise<void>;
  stop(unit: EngineUnit): Promise<void>;
  restartCore(adapters: { activePath?: string; previousPath?: string; candidatePath?: string }): Promise<void>;
  status(): Promise<EngineStatus[]>;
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
}

export interface ToolCtx {
  runId: string;
  threadId: number;
  trigger: RunTrigger;
  connectionId?: string;
  signal: AbortSignal;
  progress(msg: string): void;
}

export interface Tool {
  name: string;
  description: string;
  inputSchema: JSONSchema;
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; payment?: boolean };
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

export interface AgentApi {
  send(threadId: number, msg: SendMessage): Promise<{ nodeId: number; runId: string }>;
  startRun(threadId: number, trigger: RunTrigger, seed?: NodeDraft[]): Promise<string>;
  interrupt(threadId: number): void;
  appendNode(threadId: number, node: NodeDraft): number;
  registerProvider(p: ToolProvider): void;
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
}

export interface BuiltinApp {
  manifest: AppManifest;
  foreground?(conn: ConnectionCtx): Tool[];
  background?: {
    defaultSchedule: ScheduleSpec;
    cycle(conn: ConnectionCtx, sink: ContextSink, signal: AbortSignal): Promise<CycleResult>;
  };
  installSteps?: InstallStep[];
}

export interface AppsApi {
  vault: Vault;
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
export type CreateSupervisor = (
  deps: InferenceDeps & {
    run?: (cmd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
  },
) => Supervisor;
export type CreateModelRegistry = (deps: InferenceDeps & { dataDir: string }) => ModelRegistry;
export type CreateFrontier = (
  deps: InferenceDeps & { settings: SettingsRepo; secret(key: string): Promise<string | undefined> },
) => FrontierClient;

// --- agent ---
export interface AgentDeps extends KernelDeps {
  chat: ChatEngine;
  memory?: MemoryApi;
  retriever?: Retriever;
  notifier?: Notifier;
  apps?: AppsApi;
  blobsDir: string;
}
export type AgentModule = AgentApi & { tools: ToolRegistry; gate: PermissionGate };
export type CreateAgent = (deps: AgentDeps) => AgentModule;

// --- memory ---
export interface MemoryDeps extends KernelDeps {
  chat: ChatEngine;
  embed: EmbedEngine;
}
export type MemoryModule = MemoryApi & { retriever: Retriever };
export type CreateMemory = (deps: MemoryDeps) => MemoryModule;

// --- proactive ---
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
  embed?: EmbedEngine;
  builtinApps: BuiltinApp[];
  /** Podman libpod socket path; absent → ProcessRunner only. */
  podmanSocket?: string;
}
export type CreateApps = (deps: AppsDeps) => AppsApi;

// --- browser / sandbox ---
export interface BrowserDeps extends KernelDeps {
  vault?: Vault;
}
export type CreateBrowser = (deps: BrowserDeps) => BrowserApi;
export interface SandboxDeps extends KernelDeps {
  agent: AgentApi;
  gate: PermissionGate;
  apps: AppsApi;
  notifier: Notifier;
  sink: ContextSink;
}
export type CreateSandbox = (deps: SandboxDeps) => SandboxApi;

// --- speech ---
export interface SpeechDeps extends KernelDeps {
  modelsDir: string;
  agent: AgentApi;
}
export type CreateSpeech = (deps: SpeechDeps) => SpeechApi;

// --- map ---
export interface MapDeps extends KernelDeps {
  chat: ChatEngine;
  embed: EmbedEngine;
  retriever: Retriever;
  agent: AgentApi;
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
