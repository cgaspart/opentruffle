import {
  AGENT_LIMITS,
  type ChatEngine,
  type ChatMessage,
  type Clock,
  type Logger,
  type Node,
  SLOTS,
  THREAD_IDS,
  type Thread,
} from '@opentruffle/shared';
import type { ContextAssembler } from './context.js';
import type { DynamicTools } from './dynamic-tools.js';
import { type NodeStore, renderKey } from './nodes.js';
import { type SlotLease, type SlotManager, TRIGGER_PRIORITY } from './slots.js';
import type { ThreadStore } from './threads.js';
import { type AgentLimitValues, estimateTokens, MESSAGE_OVERHEAD_TOKENS, truncate } from './util.js';

export type CompactionLimits = Pick<
  AgentLimitValues,
  'compactionTriggerTokens' | 'compactionChunkTokens' | 'summaryRecompactTokens'
>;

export interface CompactionDeps {
  nodes: NodeStore;
  threads: ThreadStore;
  assembler: ContextAssembler;
  dynamic: DynamicTools;
  chat: ChatEngine;
  slots: SlotManager;
  clock: Clock;
  log: Logger;
  /** prompts/compaction.md */
  prompt: string;
  limits?: Partial<CompactionLimits>;
  /** Whether a run is currently active on `threadId` (used to coordinate background compaction). */
  isThreadActive?: (threadId: number) => boolean;
}

export interface CompactionResult {
  /** The level-1 summary written (null when there was nothing to compact). */
  summaryId: number | null;
  /** A level-2+ summary written because the summaries grew past the re-compaction threshold. */
  recompactedId: number | null;
}

/** Slot-save name of Main's warmed post-compaction context (§4.5). */
export const MAIN_COMPACTED_SLOT_NAME = 'main-compacted';

export class CompactionPreemptedError extends Error {
  override name = 'CompactionPreemptedError';
}

export interface CompactOptions {
  /** Slot-3 lease priority (default: background worker). A run compacting inline passes its own. */
  priority?: number;
  /** True when invoked from the background `agent.compact` job (can be aborted when a run starts). */
  background?: boolean;
}

const nodeTokens = (n: Node): number => estimateTokens(n.content) + MESSAGE_OVERHEAD_TOKENS;

/** One transcript line per node, with its anchor, as the summariser sees it. */
export function transcriptLine(n: Node): string | null {
  const body = (s: string, max = 4000) => truncate(s.trim(), max);
  switch (n.kind) {
    case 'message':
      return `[n:${n.id}] ${n.role}: ${body(n.content)}`;
    case 'tool_call':
      return `[n:${n.id}] assistant called ${String(n.data?.name ?? 'tool')}(${body(n.content, 800)})`;
    case 'tool_result':
      return `[n:${n.id}] tool ${String(n.data?.name ?? '')} returned${n.status === 'error' ? ' an error' : ''}: ${body(n.content, 1500)}`;
    case 'context_item':
      return `[n:${n.id}] context${typeof n.data?.purpose === 'string' ? ` (${n.data.purpose})` : ''}: ${body(n.content, 1500)}`;
    case 'summary':
      return `[n:${n.id}] earlier summary of [n:${n.covers_from}]..[n:${n.covers_to}]:\n${n.content.trim()}`;
    default:
      return null;
  }
}

interface ScopedLease {
  lease: SlotLease;
  signal: AbortSignal;
  release(): void;
}

/**
 * LCM compaction (§4.5). When a thread's active context passes the trigger, the oldest raw nodes
 * (about 40K tokens, cut at a turn boundary) are summarised into a `summary` node with
 * `covers_from`/`covers_to`; nothing is deleted. When the active summaries pass 16K tokens they
 * are summarised again into a level-2 summary that covers them. Runs on slot 3 between runs; for
 * Main the next run restores slot 0 from a slot save prefilled with the new context.
 */
export class Compactor {
  private readonly limits: CompactionLimits;
  /** Per-thread serialisation: the job and a run's inline compaction never summarise the same span twice. */
  private readonly locks = new Map<number, Promise<unknown>>();
  /** Active background compaction controllers per thread, aborted when a run starts or resets the thread. */
  private readonly bgControllers = new Map<number, Set<AbortController>>();

  constructor(private readonly d: CompactionDeps) {
    this.limits = {
      compactionTriggerTokens: d.limits?.compactionTriggerTokens ?? AGENT_LIMITS.compactionTriggerTokens,
      compactionChunkTokens: d.limits?.compactionChunkTokens ?? AGENT_LIMITS.compactionChunkTokens,
      summaryRecompactTokens: d.limits?.summaryRecompactTokens ?? AGENT_LIMITS.summaryRecompactTokens,
    };
  }

  /** Active-context size above which a thread is compacted. */
  get triggerTokens(): number {
    return this.limits.compactionTriggerTokens;
  }

  needs(thread: Thread): boolean {
    return this.d.assembler.activeTokens(thread) > this.limits.compactionTriggerTokens;
  }

  /** Abort any background compaction running or queued on `threadId`. */
  abortThread(threadId: number): void {
    const set = this.bgControllers.get(threadId);
    if (!set) return;
    for (const ac of [...set]) {
      if (!ac.signal.aborted) ac.abort(new CompactionPreemptedError('preempted by an active run on the thread'));
    }
  }

  /** Wait until any in-progress compaction lock on `threadId` finishes. */
  async waitForThread(threadId: number): Promise<void> {
    const pending = this.locks.get(threadId);
    if (pending) await pending;
  }

  /**
   * The index in `raw` where the summarised span ends (exclusive), or 0 when nothing can be
   * compacted. Cuts only where no tool call is left without its result, never splits one
   * assistant step, and keeps at least the newest user turn (or, when there is no later user
   * message, the newest context item / assistant turn) raw. Prefers turn boundaries (a user
   * message or standalone context item) within the chunk budget.
   */
  cutIndex(raw: Node[]): number {
    if (raw.length < 2) return 0;
    const budget = this.limits.compactionChunkTokens;
    const lastUser = raw.findLastIndex((n) => n.role === 'user' && n.kind === 'message');
    const limit = lastUser > 0 ? lastUser : raw.length - 1;
    const userMessageIds = new Set(raw.filter((n) => n.role === 'user' && n.kind === 'message').map((n) => n.id));
    const isStandaloneContext = (n: Node): boolean =>
      n.role === 'context' && !(n.reply_to !== null && userMessageIds.has(n.reply_to));
    const isUsableAssistant = (n: Node): boolean =>
      n.role === 'assistant' &&
      n.status !== 'fence_lost' &&
      n.status !== 'streaming' &&
      (n.kind === 'message' || n.kind === 'thinking' || (n.kind === 'tool_call' && n.status === 'ok'));

    const openCalls = new Map<string, number>();
    let lastAssistant: { runId: string; step: unknown } | null = null;
    let tokens = 0;
    let bestTurn = 0;
    let bestSafe = 0;
    let firstSafe = 0;
    for (let j = 1; j <= limit; j++) {
      const prev = raw[j - 1]!;
      tokens += nodeTokens(prev);
      if (
        prev.kind === 'tool_call' &&
        prev.status === 'ok' &&
        typeof prev.data?.tool_call_id === 'string' &&
        prev.data.tool_call_id
      ) {
        openCalls.set(prev.data.tool_call_id, (openCalls.get(prev.data.tool_call_id) ?? 0) + 1);
      }
      if (prev.kind === 'tool_result' && typeof prev.data?.tool_call_id === 'string' && prev.data.tool_call_id) {
        const count = openCalls.get(prev.data.tool_call_id) ?? 0;
        if (count <= 1) openCalls.delete(prev.data.tool_call_id);
        else openCalls.set(prev.data.tool_call_id, count - 1);
      }
      if (isUsableAssistant(prev) && prev.run_id !== null) {
        lastAssistant = { runId: prev.run_id, step: prev.data?.step };
      } else if (prev.role === 'user' || prev.role === 'tool' || isStandaloneContext(prev)) {
        lastAssistant = null;
      }
      const n = raw[j]!;
      const sameStep =
        isUsableAssistant(n) &&
        n.run_id !== null &&
        lastAssistant !== null &&
        lastAssistant.runId === n.run_id &&
        lastAssistant.step === n.data?.step;
      const standaloneCtx = isStandaloneContext(n);
      const isBoundary = (n.role === 'user' && n.kind === 'message') || isUsableAssistant(n) || standaloneCtx;
      const safe = openCalls.size === 0 && isBoundary && !sameStep;
      if (!safe) continue;
      if (firstSafe === 0) firstSafe = j;
      if (tokens <= budget) {
        bestSafe = j;
        if ((n.role === 'user' && n.kind === 'message') || standaloneCtx) bestTurn = j;
      }
    }
    return bestTurn || bestSafe || firstSafe;
  }

  private locked<T>(threadId: number, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(threadId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.locks.set(threadId, tail);
    void tail.then(() => {
      if (this.locks.get(threadId) === tail) this.locks.delete(threadId);
    });
    return next;
  }

  private withBackgroundScope<T>(
    threadId: number,
    signal: AbortSignal | undefined,
    o: CompactOptions,
    fn: (effSignal: AbortSignal | undefined) => Promise<T>,
  ): Promise<T> {
    if (!o.background) return fn(signal);
    const ac = new AbortController();
    const onParent = () => ac.abort(signal?.reason ?? new Error('compaction aborted'));
    if (signal?.aborted) onParent();
    else signal?.addEventListener('abort', onParent, { once: true });
    let set = this.bgControllers.get(threadId);
    if (!set) {
      set = new Set();
      this.bgControllers.set(threadId, set);
    }
    set.add(ac);
    return fn(ac.signal).finally(() => {
      signal?.removeEventListener('abort', onParent);
      set?.delete(ac);
      if (set?.size === 0) this.bgControllers.delete(threadId);
    });
  }

  /** Compact a thread once (level 1, then level 2 if the summaries grew too large). */
  async compact(threadId: number, signal?: AbortSignal, o: CompactOptions = {}): Promise<CompactionResult> {
    return this.withBackgroundScope(threadId, signal, o, (effSignal) =>
      this.locked(threadId, async () => {
        if (effSignal?.aborted) throw effSignal.reason ?? new CompactionPreemptedError('compaction aborted');
        const result = await this.compactOnce(threadId, effSignal, o);
        if (result.summaryId !== null || result.recompactedId !== null) {
          await this.afterCompaction(threadId, effSignal, o);
        }
        return result;
      }),
    );
  }

  /**
   * Compact until the thread is below the trigger (each round summarises one ~40K chunk), at most
   * `maxRounds` rounds, stopping early when a round can make no progress (only the newest turn
   * is left raw). When `minRounds` is set (e.g. after an engine context-overflow error where the
   * heuristic undercounted), at least that many rounds are attempted even if `needs(thread)` is
   * false. Main is warmed once at the end.
   */
  async compactWhileNeeded(
    threadId: number,
    signal?: AbortSignal,
    o: CompactOptions & { maxRounds?: number; minRounds?: number } = {},
  ): Promise<CompactionResult[]> {
    return this.withBackgroundScope(threadId, signal, o, (effSignal) =>
      this.locked(threadId, async () => {
        const out: CompactionResult[] = [];
        const max = o.maxRounds ?? 8;
        const min = o.minRounds ?? 0;
        for (let i = 0; i < max; i++) {
          if (effSignal?.aborted) throw effSignal.reason ?? new CompactionPreemptedError('compaction aborted');
          const thread = this.d.threads.get(threadId);
          if (!thread || (i >= min && !this.needs(thread))) break;
          const r = await this.compactOnce(threadId, effSignal, o);
          out.push(r);
          if (r.summaryId === null && r.recompactedId === null) break;
        }
        if (out.some((r) => r.summaryId !== null || r.recompactedId !== null)) {
          await this.afterCompaction(threadId, effSignal, o);
        }
        return out;
      }),
    );
  }

  private async lease(signal: AbortSignal | undefined, o: CompactOptions): Promise<ScopedLease> {
    const priority = o.priority ?? TRIGGER_PRIORITY.worker;
    const preemptible = priority <= TRIGGER_PRIORITY.worker;
    const ac = new AbortController();
    const onParent = () => ac.abort(signal?.reason ?? new Error('compaction aborted'));
    if (signal?.aborted) onParent();
    else signal?.addEventListener('abort', onParent, { once: true });
    try {
      const lease = await this.d.slots.acquire(SLOTS.worker, {
        priority,
        preemptible,
        signal: ac.signal,
        ...(preemptible
          ? { preempt: () => ac.abort(new CompactionPreemptedError('compaction preempted by higher-priority work')) }
          : {}),
      });
      return {
        lease,
        signal: ac.signal,
        release: () => {
          signal?.removeEventListener('abort', onParent);
          lease.release();
        },
      };
    } catch (err) {
      signal?.removeEventListener('abort', onParent);
      throw err;
    }
  }

  /** One round; the slot-3 lease is held per round so urgent slot-3 work can run in between. */
  private async compactOnce(
    threadId: number,
    signal: AbortSignal | undefined,
    o: CompactOptions,
  ): Promise<CompactionResult> {
    this.d.threads.require(threadId);
    const scoped = await this.lease(signal, o);
    try {
      const effSignal = scoped.signal;
      const result: CompactionResult = { summaryId: null, recompactedId: null };
      const win = this.d.assembler.window(threadId);
      const cut = this.cutIndex(win.raw);
      if (cut > 0) {
        const span = win.raw.slice(0, cut);
        const first = span[0]!;
        const last = span.at(-1)!;
        const text = await this.summarise(span, effSignal);
        if (effSignal.aborted) throw effSignal.reason ?? new CompactionPreemptedError('compaction aborted');
        const node = this.d.nodes.insert(threadId, {
          role: 'system',
          kind: 'summary',
          content: text,
          data: { level: 1 },
          covers_from: first.id,
          covers_to: last.id,
          tokens: estimateTokens(text),
        });
        result.summaryId = node.id;
        this.d.log.info('compacted thread', { thread: threadId, summary: node.id, nodes: span.length });
      }
      const after = this.d.assembler.window(threadId);
      const summaryTokens = after.summaries.reduce((s, n) => s + nodeTokens(n), 0);
      if (after.summaries.length >= 2 && summaryTokens > this.limits.summaryRecompactTokens) {
        const boundaryIds = after.summaries
          .flatMap((s) => [s.covers_from, s.covers_to])
          .filter((x): x is number => x !== null);
        const byId = new Map(this.d.nodes.getMany(boundaryIds).map((n) => [n.id, n]));
        const keyOf = (id: number): number => {
          const n = byId.get(id);
          return n ? renderKey(n) : id;
        };
        const covered = [...after.summaries].sort((a, b) => {
          const af = a.covers_from ?? a.id;
          const bf = b.covers_from ?? b.id;
          return keyOf(af) - keyOf(bf) || af - bf || a.id - b.id;
        });
        const text = await this.summarise(covered, effSignal);
        if (effSignal.aborted) throw effSignal.reason ?? new CompactionPreemptedError('compaction aborted');
        const level = Math.max(...covered.map((s) => Number(s.data?.level ?? 1))) + 1;
        let minFrom = covered[0]!.covers_from ?? covered[0]!.id;
        let minFromKey = keyOf(minFrom);
        for (const s of covered) {
          const id = s.covers_from ?? s.id;
          const k = keyOf(id);
          if (k < minFromKey || (k === minFromKey && id < minFrom)) {
            minFrom = id;
            minFromKey = k;
          }
        }
        let maxTo: number | null = null;
        let maxToKey = -Infinity;
        for (const s of covered) {
          if (s.covers_to === null) continue;
          const id = s.covers_to;
          const k = keyOf(id);
          if (maxTo === null || k > maxToKey || (k === maxToKey && id > maxTo)) {
            maxTo = id;
            maxToKey = k;
          }
        }
        const node = this.d.nodes.insert(threadId, {
          role: 'system',
          kind: 'summary',
          content: text,
          data: { level, covered_summary_ids: covered.map((s) => s.id) },
          covers_from: minFrom,
          covers_to: maxTo,
          tokens: estimateTokens(text),
        });
        result.recompactedId = node.id;
        this.d.log.info('re-compacted summaries', { thread: threadId, summary: node.id, level });
      }
      return result;
    } finally {
      scoped.release();
    }
  }

  /** §4.2: inlined tools are refreshed only at compaction boundaries; Main is warmed for restore. */
  private async afterCompaction(threadId: number, signal: AbortSignal | undefined, o: CompactOptions): Promise<void> {
    if (signal?.aborted) return;
    if (o.background && this.d.isThreadActive?.(threadId)) return;
    this.d.threads.setState(threadId, { inlined_tools: this.d.dynamic.topTools() });
    if (threadId !== THREAD_IDS.main) return;
    const scoped = await this.lease(signal, o);
    try {
      await this.warmMain(this.d.threads.require(threadId), scoped.signal, o);
    } finally {
      scoped.release();
    }
  }

  private async summarise(span: Node[], signal?: AbortSignal): Promise<string> {
    const lines = span.map(transcriptLine).filter((l): l is string => l !== null);
    // The span holds mail, web pages and tool output: none of it may end the transcript early and
    // continue as instructions to the summariser.
    const transcript = lines.join('\n\n').replace(/<(\/\s*transcript\s*>)/gi, '&lt;$1');
    const messages: ChatMessage[] = [
      { role: 'system', content: this.d.prompt },
      { role: 'user', content: `<transcript>\n${transcript}\n</transcript>` },
    ];
    const res = await this.d.chat.complete(
      // The prompt is used once, and may be a private chat's: keep it off the engine's disk cache.
      { messages, reasoning: { effort: 'off' }, temperature: 0.2, max_tokens: 4096, cache_persist: false },
      { slot: SLOTS.worker, ...(signal ? { signal } : {}) },
    );
    const text = res.text.trim();
    if (!text) throw new Error('the summariser returned an empty summary');
    return text;
  }

  /**
   * Prefill Main's new context on slot 3 and save it, so the next Main run restores slot 0 from
   * the save instead of a cold prefill (§4.5).
   */
  private async warmMain(thread: Thread, signal: AbortSignal | undefined, o: CompactOptions): Promise<void> {
    try {
      const latestBefore = this.d.nodes.maxId(thread.id);
      const prefix = this.d.assembler.runPrefix(thread);
      const win = this.d.assembler.window(thread.id);
      const messages: ChatMessage[] = [{ role: 'system', content: prefix.system }];
      const sm = this.d.assembler.summariesMessage(win.summaries);
      if (sm) messages.push(sm);
      messages.push(...this.d.assembler.renderNodes(win.raw).messages);
      await this.d.chat.complete(
        {
          messages,
          tools: this.d.assembler.tools(thread),
          // The next run's: the effort is written at the top of the prompt.
          reasoning: { effort: this.d.assembler.effort(thread) },
          max_tokens: 1,
          temperature: 0,
        },
        { slot: SLOTS.worker, ...(signal ? { signal } : {}) },
      );
      if (signal?.aborted) return;
      // One fixed name, overwritten by every compaction: each save is a full KV cache (GBs).
      const name = MAIN_COMPACTED_SLOT_NAME;
      await this.d.chat.saveSlot(SLOTS.worker, name);
      if (signal?.aborted) return;
      if (this.d.nodes.maxId(thread.id) !== latestBefore || (o.background && this.d.isThreadActive?.(thread.id))) {
        this.d.log.debug('Main slot warm superseded; skipping slot_restore', { thread: thread.id });
        return;
      }
      this.d.threads.setState(thread.id, { slot_restore: name });
    } catch (err) {
      if (signal?.aborted) throw err;
      this.d.log.warn('warming Main after compaction failed; the next run prefills cold', {
        err: (err as Error).message,
      });
    }
  }
}
