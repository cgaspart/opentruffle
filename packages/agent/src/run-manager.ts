import {
  AGENT_LIMITS,
  type AgentSendOptions,
  ALWAYS_APPROVE_TOOLS,
  type Approval,
  type ApprovalDraft,
  type BusEvent,
  type CallToolCtx,
  type CallToolResult,
  type ChatChunk,
  type ChatEngine,
  type ChatRequest,
  type Citation,
  type Clock,
  CORE_ENGINE_DEFAULTS,
  type DreamApi,
  type EventBus,
  isOwnerOrigin,
  JOB_TYPES,
  type JobQueue,
  type JsonObject,
  type Logger,
  type MemoryApi,
  NODE_ROLE_BY_KIND,
  type Node,
  NodeDraft,
  type Notifier,
  PRESENCE_TTL_MS,
  type PresencePing,
  RETRIEVAL,
  type ReasoningEffort,
  type ResolvedToolCall,
  type Retriever,
  type Run,
  type RunMetrics,
  type RunOutcome,
  type RunStatus,
  type RunTrigger,
  SenderOrigin,
  SendMessage,
  type SettingsRepo,
  SLOTS,
  type SlotId,
  type SqlDb,
  TERMINAL_RUN_STATUSES,
  THREAD_IDS,
  type Thread,
  type Tool,
  type ToolCtx,
  type ToolResult,
  type ToolSpec,
  type TrustedRequest,
} from '@opentruffle/shared';
import type { ApprovalStore } from './approvals.js';
import type { Compactor } from './compaction.js';
import type { ContextAssembler, Prefix } from './context.js';
import { type DynamicTools, ToolCallError } from './dynamic-tools.js';
import type { LinkUnfurler } from './link-previews.js';
import type { NodeInsert, NodeStore } from './nodes.js';
import { ACTIVE_RUN_STATUSES, type RunStore } from './runs.js';
import { validateArgs } from './runtime/pi.js';
import type {
  AgentRuntime,
  RuntimeOutcome,
  RuntimeTool,
  RuntimeToolCall,
  StepEnd,
  ToolGateDecision,
} from './runtime/types.js';
import { PREEMPTIBLE_TRIGGERS, type SlotLease, type SlotManager, slotForThread, TRIGGER_PRIORITY } from './slots.js';
import type { ThreadStore } from './threads.js';
import type { AgentGate } from './tools/gate.js';
import { audit, isWriteCall } from './tools/gate.js';
import type { Registry } from './tools/registry.js';
import { trustedUserActionOf, type UserActions } from './user-actions.js';
import {
  AgentError,
  type AgentLimitValues,
  errorMessage,
  estimateTokens,
  isContextOverflowError,
  isFenceLost,
  truncate,
  words,
} from './util.js';

export type RunLimits = Pick<
  AgentLimitValues,
  'maxSteps' | 'wallClockMs' | 'reflectDebounceMs' | 'recallBudgetTokens' | 'bulletinDigestMax'
> & {
  /**
   * Largest request (estimated tokens) sent to the engine: the slot's context minus room for
   * the answer. A thread above it is compacted before its run starts; a step above it fails
   * with a clear error instead of an engine rejection.
   */
  contextLimitTokens: number;
  /** How long a fence-lost retry waits for the engine to become healthy before trying anyway. */
  engineWaitMs: number;
};

/** Tokens kept free in a slot for the answer (and the estimate's error) above the prompt. */
export const ANSWER_RESERVE_TOKENS = 8192;
/** Default request limit: one core slot's context (§2.4) minus the answer reserve. */
export const DEFAULT_CONTEXT_LIMIT_TOKENS = CORE_ENGINE_DEFAULTS.ctxPerSlot - ANSWER_RESERVE_TOKENS;
/** How long a private chat stays after its last message. */
export const PRIVATE_IDLE_MS = 60 * 60_000;
/** Job priority of `agent.compact`. */
export const COMPACTION_JOB_PRIORITY = 40;
/** `runs.error` of a run cut off by a clean shutdown (it is fence-lost and retried at the next start). */
const SHUTDOWN_ERROR = 'the assistant shut down during the run';

export interface RunManagerDeps {
  db: SqlDb;
  bus: EventBus;
  jobs: JobQueue;
  clock: Clock;
  log: Logger;
  settings: SettingsRepo;
  chat: ChatEngine;
  runtime: AgentRuntime;
  nodes: NodeStore;
  threads: ThreadStore;
  runs: RunStore;
  approvals: ApprovalStore;
  assembler: ContextAssembler;
  registry: Registry;
  dynamic: DynamicTools;
  gate: AgentGate;
  slots: SlotManager;
  compactor: Compactor;
  memory?: MemoryApi;
  retriever?: Retriever;
  notifier?: Notifier;
  dream?: () => Pick<DreamApi, 'status' | 'wake' | 'noteActivity'>;
  /** Link previews for stored messages (C6, C14). */
  unfurler?: LinkUnfurler;
  /** Pending sign-in/setup prompts requested by tool results (C5). */
  userActions?: UserActions;
  newId: () => string;
  limits?: Partial<RunLimits>;
  /** How often a run waiting for Dream checks whether training finished. */
  dreamPollMs?: number;
  /**
   * Set while core is down for a planned restart outside Dream (a long job switching core to its
   * 1M context and back, §1.4 L4): new runs wait, polled like a Dream hold, instead of failing on a
   * stopped engine; a request the restart cuts off counts as fence-lost (retried once).
   */
  engineHold?: () => { label: string; since: number } | null;
}

type AbortReason = 'interrupt' | 'timeout' | 'preempt' | 'shutdown';

interface Exec {
  reportId?: string;
  runId: string;
  threadId: number;
  controller: AbortController;
  reason?: AbortReason;
  /** Parked, but every approval was decided before it parked: resume right after this execution. */
  resume?: boolean;
}

interface StepState {
  step: number;
  text?: number;
  thinking?: number;
  /** Streaming tool_call nodes by chunk index. */
  calls: Map<number, number>;
  ids: number[];
}

interface RunState {
  run: Run;
  thread: Thread;
  exec: Exec;
  prefix: Prefix;
  slot: SlotId;
  reasoning?: ReasoningEffort;
  nextStep: number;
  cur?: StepState;
  resolved: Map<string, ResolvedToolCall>;
  /** Action node per tool call id. */
  actions: Map<string, number>;
  /** tool_call node per tool call id. */
  callNodes: Map<string, number>;
  progress: Map<string, string>;
  citations: Citation[];
  attachmentIds: string[];
  metrics: RunMetrics;
  contextNodeIds: number[];
  memoryIds: string[];
  adapterId: string | null;
  fenceLost: boolean;
  contextOverflow: boolean;
  /** Heuristic estimate of the current step's prompt, used to calibrate against engine usage. */
  lastStepEstimatedTokens?: number;
  /** Engine-reported prompt + completion tokens of the most recent step. */
  lastStepActualTokens?: number;
  /** Multiplicative safety factor learned when engine prompt_tokens exceeds our estimate. */
  tokenScale: number;
  segmentStart: number;
  tools: ToolSpec[];
  inlinedTools: string[];
  /** Server-captured initiating user message and sender provenance for this run. */
  trustedRequest?: TrustedRequest;
}

interface PendingCall {
  ctx: Omit<ToolCtx, 'signal' | 'progress'>;
  createdAt: number;
}

const MAX_PENDING_CALLS = 512;
const PENDING_CALL_TTL_MS = 24 * 60 * 60 * 1000;

interface Presence {
  thread_id?: number;
  foreground: boolean;
  at: number;
}

const INTERACTIVE_TRIGGERS: readonly RunTrigger[] = ['user', 'api', 'card'];

/** Human label of a tool call's action chip. */
export function actionLabel(name: string, args: unknown): string {
  if (
    name === 'app_call' &&
    args &&
    typeof args === 'object' &&
    typeof (args as { tool?: unknown }).tool === 'string'
  ) {
    return String((args as { tool: string }).tool);
  }
  return name;
}

const describeArgs = (args: unknown): string => truncate(JSON.stringify(args ?? {}), 400, '…');

/**
 * `promise`, or a rejection as soon as `signal` aborts. Interrupt, the wall clock and preemption
 * only abort the signal; a tool that ignores it (a stuck MCP call, I/O without a signal) must not
 * keep the run, its slot lease and the thread busy forever. The tool may keep running in the
 * background; its late result is dropped.
 */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  const reason = () => {
    const r: unknown = signal.reason;
    return new Error(`Tool aborted: ${r instanceof Error ? r.message : String(r ?? 'aborted')}`);
  };
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(reason());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(reason());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

/** A recalled item's source, kept on the recall context node (`data.sources`). */
export interface RecallSource {
  owner_type: string;
  owner_id: string;
  text: string;
  citation: Citation;
}

const STOP = new Set(
  'the and for are but not you your with that this have from they will would there their what when where which who about into than then them were been being also just over only some such very more most other does did'.split(
    ' ',
  ),
);
const contentWords = (s: string): Set<string> => new Set(words(s).filter((w) => w.length > 3 && !STOP.has(w)));

/**
 * The recalled sources an answer actually used (§4.4 item 8 → C6 citations): those it cites by
 * anchor (`[m:<id>]`, `[n:<id>]`, …), else those whose distinctive words it
 * repeats (at least 3 of them and 40% of the source's, or every word of a short source).
 */
export function usedRecallCitations(sources: readonly RecallSource[], answer: string): Citation[] {
  if (sources.length === 0 || !answer.trim()) return [];
  const cited = sources.filter((s) => {
    const id = s.owner_id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`\\[[a-z_]{1,16}:${id}\\]`, 'i').test(answer);
  });
  if (cited.length > 0) return cited.map((s) => s.citation);
  const said = contentWords(answer);
  return sources
    .filter((s) => {
      const w = contentWords(s.text);
      if (w.size === 0) return false;
      let hit = 0;
      for (const x of w) if (said.has(x)) hit++;
      return w.size <= 3 ? hit === w.size : hit >= 3 && hit / w.size >= 0.4;
    })
    .map((s) => s.citation);
}

/** Execute a tool: thrown errors and aborts become error results the model (or caller) sees. */
async function runTool(tool: Tool, args: unknown, ctx: ToolCtx): Promise<ToolResult> {
  try {
    return await untilAborted(
      Promise.resolve().then(() => tool.execute(args, ctx)),
      ctx.signal,
    );
  } catch (err) {
    const msg = errorMessage(err);
    return { content: msg.startsWith('Tool aborted') ? msg : `Tool failed: ${msg}`, isError: true };
  }
}

/**
 * Run lifecycle (§4.1): one active run per thread, slot leases, the tool loop behind
 * AgentRuntime, steering and queueing, approvals parking and resume, interrupt, the wall clock,
 * fence-lost retry and the after-run work (reflect, compaction, read markers, titles).
 *
 * Everything a run produces is a node; the loop's context is rebuilt from the store before every
 * step, so a parked or crashed run continues from the database alone.
 */
export class RunManager {
  private readonly executing = new Map<number, Exec>();
  private readonly resetting = new Set<number>();
  private readonly pendingCalls = new Map<string, PendingCall>();
  private readonly approvedCalls = new Map<AbortController, Promise<void>>();
  private readonly presence = new Map<string, Presence>();
  private readonly dreamNodes = new Map<string, number>();
  private readonly dreamTimers = new Map<number, () => void>();
  private readonly idle = new Set<() => void>();
  private readonly limits: RunLimits;
  private privateWipe?: () => void;
  private stopped = false;

  constructor(private readonly d: RunManagerDeps) {
    this.limits = {
      maxSteps: d.limits?.maxSteps ?? AGENT_LIMITS.maxSteps,
      wallClockMs: d.limits?.wallClockMs ?? AGENT_LIMITS.wallClockMs,
      reflectDebounceMs: d.limits?.reflectDebounceMs ?? AGENT_LIMITS.reflectDebounceMs,
      recallBudgetTokens: d.limits?.recallBudgetTokens ?? AGENT_LIMITS.recallBudgetTokens,
      bulletinDigestMax: d.limits?.bulletinDigestMax ?? AGENT_LIMITS.bulletinDigestMax,
      contextLimitTokens: d.limits?.contextLimitTokens ?? DEFAULT_CONTEXT_LIMIT_TOKENS,
      engineWaitMs: d.limits?.engineWaitMs ?? 5 * 60_000,
    };
  }

  // =====================================================================================
  // State queries
  // =====================================================================================

  /** A run is queued, executing or parked on this thread (Thread.running). */
  isRunning(threadId: number): boolean {
    return this.executing.has(threadId) || this.d.runs.byThread(threadId, ACTIVE_RUN_STATUSES).length > 0;
  }

  private parkedRun(threadId: number): Run | undefined {
    return this.d.runs.byThread(threadId, ['interaction_required'])[0];
  }

  /** New input is deferred (stored pending) while a run executes or is parked. */
  private isBusy(threadId: number): boolean {
    return this.executing.has(threadId) || this.parkedRun(threadId) !== undefined;
  }

  /** Resolves when no run is executing (tests, shutdown). */
  whenIdle(): Promise<void> {
    if (this.executing.size === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const check = () => {
        if (this.executing.size === 0) {
          this.idle.delete(check);
          resolve();
        }
      };
      this.idle.add(check);
    });
  }

  private viewing(threadId: number): boolean {
    const now = this.d.clock.now();
    for (const p of this.presence.values()) {
      if (p.foreground && p.thread_id === threadId && now - p.at < PRESENCE_TTL_MS) return true;
    }
    return false;
  }

  notePresence(p: PresencePing & { device_id: string; at?: number }): void {
    const at = p.at ?? this.d.clock.now();
    this.presence.set(p.device_id, {
      foreground: p.foreground,
      at,
      ...(p.thread_id !== undefined ? { thread_id: p.thread_id } : {}),
    });
    for (const [id, v] of this.presence) {
      if (at - v.at > PRESENCE_TTL_MS * 4) this.presence.delete(id);
    }
    if (p.foreground && p.thread_id !== undefined && this.d.threads.get(p.thread_id)) {
      this.d.threads.markRead(p.thread_id);
    }
  }

  // =====================================================================================
  // Input
  // =====================================================================================

  private checkAttachments(ids: readonly string[]): void {
    for (const id of ids) {
      const row = this.d.db.prepare('SELECT 1 FROM attachments WHERE id = ?').get(id);
      if (!row) throw new AgentError('invalid', `attachment ${id} not found; upload it with POST /attachments first`);
    }
  }

  private checkReplyTo(threadId: number, id: number | null | undefined): void {
    if (id === null || id === undefined) return;
    const node = this.d.nodes.get(id);
    if (!node) throw new AgentError('invalid', `reply_to node ${id} not found`);
    if (node.thread_id !== threadId) {
      throw new AgentError('invalid', `reply_to node ${id} does not belong to thread ${threadId}`);
    }
  }

  /** Reports have their own turn, even when a user message is waiting for an inference slot. */
  private reportFor(run: Run): string | undefined {
    if (run.trigger !== 'worker') return undefined;
    const id = this.d.runs.retryOf(run.id) ?? run.id;
    return this.d.db
      .prepare<{ run_id: string }>(
        "SELECT run_id FROM nodes WHERE run_id = ? AND json_extract(data, '$.purpose') = 'server_task_result' LIMIT 1",
      )
      .get(id)?.run_id;
  }

  /** The thread's queued (not yet started) run, created if needed. Later requests join it. */
  private queuedRun(threadId: number, trigger: RunTrigger): Run {
    const existing = this.d.runs.byThread(threadId, ['queued']).find((r) => !this.reportFor(r));
    if (existing) {
      if (TRIGGER_PRIORITY[trigger] > TRIGGER_PRIORITY[existing.trigger]) {
        return this.d.runs.update(existing.id, { trigger });
      }
      return existing;
    }
    return this.d.runs.create({ id: this.d.newId(), threadId, trigger });
  }

  async send(
    threadId: number,
    input: SendMessage,
    opts?: AgentSendOptions,
  ): Promise<{ nodeId: number; runId: string }> {
    const msg = SendMessage.parse(input);
    this.d.threads.require(threadId);
    if (this.resetting.has(threadId)) throw new AgentError('conflict', `thread ${threadId} is being reset`);
    this.checkAttachments(msg.attachment_ids);
    if (threadId === THREAD_IDS.private) {
      if (msg.attachment_ids.length) throw new AgentError('invalid', 'a private chat takes no attachments');
      this.armPrivateWipe();
    }
    this.checkReplyTo(threadId, msg.reply_to);
    this.noteUserActivity();
    const exec = this.executing.get(threadId);
    const parked = exec ? undefined : this.parkedRun(threadId);
    const busy = exec !== undefined || parked !== undefined;
    const origin = opts?.origin ?? { kind: 'internal' as const, actor_id: 'internal' };
    const base: NodeInsert = {
      role: 'user',
      kind: 'message',
      content: msg.text,
      data: {
        mode: msg.mode,
        sender_origin: origin,
        ...(msg.voice ? { voice: true } : {}),
        ...(msg.reasoning ? { reasoning: msg.reasoning } : {}),
      },
      ...(msg.reply_to !== undefined ? { reply_to: msg.reply_to } : {}),
      ...(msg.attachment_ids.length ? { attachment_ids: msg.attachment_ids } : {}),
    };
    if (busy) {
      const node = this.d.nodes.insert(threadId, { ...base, status: 'pending' });
      this.d.unfurler?.unfurl(node);
      if (msg.mode === 'steer' && !exec?.reportId) {
        return { nodeId: node.id, runId: exec?.runId ?? parked!.id };
      }
      const run = this.queuedRun(threadId, 'user');
      this.d.threads.emitUpdated(threadId);
      return { nodeId: node.id, runId: run.id };
    }
    const node = this.d.nodes.insert(threadId, base);
    this.index(node);
    this.d.unfurler?.unfurl(node);
    const run = this.queuedRun(threadId, 'user');
    this.d.threads.emitUpdated(threadId);
    this.kick(threadId);
    return { nodeId: node.id, runId: run.id };
  }

  /** A private chat left open is wiped an hour after its last message. */
  private armPrivateWipe(): void {
    this.privateWipe?.();
    this.privateWipe = this.d.clock.setTimeout(() => {
      this.reset(THREAD_IDS.private, true).catch((err: unknown) =>
        this.d.log.error('wiping the private chat failed', { err: errorMessage(err) }),
      );
    }, PRIVATE_IDLE_MS);
  }

  private toInsert(draft: NodeDraft): NodeInsert {
    const p = NodeDraft.parse(draft);
    const { attachment_ids, data, ...rest } = p;
    return {
      ...rest,
      data: (data ?? null) as JsonObject | null,
      ...(attachment_ids?.length ? { attachment_ids } : {}),
    };
  }

  appendNode(threadId: number, draft: NodeDraft): number {
    this.d.threads.require(threadId);
    const ins = this.toInsert(draft);
    if (ins.attachment_ids) this.checkAttachments(ins.attachment_ids);
    this.checkReplyTo(threadId, ins.reply_to);
    const deferred =
      ins.status === undefined && (ins.role === 'user' || ins.role === 'context') && this.isBusy(threadId);
    const node = this.d.nodes.insert(threadId, deferred ? { ...ins, status: 'pending' } : ins);
    if (!deferred && ((node.role === 'user' && node.kind === 'message') || node.kind === 'tool_result')) {
      this.index(node);
    }
    this.d.unfurler?.unfurl(node);
    return node.id;
  }

  async startRun(threadId: number, trigger: RunTrigger, seed: NodeDraft[] = []): Promise<string> {
    this.d.threads.require(threadId);
    if (this.resetting.has(threadId)) throw new AgentError('conflict', `thread ${threadId} is being reset`);
    const parsed = seed.map((s) => this.toInsert(s));
    for (const ins of parsed) {
      if (ins.attachment_ids) this.checkAttachments(ins.attachment_ids);
      this.checkReplyTo(threadId, ins.reply_to);
    }
    const busy = this.isBusy(threadId);
    for (const ins of parsed) {
      const defer = busy && ins.status === undefined && (ins.role === 'user' || ins.role === 'context');
      const node = this.d.nodes.insert(threadId, defer ? { ...ins, status: 'pending' } : ins);
      if (!defer && ((node.role === 'user' && node.kind === 'message') || node.kind === 'tool_result')) {
        this.index(node);
      }
    }
    if (trigger === 'user') this.noteUserActivity();
    const run = this.queuedRun(threadId, trigger);
    this.d.threads.emitUpdated(threadId);
    if (!busy) this.kick(threadId);
    return run.id;
  }

  /** Synchronous so the worker can persist its result and the queued reply in one transaction. */
  queueWorkerReport(threadId: number, draft: NodeDraft): void {
    if (this.resetting.has(threadId)) return;
    const run = this.d.runs.create({ id: this.d.newId(), threadId, trigger: 'worker' });
    this.appendNode(threadId, { ...draft, run_id: run.id, status: 'pending' });
    this.d.threads.emitUpdated(threadId);
    // Let the transaction commit first. A busy thread delivers pending context on its next run.
    queueMicrotask(() => this.kick(threadId));
  }

  /** Mark pending nodes delivered: ordered right after the newest delivered node. */
  private deliverPending(threadId: number, which: 'steer' | 'all' | { reportId: string }): number {
    const pend = this.d.nodes.pending(threadId).filter((n) => {
      if (typeof which === 'object') return n.run_id === which.reportId;
      if (n.data?.purpose === 'server_task_result') return false;
      return which === 'all' || (n.role === 'user' && n.data?.mode === 'steer');
    });
    if (pend.length === 0) return 0;
    const after = this.d.nodes.maxId(threadId, { excludePending: true });
    for (const n of pend) {
      const node = this.d.nodes.update(n.id, { status: 'ok', data: { ...(n.data ?? {}), injected_after: after } });
      if (node.role === 'user' && node.kind === 'message') this.index(node);
    }
    return pend.length;
  }

  // =====================================================================================
  // Dream
  // =====================================================================================

  private noteUserActivity(): void {
    try {
      this.d.dream?.().noteActivity('user_message', this.d.clock.now());
    } catch (err) {
      this.d.log.warn('dream noteActivity failed', { err: errorMessage(err) });
    }
  }

  private dreamTraining(): { backBy: number | null } | null {
    if (!this.d.dream) return null;
    try {
      const s = this.d.dream().status();
      return s.current?.status === 'training' ? { backBy: s.back_by } : null;
    } catch (err) {
      this.d.log.warn('dream status failed', { err: errorMessage(err) });
      return null;
    }
  }

  private activeAdapter(): string | null {
    if (!this.d.dream) return null;
    try {
      return this.d.dream().status().active_adapter_id;
    } catch {
      return null;
    }
  }

  private formatTime(ts: number): string {
    const tz = this.d.settings.get('timezone') || 'UTC';
    try {
      return new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(
        new Date(ts),
      );
    } catch {
      return new Date(ts).toISOString().slice(11, 16);
    }
  }

  private engineHeld(): { label: string; since: number } | null {
    try {
      return this.d.engineHold?.() ?? null;
    } catch (err) {
      this.d.log.warn('engine hold check failed', { err: errorMessage(err) });
      return null;
    }
  }

  /** Keep the run queued while Dream trains the core model: tell the user, wake Dream, poll. */
  private waitForDream(run: Run, backBy: number | null): void {
    const text = backBy ? `Dreaming — back by ${this.formatTime(backBy)}` : 'Dreaming — back soon';
    this.holdRun(run, text, true);
  }

  /** Keep the run queued while the engine is unavailable: an action chip with `text`, then poll. */
  private holdRun(run: Run, text: string, wakeDream: boolean): void {
    if (!this.dreamNodes.has(run.id) && INTERACTIVE_TRIGGERS.includes(run.trigger)) {
      const node = this.d.nodes.insert(run.thread_id, {
        role: NODE_ROLE_BY_KIND.action,
        kind: 'action',
        content: text,
        data: { label: text, status: 'running' },
        run_id: run.id,
      });
      this.dreamNodes.set(run.id, node.id);
      if (wakeDream) {
        this.d
          .dream?.()
          .wake()
          .catch((err: unknown) => this.d.log.warn('dream wake failed', { err: errorMessage(err) }));
      }
    }
    if (this.dreamTimers.has(run.thread_id)) return;
    const cancel = this.d.clock.setTimeout(() => {
      this.dreamTimers.delete(run.thread_id);
      this.kick(run.thread_id);
    }, this.d.dreamPollMs ?? 15_000);
    this.dreamTimers.set(run.thread_id, cancel);
  }

  // =====================================================================================
  // Scheduling
  // =====================================================================================

  private kick(threadId: number): void {
    if (this.stopped || this.resetting.has(threadId) || this.executing.has(threadId)) return;
    const parked = this.parkedRun(threadId);
    if (parked) {
      if (this.d.approvals.forRun(parked.id, 'pending').length === 0) void this.execute(parked.id, true);
      return;
    }
    const next = this.d.runs.byThread(threadId, ['queued'])[0];
    if (!next) return;
    void this.execute(next.id, false);
  }

  private clearDreamForThread(threadId: number): void {
    const cancel = this.dreamTimers.get(threadId);
    if (cancel) {
      cancel();
      this.dreamTimers.delete(threadId);
    }
    for (const [runId] of [...this.dreamNodes]) {
      const r = this.d.runs.get(runId);
      if (!r || r.thread_id === threadId) this.dreamNodes.delete(runId);
    }
  }

  private clearPendingCallsForThread(threadId: number): void {
    for (const [id, p] of [...this.pendingCalls]) {
      if (p.ctx.threadId === threadId) this.pendingCalls.delete(id);
    }
  }

  private evictPendingCalls(): void {
    const cutoff = this.d.clock.now() - PENDING_CALL_TTL_MS;
    for (const [id, p] of [...this.pendingCalls]) {
      if (p.createdAt < cutoff) {
        this.pendingCalls.delete(id);
        continue;
      }
      const a = this.d.approvals.get(id);
      if (a?.state !== 'pending') this.pendingCalls.delete(id);
    }
    while (this.pendingCalls.size >= MAX_PENDING_CALLS) {
      const oldest = this.pendingCalls.keys().next().value as string | undefined;
      if (!oldest) break;
      this.pendingCalls.delete(oldest);
    }
  }

  private abortExec(exec: Exec, reason: AbortReason): void {
    exec.reason ??= reason;
    if (!exec.controller.signal.aborted) exec.controller.abort(new Error(`run ${reason}`));
  }

  interrupt(threadId: number): void {
    const exec = this.executing.get(threadId);
    if (exec) {
      this.abortExec(exec, 'interrupt');
      return;
    }
    const parked = this.parkedRun(threadId);
    if (!parked) return;
    this.clearDreamForThread(threadId);
    this.expireApprovals(parked.id);
    this.closeOpenCalls(parked.id, 'the user interrupted the run before approving it');
    this.d.runs.update(parked.id, { status: 'interrupted', ended_at: this.d.clock.now() });
    this.afterTerminal(parked.thread_id);
    this.kick(threadId);
  }

  private expireApprovals(runId: string): void {
    for (const a of this.d.approvals.expireForRun(runId)) this.syncApprovalNode(this.d.approvals.get(a.id)!);
  }

  private syncApprovalNode(a: Approval): void {
    if (a.node_id === null) return;
    const n = this.d.nodes.get(a.node_id);
    if (!n) return;
    this.d.nodes.update(n.id, {
      pending_user_response: a.state === 'pending',
      data: { ...(n.data ?? {}), state: a.state, ...(a.note ? { note: a.note } : {}) },
    });
  }

  /** Boot: runs that were executing when the process died are fence-lost (and retried once). */
  recover(): void {
    const now = this.d.clock.now();
    this.d.threads.purge(THREAD_IDS.private);
    this.d.db.prepare("UPDATE nodes SET status = 'fence_lost' WHERE status = 'streaming'").run();
    for (const run of this.d.runs.byStatus(['running'])) {
      this.closeOpenCalls(run.id, 'the assistant restarted');
      this.expireApprovals(run.id);
      const retry = this.retryFor(run);
      this.d.runs.update(run.id, {
        status: 'fence_lost',
        ended_at: now,
        error: 'the process restarted during the run',
      });
      if (retry) this.d.log.info('retrying fence-lost run', { run: run.id, retry: retry.id });
      this.afterTerminal(run.thread_id);
    }
    // Parked runs whose approvals were all decided (the decision raced the park, or the process
    // stopped before resuming): resume them, or they would wait forever.
    for (const run of this.d.runs.byStatus(['interaction_required'])) {
      if (this.d.approvals.forRun(run.id, 'pending').length === 0) void this.execute(run.id, true);
    }
    const threads = new Set(this.d.runs.byStatus(['queued']).map((r) => r.thread_id));
    for (const t of threads) this.kick(t);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const cancel of this.dreamTimers.values()) cancel();
    this.dreamTimers.clear();
    for (const exec of this.executing.values()) this.abortExec(exec, 'shutdown');
    for (const ac of [...this.approvedCalls.keys()]) {
      if (!ac.signal.aborted) ac.abort(new Error('run shutdown'));
    }
    await this.whenIdle();
    while (this.approvedCalls.size > 0) {
      await Promise.allSettled([...this.approvedCalls.values()]);
    }
    this.pendingCalls.clear();
    this.privateWipe?.();
    this.d.threads.purge(THREAD_IDS.private);
  }

  // =====================================================================================
  // Execution
  // =====================================================================================

  private async execute(runId: string, resume: boolean): Promise<void> {
    const run0 = this.d.runs.get(runId);
    if (!run0) return;
    const threadId = run0.thread_id;
    if (this.stopped || this.resetting.has(threadId) || this.executing.has(threadId)) return;
    const reportId = this.reportFor(run0);
    const exec: Exec = { runId, threadId, controller: new AbortController(), ...(reportId ? { reportId } : {}) };
    this.executing.set(threadId, exec);
    let lease: SlotLease | undefined;
    let cancelTimer: (() => void) | undefined;
    let st: RunState | undefined;
    /** Held back by Dream training: the poll timer kicks the thread again. */
    let held = false;
    try {
      const thread = this.d.threads.require(threadId);
      const training = this.dreamTraining();
      if (training) {
        held = true;
        this.executing.delete(threadId);
        this.waitForDream(run0, training.backBy);
        return;
      }
      const restart = this.engineHeld();
      if (restart) {
        held = true;
        this.executing.delete(threadId);
        this.holdRun(run0, restart.label, false);
        return;
      }
      // Abort and wait for any background compaction on this thread before acquiring the slot
      // or reading thread state/window, so compaction never races a live run.
      this.d.compactor.abortThread(threadId);
      await untilAborted(this.d.compactor.waitForThread(threadId), exec.controller.signal);
      // A model reload can outlast the client's retries. Wait for the engine on a
      // fence-lost retry or when reporting work interrupted by the same outage.
      if (!resume && (reportId || this.d.runs.retryOf(runId))) await this.waitForEngine(exec.controller.signal);
      if (!resume) await this.compactBeforeRun(thread, run0.trigger, exec.controller.signal);
      const slot = slotForThread(thread);
      lease = await this.d.slots.acquire(slot, {
        priority: TRIGGER_PRIORITY[run0.trigger],
        preemptible: PREEMPTIBLE_TRIGGERS.includes(run0.trigger),
        signal: exec.controller.signal,
        preempt: () => this.abortExec(exec, 'preempt'),
        owner: runId,
      });
      await this.d.slots.prepareShared(slot, threadId);
      await this.restoreAfterCompaction(thread, slot);
      const dreamNode = this.dreamNodes.get(runId);
      if (dreamNode !== undefined) {
        this.dreamNodes.delete(runId);
        this.d.nodes.patchData(dreamNode, { status: 'ok' });
      }
      const now = this.d.clock.now();
      const adapterId = run0.adapter_id ?? this.activeAdapter();
      const run = this.d.runs.update(runId, {
        status: 'running',
        slot,
        started_at: run0.started_at ?? now,
        adapter_id: adapterId,
        error: null,
      });
      this.d.threads.emitUpdated(threadId);

      let contextNodeIds: number[] = [];
      let memoryIds: string[] = [];
      if (resume) {
        const first = this.d.runs.step(runId, 0)?.manifest;
        contextNodeIds = first?.context_node_ids ?? [];
        memoryIds = first?.memory_ids ?? [];
      } else if (reportId) {
        this.deliverPending(threadId, { reportId });
      } else {
        this.deliverPending(threadId, 'all');
        ({ contextNodeIds, memoryIds } = await this.attachContext(thread, run));
      }
      const fresh = this.d.threads.require(threadId);
      const asked = this.unansweredUser(threadId)?.data?.reasoning as ReasoningEffort | undefined;
      const inlinedTools = [...this.d.threads.state(fresh.id).inlined_tools];
      // A completion report is a reply, not another grant of the owner's tools.
      const tools = reportId ? [] : this.d.assembler.tools(fresh);
      const trustedRequest = run.trigger === 'user' ? this.resolveTrustedRequest(threadId) : undefined;
      st = {
        run,
        thread: fresh,
        exec,
        prefix: this.d.assembler.runPrefix(fresh),
        slot,
        reasoning: reportId ? 'low' : this.d.assembler.effort(fresh, asked),
        nextStep: this.d.runs.stepCount(runId),
        resolved: new Map(),
        actions: new Map(),
        callNodes: new Map(),
        progress: new Map(),
        citations: [],
        attachmentIds: [],
        metrics: { ...(run.metrics ?? {}) },
        contextNodeIds,
        memoryIds,
        adapterId,
        fenceLost: false,
        contextOverflow: false,
        tokenScale: 1,
        segmentStart: now,
        tools,
        inlinedTools,
        ...(trustedRequest ? { trustedRequest } : {}),
      };
      const used = run.metrics?.wall_ms ?? 0;
      const state = st;
      cancelTimer = this.d.clock.setTimeout(
        () => this.abortExec(exec, 'timeout'),
        Math.max(0, this.limits.wallClockMs - used),
      );
      const reparked = resume ? (await this.resolveParked(state)) === 'parked' : false;
      const remaining = this.limits.maxSteps - state.nextStep;
      // An aborted run takes no more input. Any pending steer gets a new run instead.
      const pollSteering = async () => {
        if (reportId || exec.controller.signal.aborted || this.deliverPending(threadId, 'steer') === 0) return false;
        const request = run.trigger === 'user' ? this.resolveTrustedRequest(threadId, state.trustedRequest) : undefined;
        if (request) state.trustedRequest = request;
        return true;
      };
      const runLoop = (maxSteps: number) =>
        this.d.runtime.run({
          runId: state.run.id,
          chat: this.d.chat,
          signal: exec.controller.signal,
          maxSteps,
          tools: this.runtimeTools(state),
          prepareStep: async () => this.prepareStep(state),
          onChunk: (step, chunk) => this.onChunk(state, step, chunk),
          onStepEnd: (end) => this.onStepEnd(state, end),
          beforeToolCall: (call) => this.beforeToolCall(state, call),
          onToolStart: (call) => this.onToolStart(state, call),
          onToolProgress: (call, msg) => this.onToolProgress(state, call, msg),
          onToolDeferred: (call) => this.onToolDeferred(state, call),
          onToolEnd: (call, result, o) => this.onToolEnd(state, call, result, o),
          pollSteering,
          pollFollowUp: pollSteering,
        });
      let outcome: RuntimeOutcome;
      if (exec.controller.signal.aborted) {
        outcome = { kind: 'aborted', steps: 0 };
      } else if (reparked) {
        outcome = { kind: 'parked', steps: 0 };
      } else if (remaining <= 0) {
        outcome = { kind: 'max_steps', steps: 0 };
      } else {
        outcome = await runLoop(remaining);
        // Step 0 overflowed the engine's context (e.g. token heuristic undercounted code/JSON or
        // recall/digest pushed it over): compact at least one chunk inline and retry once.
        if (
          !resume &&
          outcome.kind === 'error' &&
          isContextOverflowError(outcome.error) &&
          state.nextStep <= 1 &&
          (state.cur?.ids.length ?? 0) === 0 &&
          !exec.controller.signal.aborted
        ) {
          this.d.log.info('step 0 exceeded context limit; compacting inline and retrying', {
            run: runId,
            thread: threadId,
            err: errorMessage(outcome.error),
          });
          lease.release();
          lease = undefined;
          let progressed = false;
          try {
            const rounds = await this.d.compactor.compactWhileNeeded(threadId, exec.controller.signal, {
              priority: TRIGGER_PRIORITY[run0.trigger],
              minRounds: 1,
            });
            progressed = rounds.some((r) => r.summaryId !== null || r.recompactedId !== null);
          } catch (err) {
            if (exec.controller.signal.aborted) throw err;
            this.d.log.warn('inline overflow compaction failed', { thread: threadId, err: errorMessage(err) });
          }
          if (progressed && !exec.controller.signal.aborted) {
            lease = await this.d.slots.acquire(slot, {
              priority: TRIGGER_PRIORITY[run0.trigger],
              preemptible: PREEMPTIBLE_TRIGGERS.includes(run0.trigger),
              signal: exec.controller.signal,
              preempt: () => this.abortExec(exec, 'preempt'),
              owner: runId,
            });
            await this.d.slots.prepareShared(slot, threadId);
            const compactedThread = this.d.threads.require(threadId);
            await this.restoreAfterCompaction(compactedThread, slot);
            state.thread = compactedThread;
            state.prefix = this.d.assembler.runPrefix(compactedThread);
            state.inlinedTools = [...this.d.threads.state(compactedThread.id).inlined_tools];
            state.tools = this.d.assembler.tools(compactedThread);
            state.nextStep = 0;
            state.cur = undefined;
            state.contextOverflow = false;
            state.tokenScale = 1;
            state.metrics.steps = 0;
            outcome = await runLoop(this.limits.maxSteps);
          }
        }
      }
      this.finish(state, outcome);
    } catch (err) {
      this.failExecution(exec, st, err);
    } finally {
      cancelTimer?.();
      lease?.release();
      if (this.executing.get(threadId) === exec) this.executing.delete(threadId);
      for (const fn of [...this.idle]) fn();
      if (exec.resume && !this.stopped && !this.resetting.has(threadId)) void this.execute(runId, true);
      else if (!held) this.kick(threadId);
    }
  }

  /**
   * Wait (bounded) until the engine reports healthy. Returns at once when it already is; gives
   * up after `engineWaitMs` and lets the request fail normally. Aborts with the run.
   */
  private async waitForEngine(signal: AbortSignal): Promise<void> {
    const deadline = this.d.clock.now() + this.limits.engineWaitMs;
    let delay = 1000;
    for (;;) {
      let status: string;
      try {
        status = (await this.d.chat.health()).status;
      } catch (err) {
        status = `unreachable (${errorMessage(err)})`;
      }
      if (status === 'ok') return;
      if (signal.aborted) throw signal.reason ?? new Error('the run was aborted');
      if (this.d.clock.now() >= deadline) {
        this.d.log.warn('engine still not healthy; retrying the run anyway', { status });
        return;
      }
      this.d.log.info('waiting for the engine before retrying a fence-lost run', { status });
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          cancel();
          reject(signal.reason ?? new Error('the run was aborted'));
        };
        const cancel = this.d.clock.setTimeout(() => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        }, delay);
        signal.addEventListener('abort', onAbort, { once: true });
      });
      delay = Math.min(delay * 2, 10_000);
    }
  }

  /**
   * §4.5 before a run: a thread above the request limit (tool results added between runs,
   * Bulletin ingest, a long previous run) is compacted now, at this run's priority, or every
   * request would be rejected; a thread only above the trigger gets the background job.
   */
  private async compactBeforeRun(thread: Thread, trigger: RunTrigger, signal: AbortSignal): Promise<void> {
    let tokens: number;
    try {
      tokens = this.d.assembler.activeTokens(thread);
    } catch (err) {
      this.d.log.warn('context size check failed', { thread: thread.id, err: errorMessage(err) });
      return;
    }
    if (tokens <= this.d.compactor.triggerTokens) return;
    if (tokens <= this.limits.contextLimitTokens) {
      this.enqueueCompaction(thread.id);
      return;
    }
    this.d.log.info('context over the request limit; compacting before the run', {
      thread: thread.id,
      tokens,
      limit: this.limits.contextLimitTokens,
    });
    try {
      await this.d.compactor.compactWhileNeeded(thread.id, signal, { priority: TRIGGER_PRIORITY[trigger] });
    } catch (err) {
      if (signal.aborted) throw err;
      this.d.log.warn('compaction before the run failed', { thread: thread.id, err: errorMessage(err) });
    }
  }

  private enqueueCompaction(threadId: number, force = false): void {
    this.d.jobs.enqueue(
      JOB_TYPES.compaction,
      { thread_id: threadId, ...(force ? { force: true } : {}) },
      {
        dedupeKey: `${JOB_TYPES.compaction}:${threadId}${force ? ':force' : ''}`,
        priority: force ? COMPACTION_JOB_PRIORITY + 1 : COMPACTION_JOB_PRIORITY,
      },
    );
  }

  /** An exception outside the runtime (slot wait aborted, store failure). */
  private failExecution(exec: Exec, st: RunState | undefined, err: unknown): void {
    const run = this.d.runs.get(exec.runId);
    if (!run || !ACTIVE_RUN_STATUSES.includes(run.status)) return;
    const aborted = exec.controller.signal.aborted;
    if (aborted && exec.reason === 'preempt') {
      this.closeOpenCalls(run.id, 'the run was paused for more urgent work');
      this.expireApprovals(run.id);
      this.d.runs.update(run.id, { status: 'queued' });
      return;
    }
    const shutdown = aborted && exec.reason === 'shutdown';
    // Stopped while it still waited (for its slot, compaction or the engine): nothing ran, so it
    // keeps its status and the next start runs it (recover kicks queued runs and resumes parked ones).
    if (shutdown && run.status !== 'running') return;
    const status: RunStatus = shutdown
      ? 'fence_lost'
      : aborted
        ? exec.reason === 'timeout'
          ? 'timeout'
          : 'interrupted'
        : 'error';
    if (!aborted) this.d.log.error('run failed', { run: run.id, err: errorMessage(err) });
    this.closeOpenCalls(
      run.id,
      status === 'error' ? 'the run failed' : shutdown ? 'the assistant restarted' : 'the run was interrupted',
    );
    this.expireApprovals(run.id);
    if (shutdown) this.retryFor(run);
    this.d.runs.update(run.id, {
      status,
      ended_at: this.d.clock.now(),
      error: shutdown ? SHUTDOWN_ERROR : aborted ? (exec.reason ?? 'interrupted') : errorMessage(err),
      ...(st ? { metrics: this.metricsAtEnd(st) } : {}),
    });
    const forceCompact =
      Boolean(st?.contextOverflow) ||
      isContextOverflowError(err) ||
      (st?.lastStepActualTokens ?? 0) > this.d.compactor.triggerTokens;
    this.afterTerminal(run.thread_id, forceCompact);
  }

  private async restoreAfterCompaction(thread: Thread, slot: SlotId): Promise<void> {
    if (slot !== SLOTS.main) return;
    const name = this.d.threads.state(thread.id).slot_restore;
    if (!name) return;
    this.d.threads.setState(thread.id, { slot_restore: null });
    try {
      await this.d.chat.restoreSlot(slot, name);
    } catch (err) {
      this.d.log.warn('restoring Main slot after compaction failed', { err: errorMessage(err) });
    }
  }

  // --- context nodes (§4.4 items 7–8) -------------------------------------------------------

  /**
   * Resolve the server-captured initiating user request and provenance for this turn.
   * If any unanswered user message in the turn (including a mid-run steer) came from a non-owner
   * origin (MCP, Shortcuts, plain API key), the run's trustedRequest downgrades to that non-owner
   * origin so untrusted steering can never hijack an owner run to start or authorize server tasks.
   */
  private resolveTrustedRequest(threadId: number, prev?: TrustedRequest): TrustedRequest | undefined {
    const lastAssistant =
      this.d.db
        .prepare<{ id: number }>(
          "SELECT id FROM nodes WHERE thread_id = ? AND role = 'assistant' AND kind = 'message' AND status = 'ok' ORDER BY id DESC LIMIT 1",
        )
        .get(threadId)?.id ?? 0;
    const unanswered = this.d.nodes.query(
      `SELECT * FROM nodes WHERE thread_id = ? AND role = 'user' AND kind = 'message' AND status <> 'pending'
         AND COALESCE(json_extract(data, '$.injected_after') + 0.5, id) > ?
       ORDER BY COALESCE(json_extract(data, '$.injected_after') + 0.5, id) ASC, id ASC`,
      threadId,
      lastAssistant,
    );
    if (unanswered.length === 0) return prev;
    if (prev && !isOwnerOrigin(prev.origin)) return prev;
    let latest: TrustedRequest | undefined;
    for (const u of unanswered) {
      const parsed = SenderOrigin.safeParse(u.data?.sender_origin);
      const origin = parsed.success ? parsed.data : ({ kind: 'internal', actor_id: 'internal' } as const);
      const req: TrustedRequest = { nodeId: u.id, text: u.content, origin };
      if (!isOwnerOrigin(origin)) return req;
      latest = req;
    }
    return latest;
  }

  /** The newest delivered user message that has no assistant answer after it. */
  private unansweredUser(threadId: number): Node | undefined {
    const u = this.d.nodes.query(
      `SELECT * FROM nodes WHERE thread_id = ? AND role = 'user' AND kind = 'message' AND status <> 'pending'
       ORDER BY COALESCE(json_extract(data, '$.injected_after') + 0.5, id) DESC, id DESC LIMIT 1`,
      threadId,
    )[0];
    if (!u) return undefined;
    const key = typeof u.data?.injected_after === 'number' ? u.data.injected_after + 0.5 : u.id;
    const answered = this.d.db
      .prepare(
        "SELECT 1 FROM nodes WHERE thread_id = ? AND role = 'assistant' AND kind = 'message' AND status = 'ok' AND id > ? LIMIT 1",
      )
      .get(threadId, key);
    return answered ? undefined : u;
  }

  private async attachContext(thread: Thread, run: Run): Promise<{ contextNodeIds: number[]; memoryIds: string[] }> {
    const u = this.unansweredUser(thread.id);
    if (!u) return { contextNodeIds: [], memoryIds: [] };
    const existing = this.d.nodes.query(
      `SELECT * FROM nodes WHERE thread_id = ? AND role = 'context' AND reply_to = ?
         AND json_extract(data, '$.purpose') IN ('bulletin_digest', 'recall', 'prompt_update') ORDER BY id`,
      thread.id,
      u.id,
    );
    if (existing.length > 0) {
      return {
        contextNodeIds: existing.map((n) => n.id),
        memoryIds: existing.flatMap((n) => (Array.isArray(n.data?.memory_ids) ? (n.data.memory_ids as string[]) : [])),
      };
    }
    const ids: number[] = [];
    let memoryIds: string[] = [];
    const changes = this.d.assembler.promptChanges(thread);
    if (changes) {
      ids.push(
        this.d.nodes.insert(thread.id, {
          role: 'context',
          kind: 'context_item',
          content: changes,
          data: { purpose: 'prompt_update' },
          reply_to: u.id,
          run_id: run.id,
        }).id,
      );
    }
    // Every context hears what the others did since its last turn (§4.4 item 7, L2): Main, side,
    // card, meeting, automation and Bulletin threads alike. System threads run fixed-format
    // maintenance tasks whose output a digest would only pollute.
    if (thread.kind !== 'system') {
      const digest = this.digest(thread.id);
      if (digest) {
        ids.push(
          this.d.nodes.insert(thread.id, {
            role: 'context',
            kind: 'context_item',
            content: digest,
            data: { purpose: 'bulletin_digest' },
            reply_to: u.id,
            run_id: run.id,
          }).id,
        );
      }
    }
    if (this.d.memory && u.content.trim()) {
      try {
        const pack = await this.d.memory.recallFor(thread.id, u.content, this.limits.recallBudgetTokens);
        if (pack.text.trim()) {
          memoryIds = pack.memory_ids;
          // Sources of the recalled items, for the answer's citations (C6 "Sources" chip).
          const sources = [...pack.memories, ...pack.history].map((it) => ({
            owner_type: it.owner.type,
            owner_id: it.owner.id,
            text: truncate(it.text.replace(/\s+/g, ' ').trim(), 400, '…'),
            citation: it.citation,
          }));
          ids.push(
            this.d.nodes.insert(thread.id, {
              role: 'context',
              kind: 'context_item',
              content: pack.text,
              data: {
                purpose: 'recall',
                memory_ids: pack.memory_ids,
                ...(sources.length ? { sources: sources as unknown as JsonObject[] } : {}),
              },
              reply_to: u.id,
              run_id: run.id,
              tokens: pack.tokens,
            }).id,
          );
        }
      } catch (err) {
        this.d.log.warn('recall failed; continuing without it', { thread: thread.id, err: errorMessage(err) });
      }
    }
    return { contextNodeIds: ids, memoryIds };
  }

  private maxEventSeq(): number {
    return this.d.db.prepare<{ m: number | null }>('SELECT MAX(seq) AS m FROM events').get()?.m ?? 0;
  }

  /** "Since your last turn: …" — up to N events from other contexts (§4.4 item 7). */
  digest(threadId: number): string | null {
    const st = this.d.threads.state(threadId);
    const max = this.maxEventSeq();
    if (st.digest_seq === null) {
      this.d.threads.setState(threadId, { digest_seq: max });
      return null;
    }
    if (max <= st.digest_seq) return null;
    const titles = new Map<number, string>();
    const title = (id: number) => {
      if (!titles.has(id)) {
        const t = this.d.threads.get(id);
        titles.set(id, t ? (t.title ?? `${t.kind} thread ${t.id}`) : `thread ${id}`);
      }
      return titles.get(id)!;
    };
    const kindOf = (id: number) => this.d.threads.get(id)?.kind;
    const lines: string[] = [];
    let dropped = 0;
    let cursor = st.digest_seq;
    for (let batches = 0; cursor < max && batches < 20; batches++) {
      const batch = this.d.bus.replay(cursor) as BusEvent[];
      if (batch.length === 0) break;
      for (const e of batch) {
        const line = this.digestLine(e, threadId, title, kindOf);
        if (line) {
          lines.push(line);
          if (lines.length > this.limits.bulletinDigestMax) {
            lines.shift();
            dropped++;
          }
        }
      }
      const lastSeq = batch.at(-1)!.seq;
      if (lastSeq <= cursor) break;
      cursor = lastSeq;
    }
    this.d.threads.setState(threadId, { digest_seq: max });
    if (lines.length === 0) return null;
    return `Since your last turn:\n${lines.map((l) => `- ${l}`).join('\n')}${dropped > 0 ? `\n- (${dropped} earlier events not shown)` : ''}`;
  }

  private digestLine(
    e: BusEvent,
    self: number,
    title: (id: number) => string,
    kindOf: (id: number) => string | undefined,
  ): string | null {
    const at = this.formatTime(e.ts);
    switch (e.type) {
      case 'run.status': {
        const p = e.payload;
        if (p.thread_id === self || !TERMINAL_RUN_STATUSES.includes(p.status)) return null;
        if (kindOf(p.thread_id) === 'system') return null;
        if (p.status === 'ok') return `${at} finished work in ${title(p.thread_id)} (${p.trigger})`;
        return `${at} a run in ${title(p.thread_id)} ended: ${p.status}`;
      }
      case 'node.created': {
        const n = e.payload.node;
        if (n.thread_id === self) return null;
        if (n.thread_id === THREAD_IDS.bulletin && n.role === 'context') {
          return `${at} received${n.source_app ? ` from ${n.source_app}` : ''}: ${truncate(n.content.replace(/\s+/g, ' '), 140, '…')}`;
        }
        return null;
      }
      case 'card.upserted': {
        const card = e.payload.card;
        // A card thread does not need to hear about its own card.
        if (card.thread_id !== null && card.thread_id === self) return null;
        return `${at} Home card: ${card.title}`;
      }
      case 'approval.created': {
        const a = e.payload.approval;
        if (a.thread_id === self) return null;
        return `${at} waiting for approval: ${a.tool}`;
      }
      case 'schedule.fired':
        return `${at} schedule "${e.payload.name}" ran (${e.payload.status})`;
      case 'notification':
        return `${at} notified the user: ${e.payload.title}`;
      default:
        return null;
    }
  }

  // --- steps --------------------------------------------------------------------------------

  private runtimeTools(st: RunState): RuntimeTool[] {
    return st.tools.map((spec) => {
      const name = spec.function.name;
      let sequential = true;
      if (
        !(ALWAYS_APPROVE_TOOLS as readonly string[]).includes(name) &&
        name !== 'app_call' &&
        name !== 'ask_frontier'
      ) {
        try {
          const resolved = this.d.dynamic.resolve('probe', name, {}, st.inlinedTools);
          sequential = isWriteCall(resolved) || resolved.annotations?.readOnlyHint !== true;
        } catch {
          sequential = true;
        }
      }
      return {
        name,
        description: spec.function.description,
        parameters: spec.function.parameters,
        sequential,
        execute: (callId, _args, signal, progress) => this.executeCall(st, callId, signal, progress),
      };
    });
  }

  private prepareStep(st: RunState): { step: number; request: ChatRequest; slot: SlotId } {
    // Aborted between steps (interrupt during a tool): do not record a step that never runs.
    if (st.exec.controller.signal.aborted) throw new Error('the run was aborted');
    const step = st.nextStep++;
    const plan = this.d.assembler.build({
      thread: st.thread,
      prefix: st.prefix,
      runId: st.run.id,
      step,
      slot: st.slot,
      tools: st.tools,
      contextNodeIds: st.contextNodeIds,
      memoryIds: st.memoryIds,
      adapterId: st.adapterId,
      ...(st.reasoning ? { reasoning: st.reasoning } : {}),
    });
    const effectiveTokens = Math.ceil(plan.tokens * st.tokenScale);
    if (effectiveTokens > this.limits.contextLimitTokens) {
      // The engine would reject it; fail with a clear message instead. The terminal-status hook
      // queues compaction, and the next run compacts before it starts.
      st.nextStep--;
      st.contextOverflow = true;
      throw new AgentError(
        'invalid',
        `the conversation is too long for the model (about ${effectiveTokens} tokens, limit ${this.limits.contextLimitTokens}); it is being compacted, send the message again in a moment`,
      );
    }
    st.lastStepEstimatedTokens = plan.tokens;
    this.d.runs.insertStep(st.run.id, step, plan.manifest);
    st.cur = { step, calls: new Map(), ids: [] };
    return { step, request: plan.request, slot: st.slot };
  }

  private streamingNode(st: RunState, kind: 'message' | 'thinking'): number {
    const node = this.d.nodes.insert(st.thread.id, {
      role: 'assistant',
      kind,
      content: '',
      data: { step: st.cur!.step },
      run_id: st.run.id,
      status: 'streaming',
    });
    st.cur!.ids.push(node.id);
    return node.id;
  }

  private onChunk(st: RunState, _step: number, chunk: ChatChunk): void {
    const cur = st.cur!;
    const emit = (nodeId: number, channel: 'text' | 'thinking' | 'tool_args', delta: string) =>
      this.d.bus.emit('node.delta', { node_id: nodeId, run_id: st.run.id, channel, delta });
    switch (chunk.type) {
      case 'thinking': {
        cur.thinking ??= this.streamingNode(st, 'thinking');
        this.d.nodes.appendLive(cur.thinking, chunk.delta);
        emit(cur.thinking, 'thinking', chunk.delta);
        break;
      }
      case 'text': {
        cur.text ??= this.streamingNode(st, 'message');
        this.d.nodes.appendLive(cur.text, chunk.delta);
        emit(cur.text, 'text', chunk.delta);
        break;
      }
      case 'tool_call_delta': {
        let id = cur.calls.get(chunk.index);
        if (id === undefined) {
          id = this.d.nodes.insert(st.thread.id, {
            role: 'assistant',
            kind: 'tool_call',
            content: '',
            data: { tool_call_id: chunk.id ?? '', name: chunk.name ?? '', args: null, step: cur.step },
            run_id: st.run.id,
            status: 'streaming',
          }).id;
          cur.calls.set(chunk.index, id);
          cur.ids.push(id);
        }
        if (chunk.args_delta) {
          this.d.nodes.appendLive(id, chunk.args_delta);
          emit(id, 'tool_args', chunk.args_delta);
        }
        break;
      }
      case 'tool_call': {
        const c = chunk.call;
        let args: unknown = null;
        try {
          args = JSON.parse(c.function.arguments || '{}');
        } catch {
          args = null;
        }
        const data: JsonObject = {
          tool_call_id: c.id,
          name: c.function.name,
          args: args as JsonObject,
          step: cur.step,
        };
        const existing = cur.calls.get(chunk.index);
        let id: number;
        if (existing !== undefined) {
          id = this.d.nodes.update(
            existing,
            { content: c.function.arguments, status: 'ok', data },
            'node.completed',
          ).id;
        } else {
          id = this.d.nodes.insert(st.thread.id, {
            role: 'assistant',
            kind: 'tool_call',
            content: c.function.arguments,
            data,
            run_id: st.run.id,
          }).id;
          cur.ids.push(id);
        }
        cur.calls.set(chunk.index, id);
        st.callNodes.set(c.id, id);
        break;
      }
      case 'usage': {
        const m = st.metrics;
        m.prompt_tokens = (m.prompt_tokens ?? 0) + chunk.usage.prompt_tokens;
        m.completion_tokens = (m.completion_tokens ?? 0) + chunk.usage.completion_tokens;
        st.lastStepActualTokens = chunk.usage.prompt_tokens + chunk.usage.completion_tokens;
        if (st.lastStepEstimatedTokens && st.lastStepEstimatedTokens > 0 && chunk.usage.prompt_tokens > 0) {
          const ratio = chunk.usage.prompt_tokens / st.lastStepEstimatedTokens;
          if (ratio > st.tokenScale) st.tokenScale = Math.min(2.5, ratio);
        }
        if (chunk.usage.cached_tokens !== undefined)
          m.cached_tokens = (m.cached_tokens ?? 0) + chunk.usage.cached_tokens;
        if (chunk.usage.prefill_ms !== undefined) m.prefill_ms = (m.prefill_ms ?? 0) + chunk.usage.prefill_ms;
        if (chunk.usage.decode_ms !== undefined) m.decode_ms = (m.decode_ms ?? 0) + chunk.usage.decode_ms;
        break;
      }
      default:
        break;
    }
  }

  private onStepEnd(st: RunState, end: StepEnd): void {
    const cur = st.cur;
    if (!cur) return;
    // A request cut off by a planned core restart (engineHold) is fence-lost too: it is retried
    // once the engine is back.
    const fence = end.error !== undefined && (isFenceLost(end.error) || this.engineHeld() !== null);
    if (fence) st.fenceLost = true;
    // Output cut off by a shutdown is dropped like output lost to a crash: the run is retried.
    const status =
      end.finish === 'abort'
        ? st.exec.reason === 'shutdown'
          ? 'fence_lost'
          : 'interrupted'
        : end.finish === 'error'
          ? fence
            ? 'fence_lost'
            : 'error'
          : 'ok';
    if (end.finish === 'length') st.contextOverflow = true;
    for (const id of [cur.thinking, cur.text]) {
      if (id === undefined) continue;
      const n = this.d.nodes.get(id);
      if (!n) continue;
      const data = end.finish === 'length' ? { ...(n.data ?? {}), truncated: true } : undefined;
      this.d.nodes.update(
        id,
        { content: n.content, status, tokens: estimateTokens(n.content), ...(data ? { data } : {}) },
        'node.completed',
      );
    }
    for (const id of cur.calls.values()) {
      const n = this.d.nodes.get(id);
      if (n?.status === 'streaming') {
        // Arguments never completed: the call is not executed and not part of the context.
        this.d.nodes.update(id, { content: n.content, status: status === 'ok' ? 'error' : status }, 'node.completed');
      }
    }
    const completion = cur.text ?? cur.thinking ?? cur.ids[0];
    if (completion !== undefined) this.d.runs.setStepCompletion(st.run.id, cur.step, completion);
    st.metrics.steps = (st.metrics.steps ?? 0) + 1;
    if (end.ttftMs !== undefined && st.metrics.ttft_ms === undefined) st.metrics.ttft_ms = end.ttftMs;
  }

  // --- tools --------------------------------------------------------------------------------

  private toolCtx(st: RunState, resolved: ResolvedToolCall | undefined, call: RuntimeToolCall): ToolCtx {
    const connectionId = resolved?.connection?.id;
    return {
      runId: st.run.id,
      threadId: st.thread.id,
      trigger: st.run.trigger,
      ...(connectionId ? { connectionId } : {}),
      ...(st.thread.card_id ? { cardId: st.thread.card_id } : {}),
      signal: st.exec.controller.signal,
      progress: (msg) => this.onToolProgress(st, call, msg),
    };
  }

  private async beforeToolCall(st: RunState, call: RuntimeToolCall): Promise<ToolGateDecision> {
    if (st.exec.controller.signal.aborted) {
      throw st.exec.controller.signal.reason ?? new Error('the run was aborted');
    }
    let resolved: ResolvedToolCall;
    try {
      resolved = this.d.dynamic.resolve(call.id, call.name, call.args, st.inlinedTools);
      // §4.2: app_call validates against the indexed schema before the permission gate.
      resolved = this.d.dynamic.validated(resolved);
    } catch (err) {
      if (err instanceof ToolCallError) return { kind: 'block', reason: err.message };
      throw err;
    }
    const callNode = st.callNodes.get(call.id);
    if (callNode !== undefined && resolved.appId) {
      this.d.nodes.patchData(
        callNode,
        {
          qualified: resolved.name,
          app_id: resolved.appId,
          ...(resolved.connection ? { connection_id: resolved.connection.id } : {}),
        },
        null,
      );
    }
    const ctx = this.toolCtx(st, resolved, call);
    const g = await this.d.gate.explain(resolved, ctx);
    if (st.exec.controller.signal.aborted) {
      throw st.exec.controller.signal.reason ?? new Error('the run was aborted');
    }
    const decision = g.decision;
    if (decision === 'allow') {
      st.resolved.set(call.id, resolved);
      return { kind: 'allow' };
    }
    if (decision === 'deny') return { kind: 'block', reason: g.rule.reason };
    this.createRunApproval(st, call.id, resolved, decision.approve, st.actions.get(call.id));
    return { kind: 'park' };
  }

  /** An approval for a call of a run (row, approval node, event, notification). */
  private createRunApproval(
    st: RunState,
    callId: string,
    resolved: ResolvedToolCall,
    draft: ApprovalDraft,
    actionId: number | undefined,
  ): Approval {
    if (st.exec.controller.signal.aborted) {
      throw st.exec.controller.signal.reason ?? new Error('the run was aborted');
    }
    const approval = this.d.approvals.create(this.d.newId(), draft, {
      runId: st.run.id,
      threadId: st.thread.id,
    });
    const node = this.d.nodes.insert(st.thread.id, {
      role: NODE_ROLE_BY_KIND.approval,
      kind: 'approval',
      content: `${resolved.name}(${describeArgs(resolved.args)}) — ${approval.reason ?? 'needs approval'}`,
      data: { approval_id: approval.id, tool_call_id: callId, tool: resolved.name, state: 'pending' },
      run_id: st.run.id,
      pending_user_response: true,
    });
    const linked = this.d.approvals.setNode(approval.id, node.id);
    this.d.approvals.emitCreated(linked);
    if (actionId !== undefined) this.d.nodes.patchData(actionId, { progress: 'Waiting for your approval' });
    this.notifyApproval(linked, resolved.name, node.id);
    return linked;
  }

  /** A later call of a batch with a parked call: it waits (in order) for that decision. */
  private onToolDeferred(st: RunState, call: RuntimeToolCall): void {
    const action = st.actions.get(call.id);
    if (action !== undefined) this.d.nodes.patchData(action, { progress: 'Waiting for an earlier approval' });
    const callNode = st.callNodes.get(call.id);
    if (callNode !== undefined) this.d.nodes.patchData(callNode, { deferred: true }, null);
  }

  private notifyApproval(a: Approval, tool: string, nodeId: number | null): void {
    if (!this.d.notifier) return;
    this.d.notifier
      .notify({
        title: 'Approval needed',
        body: `${tool}: ${a.reason ?? 'the assistant wants to run this action'}`,
        urgency: 'high',
        link: this.approvalLink(a, nodeId),
        tag: `approval:${a.id}`,
      })
      .catch((err: unknown) => this.d.log.warn('approval notification failed', { err: errorMessage(err) }));
  }

  /**
   * Where an approval notification opens. Convo threads link to the approval node; approvals of
   * hidden threads (Bulletin, System, automations) cannot be opened in Convo, so they link to
   * their card on Home, or to Home where approval cards live.
   */
  private approvalLink(a: Approval, nodeId: number | null): string {
    const thread = a.thread_id !== null ? this.d.threads.get(a.thread_id) : undefined;
    const visible = thread !== undefined && !thread.hidden && thread.kind !== 'bulletin' && thread.kind !== 'system';
    if (visible) return `/convo?thread=${thread.id}${nodeId !== null ? `&node=${nodeId}` : ''}`;
    if (a.card_id) return `/home?card=${encodeURIComponent(a.card_id)}`;
    return '/home';
  }

  private onToolStart(st: RunState, call: RuntimeToolCall): void {
    const label = actionLabel(call.name, call.args);
    const node = this.d.nodes.insert(st.thread.id, {
      role: NODE_ROLE_BY_KIND.action,
      kind: 'action',
      content: label,
      data: { label, status: 'running', tool: call.name, tool_call_id: call.id },
      run_id: st.run.id,
    });
    st.actions.set(call.id, node.id);
    st.metrics.tool_calls = (st.metrics.tool_calls ?? 0) + 1;
  }

  private onToolProgress(st: RunState, call: RuntimeToolCall, msg: string): void {
    const id = st.actions.get(call.id);
    if (id === undefined) return;
    st.progress.set(call.id, msg);
    this.d.bus.emit('node.delta', { node_id: id, run_id: st.run.id, channel: 'progress', delta: msg });
  }

  private async executeCall(
    st: RunState,
    callId: string,
    signal: AbortSignal,
    progress: (msg: string) => void,
  ): Promise<ToolResult> {
    const resolved = st.resolved.get(callId);
    if (!resolved?.tool) return { content: 'This tool is not available.', isError: true };
    const ctx: ToolCtx = {
      runId: st.run.id,
      threadId: st.thread.id,
      trigger: st.run.trigger,
      ...(resolved.connection ? { connectionId: resolved.connection.id } : {}),
      ...(st.thread.card_id ? { cardId: st.thread.card_id } : {}),
      ...(!resolved.appId && resolved.name.startsWith('server_task_') && st.trustedRequest
        ? { trustedRequest: st.trustedRequest }
        : {}),
      signal,
      progress,
    };
    const tool = resolved.tool;
    // Recorded before the tool runs: if the process dies now, the retry must not be told that the
    // call never ran (closeOpenCalls).
    const callNode = st.callNodes.get(callId);
    if (callNode !== undefined) this.d.nodes.patchData(callNode, { started: true }, null);
    return this.d.userActions
      ? this.d.userActions.runCall(st.thread.id, () => runTool(tool, resolved.args, ctx))
      : runTool(tool, resolved.args, ctx);
  }

  private writeResult(
    st: { threadId: number; runId: string; step: number | undefined },
    callId: string,
    name: string,
    result: ToolResult,
    o: { durationMs?: number; blocked?: boolean; qualified?: string },
  ): Node {
    const node = this.d.nodes.insert(st.threadId, {
      role: 'tool',
      kind: 'tool_result',
      content: result.content,
      data: {
        tool_call_id: callId,
        name,
        result: (result.data ?? null) as JsonObject,
        is_error: result.isError === true,
        ...(o.durationMs !== undefined ? { duration_ms: o.durationMs } : {}),
        ...(st.step !== undefined ? { step: st.step } : {}),
        ...(o.blocked ? { blocked: true } : {}),
        ...(o.qualified ? { qualified: o.qualified } : {}),
        ...(result.attachment_ids?.length ? { attachment_ids: result.attachment_ids } : {}),
      },
      run_id: st.runId,
      status: result.isError ? 'error' : 'ok',
    });
    this.index(node);
    return node;
  }

  private finishAction(actionId: number | undefined, ok: boolean, progress?: string): void {
    if (actionId === undefined) return;
    this.d.nodes.patchData(actionId, { status: ok ? 'ok' : 'error', ...(progress ? { progress } : {}) });
  }

  /**
   * Finish a call's action chip from its result. A result that asks the user to do something
   * (`data.user_action`: finish an app setup, sign in) leaves the chip waiting with
   * `pending_user_response` set instead (C5), until apps reports the outcome.
   */
  private settleAction(threadId: number, actionId: number | undefined, result: ToolResult, progress?: string): void {
    const req = this.d.userActions ? trustedUserActionOf(result.data) : null;
    if (req && actionId !== undefined && this.d.userActions?.attach(actionId, req)) return;
    this.finishAction(actionId, result.isError !== true, progress);
    // No chip to turn into the prompt: the user still has to be asked.
    if (req) this.d.userActions?.request(threadId, req);
  }

  private onToolEnd(
    st: RunState,
    call: RuntimeToolCall,
    result: ToolResult,
    o: { durationMs?: number; blocked: boolean },
  ): void {
    const resolved = st.resolved.get(call.id);
    const callNode = st.callNodes.get(call.id);
    const step = callNode !== undefined ? Number(this.d.nodes.get(callNode)?.data?.step ?? st.cur?.step) : st.cur?.step;
    this.writeResult({ threadId: st.thread.id, runId: st.run.id, step }, call.id, call.name, result, {
      ...(o.durationMs !== undefined ? { durationMs: o.durationMs } : {}),
      blocked: o.blocked,
      ...(resolved?.appId ? { qualified: resolved.name } : {}),
    });
    this.settleAction(st.thread.id, st.actions.get(call.id), result, st.progress.get(call.id));
    if (result.citations?.length) st.citations.push(...result.citations);
    if (result.attachment_ids?.length) st.attachmentIds.push(...result.attachment_ids);
  }

  /**
   * Resume after the decisions: settle the run's open calls in call order. Approved calls run,
   * rejected or expired ones get their result, and calls deferred behind them go through the
   * gate now (allow → run, deny → blocked, approve → park again and stop). Once a call was
   * rejected or expired, the calls deferred behind it are not executed: they may depend on it.
   */
  private async resolveParked(st: RunState): Promise<'done' | 'parked'> {
    const inlined = st.inlinedTools;
    const byCall = new Map<string, Approval>();
    for (const a of this.d.approvals.forRun(st.run.id)) {
      if (a.node_id === null) continue;
      const callId = this.d.nodes.get(a.node_id)?.data?.tool_call_id;
      if (typeof callId === 'string') byCall.set(callId, a);
    }
    const open = this.d.nodes.query(
      `SELECT c.* FROM nodes c WHERE c.run_id = ? AND c.kind = 'tool_call' AND c.status = 'ok'
         AND NOT EXISTS (SELECT 1 FROM nodes r WHERE r.run_id = c.run_id AND r.kind = 'tool_result'
           AND json_extract(r.data, '$.tool_call_id') = json_extract(c.data, '$.tool_call_id'))
       ORDER BY c.id`,
      st.run.id,
    );
    let cancelled: string | null = null;
    for (const callNode of open) {
      const callId = callNode.data?.tool_call_id;
      if (typeof callId !== 'string') continue;
      const name = String(callNode.data?.name ?? 'tool');
      const step = typeof callNode.data?.step === 'number' ? callNode.data.step : undefined;
      const action = this.d.nodes.query(
        "SELECT * FROM nodes WHERE run_id = ? AND kind = 'action' AND json_extract(data, '$.tool_call_id') = ?",
        st.run.id,
        callId,
      )[0];
      const where = { threadId: st.thread.id, runId: st.run.id, step };
      const a = byCall.get(callId);
      if (a?.state === 'pending') return 'parked';
      if (cancelled !== null) {
        this.writeResult(where, callId, name, { content: `Not executed: ${cancelled}.`, isError: true }, {});
        this.finishAction(action?.id, false, 'Cancelled');
        continue;
      }
      if (a && a.state !== 'approved') {
        const text =
          a.state === 'rejected'
            ? `user rejected${a.note ? `: ${a.note}` : ''}`
            : 'the approval expired before a decision';
        this.writeResult(where, callId, name, { content: text, isError: true }, {});
        this.finishAction(action?.id, false, a.state === 'rejected' ? 'Rejected' : 'Expired');
        cancelled = `an earlier call in the same step (${a.tool}) was ${a.state === 'rejected' ? 'rejected by the user' : 'not approved in time'}; call it again if it is still needed`;
        continue;
      }
      const call: RuntimeToolCall = { id: callId, name, args: callNode.data?.args ?? {} };
      if (action) st.actions.set(callId, action.id);
      let resolved: ResolvedToolCall;
      try {
        const spec = st.tools.find((t) => t.function.name === name);
        const args = spec ? validateArgs(name, spec.function.parameters, call.args) : call.args;
        resolved = this.d.dynamic.validated(this.d.dynamic.resolve(callId, name, args, inlined));
      } catch (err) {
        this.writeResult(where, callId, name, { content: `Tool failed: ${errorMessage(err)}`, isError: true }, {});
        this.finishAction(action?.id, false);
        continue;
      }
      if (!a) {
        if (st.exec.controller.signal.aborted) return 'done';
        // Deferred behind an earlier approval: the gate decides now.
        let g: Awaited<ReturnType<AgentGate['explain']>>;
        try {
          g = await this.d.gate.explain(resolved, this.toolCtx(st, resolved, call));
        } catch (err) {
          if (st.exec.controller.signal.aborted) return 'done';
          throw err;
        }
        if (st.exec.controller.signal.aborted) return 'done';
        if (g.decision === 'deny') {
          this.writeResult(where, callId, name, { content: g.rule.reason, isError: true }, { blocked: true });
          this.finishAction(action?.id, false);
          continue;
        }
        if (g.decision !== 'allow') {
          this.createRunApproval(st, callId, resolved, g.decision.approve, action?.id);
          return 'parked';
        }
      }
      st.resolved.set(callId, resolved);
      st.callNodes.set(callId, callNode.id);
      const started = performance.now();
      const result = await this.executeCall(st, callId, st.exec.controller.signal, (msg) =>
        this.onToolProgress(st, call, msg),
      );
      if (a) {
        audit(this.d.db, this.d.clock, {
          actor: 'user',
          action: 'tool.approved',
          target: resolved.name,
          details: { approval_id: a.id, run_id: st.run.id, is_error: result.isError === true },
        });
      }
      this.writeResult(where, callId, name, result, {
        durationMs: Math.round(performance.now() - started),
        ...(resolved.appId ? { qualified: resolved.name } : {}),
      });
      this.settleAction(st.thread.id, action?.id, result, st.progress.get(callId));
      if (result.citations?.length) st.citations.push(...result.citations);
      if (result.attachment_ids?.length) st.attachmentIds.push(...result.attachment_ids);
      if (st.exec.controller.signal.aborted) return 'done';
    }
    return 'done';
  }

  /**
   * Complete tool calls of a run that never got a result get one, so the context stays valid. A
   * call that had started (the process died or stopped while the tool ran) may have taken effect:
   * its result says so, or the retry would repeat a send or a payment it was told never happened.
   */
  private closeOpenCalls(runId: string, why: string): void {
    const calls = this.d.nodes.query(
      `SELECT c.* FROM nodes c WHERE c.run_id = ? AND c.kind = 'tool_call' AND c.status = 'ok'
         AND NOT EXISTS (SELECT 1 FROM nodes r WHERE r.run_id = c.run_id AND r.kind = 'tool_result'
           AND json_extract(r.data, '$.tool_call_id') = json_extract(c.data, '$.tool_call_id'))`,
      runId,
    );
    for (const c of calls) {
      const callId = String(c.data?.tool_call_id ?? '');
      this.writeResult(
        { threadId: c.thread_id, runId, step: typeof c.data?.step === 'number' ? c.data.step : undefined },
        callId,
        String(c.data?.name ?? 'tool'),
        {
          content:
            c.data?.started === true
              ? `Interrupted: ${why}. The call had started and may have taken effect; check before calling it again.`
              : `Not executed: ${why}.`,
          isError: true,
        },
        {},
      );
      const action = this.d.nodes.query(
        "SELECT * FROM nodes WHERE run_id = ? AND kind = 'action' AND json_extract(data, '$.tool_call_id') = ?",
        runId,
        callId,
      )[0];
      if (action && action.data?.status === 'running') this.finishAction(action.id, false);
    }
  }

  // --- finishing ----------------------------------------------------------------------------

  private metricsAtEnd(st: RunState): RunMetrics {
    const wall = (st.run.metrics?.wall_ms ?? 0) + (this.d.clock.now() - st.segmentStart);
    return { ...st.metrics, wall_ms: wall };
  }

  /** The run's retry run (fence lost → retried once): the queued run, or a new one. */
  private retryFor(run: Run): Run | undefined {
    if (this.d.runs.retryOf(run.id) || this.d.runs.retriedBy(run.id)) return undefined;
    const queued = this.reportFor(run)
      ? undefined
      : this.d.runs.byThread(run.thread_id, ['queued']).find((r) => !this.d.runs.retryOf(r.id) && !this.reportFor(r));
    const retry = queued ?? this.d.runs.create({ id: this.d.newId(), threadId: run.thread_id, trigger: run.trigger });
    this.d.runs.linkRetry(retry.id, run.id);
    return retry;
  }

  private finish(st: RunState, outcome: RuntimeOutcome): void {
    const exec = st.exec;
    const runId = st.run.id;
    const now = this.d.clock.now();
    const metrics = this.metricsAtEnd(st);
    if (outcome.kind === 'parked') {
      this.d.runs.update(runId, { status: 'interaction_required', metrics });
      this.d.threads.emitUpdated(st.thread.id);
      // The approval was created (and notified) before the batch finished; a decision made in
      // that window found the run still 'running' and did not resume it. Resume now instead.
      if (this.d.approvals.forRun(runId, 'pending').length === 0) exec.resume = true;
      return;
    }
    if (outcome.kind === 'aborted' && exec.reason === 'preempt') {
      this.closeOpenCalls(runId, 'the run was paused for more urgent work');
      this.expireApprovals(runId);
      this.d.runs.update(runId, { status: 'queued', metrics });
      return;
    }
    let status: RunStatus;
    let error: string | null = null;
    switch (outcome.kind) {
      case 'completed':
        status = 'ok';
        break;
      case 'aborted':
        // A clean shutdown ends the run like a crash would (recover): fence-lost, retried once at
        // the next start. Only the user's own stop is 'interrupted'.
        status = exec.reason === 'timeout' ? 'timeout' : exec.reason === 'shutdown' ? 'fence_lost' : 'interrupted';
        error =
          exec.reason === 'timeout'
            ? `wall clock limit (${Math.round(this.limits.wallClockMs / 1000)} s) reached`
            : exec.reason === 'shutdown'
              ? SHUTDOWN_ERROR
              : null;
        break;
      case 'max_steps':
        status = 'error';
        error = `stopped after ${this.limits.maxSteps} steps`;
        break;
      case 'error':
        status = st.fenceLost || isFenceLost(outcome.error) || this.engineHeld() !== null ? 'fence_lost' : 'error';
        error = errorMessage(outcome.error);
        break;
    }
    this.closeOpenCalls(
      runId,
      status === 'timeout'
        ? 'the run hit its time limit'
        : status === 'ok'
          ? 'the run ended'
          : exec.reason === 'shutdown'
            ? 'the assistant restarted'
            : 'the run was interrupted',
    );
    this.expireApprovals(runId);
    this.attachCitations(st);
    this.attachFiles(st);
    if (status === 'fence_lost') {
      const retry = this.retryFor(st.run);
      if (retry) {
        this.d.log.warn(
          exec.reason === 'shutdown' ? 'run cut off by shutdown; retrying once' : 'engine lost mid-run; retrying once',
          {
            run: runId,
            retry: retry.id,
          },
        );
      }
    }
    this.d.runs.update(runId, { status, error, ended_at: now, metrics });
    if (status === 'ok') {
      this.postRun(st);
    } else if (this.d.memory && this.hasReflectionSignal(runId)) {
      const first = this.d.runs.step(runId, 0)?.manifest.node_ids ?? [];
      const firstRunNode = this.d.db
        .prepare<{ m: number | null }>('SELECT MIN(id) AS m FROM nodes WHERE run_id = ?')
        .get(runId)?.m;
      const trigger = this.unansweredBefore(st.thread.id, first, firstRunNode ?? null);
      this.enqueueReflect(st.thread.id, trigger);
    }
    const forceCompact =
      st.contextOverflow ||
      (outcome.kind === 'error' && isContextOverflowError(outcome.error)) ||
      (st.lastStepActualTokens ?? 0) > this.d.compactor.triggerTokens;
    this.afterTerminal(st.thread.id, forceCompact);
  }

  private attachCitations(st: RunState): void {
    const last = this.d.nodes.query(
      "SELECT * FROM nodes WHERE run_id = ? AND role = 'assistant' AND kind = 'message' AND status = 'ok' ORDER BY id DESC LIMIT 1",
      st.run.id,
    )[0];
    if (!last) return;
    const recalled = this.d.nodes
      .getMany(st.contextNodeIds)
      .filter((n) => n.data?.purpose === 'recall')
      .flatMap((n) => (Array.isArray(n.data?.sources) ? (n.data.sources as unknown as RecallSource[]) : []));
    const all = [...st.citations, ...usedRecallCitations(recalled, last.content)];
    if (all.length === 0) return;
    const seen = new Set<string>();
    const citations = all.filter((c) => {
      const k = `${c.owner_type}:${c.owner_id}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    this.d.nodes.patchData(last.id, { citations: citations as unknown as JsonObject[] });
  }

  private attachFiles(st: RunState): void {
    if (st.thread.id === THREAD_IDS.private) return;
    const fromResults = this.d.nodes
      .query("SELECT * FROM nodes WHERE run_id = ? AND kind = 'tool_result' AND status = 'ok' ORDER BY id", st.run.id)
      .flatMap((n) => (Array.isArray(n.data?.attachment_ids) ? (n.data.attachment_ids as string[]) : []));
    const unique = [...new Set([...fromResults, ...st.attachmentIds])].filter((id) => typeof id === 'string' && id);
    if (unique.length === 0) return;
    const last = this.d.nodes.query(
      "SELECT * FROM nodes WHERE run_id = ? AND role = 'assistant' AND kind = 'message' AND status = 'ok' ORDER BY id DESC LIMIT 1",
      st.run.id,
    )[0];
    if (!last) return;
    this.d.nodes.attach(last.id, unique);
  }

  /** After a run reached a terminal status (any): leftover input, compaction check, thread event. */
  private afterTerminal(threadId: number, forceCompact = false): void {
    if (this.resetting.has(threadId)) {
      this.d.threads.emitUpdated(threadId);
      return;
    }
    this.checkCompaction(threadId, forceCompact);
    const pend = this.d.nodes.pending(threadId);
    if (pend.some((n) => n.role === 'user')) {
      this.queuedRun(threadId, 'user');
    } else if (pend.length > 0 && this.d.runs.byThread(threadId, ['queued']).length === 0) {
      this.deliverPending(threadId, 'all');
    }
    this.d.threads.emitUpdated(threadId);
  }

  /**
   * §4.5 trigger, checked after every terminal status (an engine rejection of an oversized
   * context ends runs with 'error', and compaction is what fixes it).
   */
  private checkCompaction(threadId: number, force = false): void {
    try {
      const thread = this.d.threads.get(threadId);
      if (thread && (force || this.d.compactor.needs(thread))) this.enqueueCompaction(threadId, force);
    } catch (err) {
      this.d.log.warn('compaction check failed', { thread: threadId, err: errorMessage(err) });
    }
  }

  private index(n: Node): void {
    if (
      !this.d.retriever ||
      n.thread_id === THREAD_IDS.private ||
      (n.kind !== 'message' && n.kind !== 'tool_result') ||
      n.content.length < RETRIEVAL.minNodeChars
    ) {
      return;
    }
    try {
      this.d.retriever.index({ type: 'node', id: String(n.id) }, n.content, n.created_at);
    } catch (err) {
      this.d.log.warn('indexing a node failed', { node: n.id, err: errorMessage(err) });
    }
  }

  private enqueueReflect(threadId: number, sinceNode: number): void {
    if (!this.d.memory || threadId === THREAD_IDS.private) return;
    this.d.jobs.enqueue(
      JOB_TYPES.memoryReflect,
      { thread: threadId, since_node: sinceNode },
      {
        dedupeKey: `${JOB_TYPES.memoryReflect}:${threadId}`,
        runAt: this.d.clock.now() + this.limits.reflectDebounceMs,
      },
    );
  }

  private hasReflectionSignal(runId: string): boolean {
    const errTool = this.d.db
      .prepare("SELECT 1 FROM nodes WHERE run_id = ? AND kind = 'tool_result' AND status = 'error' LIMIT 1")
      .get(runId);
    if (errTool) return true;
    return this.d.approvals.forRun(runId, 'rejected').length > 0;
  }

  private postRun(st: RunState): void {
    const threadId = st.thread.id;
    const runNodes = this.d.nodes.query(
      "SELECT * FROM nodes WHERE run_id = ? AND role = 'assistant' AND kind = 'message' AND status = 'ok' ORDER BY id",
      st.run.id,
    );
    for (const n of runNodes) this.index(n);
    if (this.d.memory) {
      const first = this.d.runs.step(st.run.id, 0)?.manifest.node_ids ?? [];
      const firstRunNode = this.d.db
        .prepare<{ m: number | null }>('SELECT MIN(id) AS m FROM nodes WHERE run_id = ?')
        .get(st.run.id)?.m;
      const trigger = this.unansweredBefore(threadId, first, firstRunNode ?? null);
      this.enqueueReflect(threadId, trigger);
    }
    const final = runNodes.at(-1);
    if (final) this.d.unfurler?.unfurl(final);
    if (this.viewing(threadId)) this.d.threads.markRead(threadId);
    const thread = this.d.threads.require(threadId);
    if ((thread.kind === 'side' || thread.kind === 'card') && !thread.title) {
      const firstUser = this.d.nodes.query(
        "SELECT * FROM nodes WHERE thread_id = ? AND role = 'user' AND kind = 'message' AND status <> 'pending' ORDER BY id LIMIT 1",
        threadId,
      )[0];
      const text = firstUser?.content.replace(/\s+/g, ' ').trim();
      if (text) this.d.threads.update(threadId, { title: truncate(text, 60, '…') }, { touch: false });
    }
  }

  /** The first node a reflect pass should read: the user message the run answered, else its first node. */
  private unansweredBefore(threadId: number, manifestIds: number[], firstRunNode: number | null): number {
    const users = this.d.nodes
      .getMany(manifestIds)
      .filter((n) => n.thread_id === threadId && n.role === 'user' && n.kind === 'message');
    const lastUser = users.at(-1);
    return lastUser?.id ?? firstRunNode ?? this.d.nodes.maxId(threadId);
  }

  // =====================================================================================
  // Approvals
  // =====================================================================================

  /** POST /approvals/:id. Resumes the parked run once none of its approvals are pending. */
  decide(id: string, decision: 'approve' | 'reject', note?: string): Approval {
    const a = this.d.approvals.decide(id, decision, note);
    this.syncApprovalNode(a);
    audit(this.d.db, this.d.clock, {
      actor: 'user',
      action: decision === 'approve' ? 'approval.approve' : 'approval.reject',
      target: a.tool,
      details: { approval_id: a.id, run_id: a.run_id, ...(note ? { note } : {}) },
    });
    const run = a.run_id ? this.d.runs.get(a.run_id) : undefined;
    if (run) {
      if (
        !this.stopped &&
        !this.resetting.has(run.thread_id) &&
        run.status === 'interaction_required' &&
        this.d.approvals.forRun(run.id, 'pending').length === 0
      ) {
        void this.execute(run.id, true);
      }
    } else if (decision === 'approve') {
      void this.runApprovedCall(a);
    } else {
      this.pendingCalls.delete(a.id);
      if (a.thread_id !== null) {
        this.enqueueReflect(a.thread_id, a.node_id ?? this.d.nodes.maxId(a.thread_id));
      }
    }
    return a;
  }

  /** An approved call from callTool (card action, schedule, sandbox): run it now. */
  private runApprovedCall(a: Approval): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const pending = this.pendingCalls.get(a.id);
    this.pendingCalls.delete(a.id);
    const ac = new AbortController();
    const p = (async () => {
      const callId = `approval_${a.id}`;
      let resolved: ResolvedToolCall;
      try {
        resolved = this.d.dynamic.resolve(callId, a.tool, a.args);
        resolved = resolved.appId
          ? this.d.dynamic.validated(resolved)
          : resolved.tool
            ? { ...resolved, args: validateArgs(resolved.name, resolved.tool.inputSchema, resolved.args) }
            : resolved;
      } catch (err) {
        const msg = errorMessage(err);
        this.d.log.warn('approved call can no longer be resolved', { approval: a.id, err: msg });
        audit(this.d.db, this.d.clock, {
          actor: 'user',
          action: 'tool.approved',
          target: a.tool,
          details: { approval_id: a.id, is_error: true, result: truncate(msg, 500) },
        });
        return;
      }
      const threadId = pending?.ctx.threadId ?? a.thread_id ?? THREAD_IDS.system;
      // No run owns this call: bound it by the run wall clock so a stuck tool cannot hang forever.
      const cancel = this.d.clock.setTimeout(
        () => ac.abort(new Error(`time limit (${Math.round(this.limits.wallClockMs / 1000)} s) reached`)),
        this.limits.wallClockMs,
      );
      const ctx: ToolCtx = {
        runId: pending?.ctx.runId ?? `approval:${a.id}`,
        threadId,
        trigger: pending?.ctx.trigger ?? 'user',
        ...(resolved.connection ? { connectionId: resolved.connection.id } : {}),
        ...(a.card_id ? { cardId: a.card_id } : {}),
        signal: ac.signal,
        progress: () => {},
      };
      let result: ToolResult;
      try {
        const tool = resolved.tool;
        result = !tool
          ? { content: 'tool unavailable', isError: true }
          : this.d.userActions && this.d.threads.get(threadId)
            ? await this.d.userActions.runCall(threadId, () => runTool(tool, resolved.args, ctx))
            : await runTool(tool, resolved.args, ctx);
      } finally {
        cancel();
      }
      audit(this.d.db, this.d.clock, {
        actor: 'user',
        action: 'tool.approved',
        target: resolved.name,
        details: { approval_id: a.id, is_error: result.isError === true, result: truncate(result.content, 500) },
      });
      if (this.d.threads.get(threadId)) {
        const label = `${resolved.name} (approved)`;
        const req = this.d.userActions ? trustedUserActionOf(result.data) : null;
        if (req && this.d.userActions?.request(threadId, req, { tool: resolved.name, label })) return;
        this.d.nodes.insert(threadId, {
          role: NODE_ROLE_BY_KIND.action,
          kind: 'action',
          content: `${label}: ${truncate(result.content, 2000)}`,
          data: { label, status: result.isError ? 'error' : 'ok', tool: resolved.name, approval_id: a.id },
        });
      }
    })().finally(() => {
      this.approvedCalls.delete(ac);
    });
    this.approvedCalls.set(ac, p);
    return p;
  }

  /** AgentApi.callTool (§8.1): gate, audit, approval instead of execution when needed. */
  async callTool(name: string, args: unknown, c: CallToolCtx): Promise<CallToolResult> {
    const callId = `call_${this.d.newId()}`;
    let resolved: ResolvedToolCall;
    try {
      resolved = this.d.dynamic.resolve(callId, name, args);
    } catch (err) {
      if (err instanceof ToolCallError) return { content: err.message, isError: true };
      throw err;
    }
    // Validate before the gate (§4.2), so invalid arguments never create an approval.
    try {
      resolved = resolved.appId
        ? this.d.dynamic.validated(resolved)
        : resolved.tool
          ? { ...resolved, args: validateArgs(resolved.name, resolved.tool.inputSchema, resolved.args) }
          : resolved;
    } catch (err) {
      const msg = errorMessage(err);
      return {
        content: msg.startsWith('Invalid arguments') ? msg : `Invalid arguments for ${resolved.name}: ${msg}`,
        isError: true,
      };
    }
    const connectionId = resolved.connection?.id ?? c.connectionId;
    const ctx: ToolCtx = {
      runId: c.runId,
      threadId: c.threadId,
      trigger: c.trigger,
      ...(connectionId ? { connectionId } : {}),
      ...(c.cardId ? { cardId: c.cardId } : {}),
      signal: c.signal ?? new AbortController().signal,
      progress: () => {},
    };
    let g: Awaited<ReturnType<AgentGate['explain']>>;
    try {
      g = await this.d.gate.explain(resolved, ctx);
    } catch (err) {
      if (ctx.signal.aborted) return { content: `Tool aborted: ${errorMessage(err)}`, isError: true };
      throw err;
    }
    if (ctx.signal.aborted) return { content: 'Tool aborted', isError: true };
    const decision = g.decision;
    if (decision === 'deny') return { content: g.rule.reason, isError: true };
    if (decision !== 'allow') {
      const threadOk = this.d.threads.get(c.threadId) !== undefined;
      const approval = this.d.approvals.create(this.d.newId(), decision.approve, {
        runId: null,
        threadId: threadOk ? c.threadId : null,
      });
      let nodeId: number | null = null;
      if (threadOk) {
        nodeId = this.d.nodes.insert(c.threadId, {
          role: NODE_ROLE_BY_KIND.approval,
          kind: 'approval',
          content: `${resolved.name}(${describeArgs(resolved.args)}) — ${approval.reason ?? 'needs approval'}`,
          data: { approval_id: approval.id, tool: resolved.name, state: 'pending', trigger: c.trigger },
          pending_user_response: true,
        }).id;
      }
      const linked = nodeId !== null ? this.d.approvals.setNode(approval.id, nodeId) : approval;
      this.evictPendingCalls();
      this.pendingCalls.set(linked.id, {
        createdAt: this.d.clock.now(),
        ctx: {
          runId: c.runId,
          threadId: c.threadId,
          trigger: c.trigger,
          ...(connectionId ? { connectionId } : {}),
          ...(c.cardId ? { cardId: c.cardId } : {}),
        },
      });
      this.d.approvals.emitCreated(linked);
      this.notifyApproval(linked, resolved.name, nodeId);
      return { approval: linked };
    }
    if (!resolved.tool) return { content: `Tool ${resolved.name} is not available.`, isError: true };
    const tool = resolved.tool;
    // The result goes back to the caller, not into Convo: prompts it raises are posted as usual.
    const result = this.d.userActions
      ? await this.d.userActions.runCall(null, () => runTool(tool, resolved.args, ctx))
      : await runTool(tool, resolved.args, ctx);
    audit(this.d.db, this.d.clock, {
      actor: `agent:${c.runId}`,
      action: 'tool.call',
      target: resolved.name,
      details: { trigger: c.trigger, is_error: result.isError === true, card_id: c.cardId ?? null },
    });
    return result;
  }

  // =====================================================================================
  // Waiting
  // =====================================================================================

  /** The run a caller should wait on: follows fence-lost retries. */
  private follow(runId: string): Run | undefined {
    let run = this.d.runs.get(runId);
    for (let i = 0; run && i < 4; i++) {
      if (run.status !== 'fence_lost') break;
      const retry = this.d.runs.retriedBy(run.id);
      if (!retry) break;
      run = this.d.runs.get(retry);
    }
    return run;
  }

  outcome(run: Run): RunOutcome {
    const nodes = this.d.nodes.query('SELECT * FROM nodes WHERE run_id = ? ORDER BY id', run.id);
    const final = [...nodes]
      .reverse()
      .find((n) => n.role === 'assistant' && n.kind === 'message' && (n.status === 'ok' || n.status === 'interrupted'));
    return { run, finalText: final ? final.content : null, nodes };
  }

  waitRun(runId: string, o: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<RunOutcome> {
    if (!this.d.runs.get(runId)) return Promise.reject(new AgentError('not_found', `run ${runId} not found`));
    const settled = (): RunOutcome | undefined => {
      const run = this.follow(runId);
      if (!run) return undefined;
      if (run.status === 'interaction_required') return this.outcome(run);
      if (TERMINAL_RUN_STATUSES.includes(run.status)) {
        if (run.status === 'fence_lost' && this.d.runs.retriedBy(run.id)) return undefined;
        return this.outcome(run);
      }
      return undefined;
    };
    const now = settled();
    if (now) return Promise.resolve(now);
    return new Promise<RunOutcome>((resolve, reject) => {
      let done = false;
      const cleanup: (() => void)[] = [];
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        for (const c of cleanup) c();
        fn();
      };
      cleanup.push(
        this.d.bus.on('run.status', () => {
          const out = settled();
          if (out) finish(() => resolve(out));
        }),
      );
      if (o.timeoutMs !== undefined) {
        cleanup.push(
          this.d.clock.setTimeout(
            () => finish(() => reject(new Error(`waitRun: run ${runId} did not finish within ${o.timeoutMs} ms`))),
            o.timeoutMs,
          ),
        );
      }
      if (o.signal) {
        const onAbort = () => finish(() => reject(o.signal?.reason ?? new Error('waitRun aborted')));
        if (o.signal.aborted) onAbort();
        else {
          o.signal.addEventListener('abort', onAbort, { once: true });
          cleanup.push(() => o.signal?.removeEventListener('abort', onAbort));
        }
      }
    });
  }

  // =====================================================================================
  // Threads
  // =====================================================================================

  /** POST /threads/:id/reset (D9). */
  async reset(threadId: number, hard: boolean): Promise<Thread> {
    const thread = this.d.threads.require(threadId);
    if (this.resetting.has(threadId)) {
      throw new AgentError('conflict', `thread ${threadId} is already being reset`);
    }
    this.resetting.add(threadId);
    try {
      this.d.compactor.abortThread(threadId);
      this.clearDreamForThread(threadId);
      this.clearPendingCallsForThread(threadId);
      for (const r of this.d.runs.byThread(threadId, ['queued'])) {
        this.d.runs.update(r.id, { status: 'interrupted', ended_at: this.d.clock.now(), error: 'thread reset' });
      }
      while (this.isBusy(threadId)) {
        this.interrupt(threadId);
        await this.whenThreadIdle(threadId);
      }
      await this.d.compactor.waitForThread(threadId);
      this.d.assembler.forgetPrompt(threadId);
      this.clearDreamForThread(threadId);
      this.clearPendingCallsForThread(threadId);
      for (const r of this.d.runs.byThread(threadId, ['queued'])) {
        this.d.runs.update(r.id, { status: 'interrupted', ended_at: this.d.clock.now(), error: 'thread reset' });
      }
      if (hard) {
        this.d.threads.purge(threadId);
        this.d.slots.forget(threadId);
        return this.d.threads.emitUpdated(threadId);
      }
      for (const p of this.d.nodes.pending(threadId)) {
        this.d.nodes.update(p.id, { status: 'interrupted' });
      }
      const node = this.d.nodes.insert(thread.id, {
        role: NODE_ROLE_BY_KIND.action,
        kind: 'action',
        content: 'Context reset',
        data: { label: 'Context reset', status: 'ok' },
      });
      this.d.threads.setState(threadId, { reset_node_id: node.id, slot_restore: null });
      this.d.slots.forget(threadId);
      return this.d.threads.emitUpdated(threadId);
    } finally {
      this.resetting.delete(threadId);
    }
  }

  private whenThreadIdle(threadId: number): Promise<void> {
    if (!this.executing.has(threadId)) return Promise.resolve();
    return new Promise((resolve) => {
      const check = () => {
        if (!this.executing.has(threadId)) {
          this.idle.delete(check);
          resolve();
        }
      };
      this.idle.add(check);
    });
  }
}
