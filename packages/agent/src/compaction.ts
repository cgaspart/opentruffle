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
import { byRenderKey, type NodeStore, renderKey } from './nodes.js';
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
}

export interface CompactionResult {
  /** The level-1 summary written (null when there was nothing to compact). */
  summaryId: number | null;
  /** A level-2+ summary written because the summaries grew past the re-compaction threshold. */
  recompactedId: number | null;
}

/** Slot-save name of Main's warmed post-compaction context (§4.5). */
export const MAIN_COMPACTED_SLOT_NAME = 'main-compacted';

export interface CompactOptions {
  /** Slot-3 lease priority (default: background worker). A run compacting inline passes its own. */
  priority?: number;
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

/**
 * LCM compaction (§4.5). When a thread's active context passes the trigger, the oldest raw nodes
 * (about 40K tokens, cut at a turn boundary) are summarised into a `summary` node with
 * `covers_from`/`covers_to`; nothing is deleted. When the active summaries pass 16K tokens they
 * are summarised again into a level-2 summary that covers them. Runs on slot 3 between runs; for
 * Main the next run restores slot 0 from a slot save prefilled with the new context.
 */
export class Compactor {
  private readonly limits: CompactionLimits;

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

  /**
   * The index in `raw` where the summarised span ends (exclusive), or 0 when nothing can be
   * compacted. Cuts only where no tool call is left without its result, never splits one
   * assistant step, and always keeps the newest user turn raw. Prefers turn boundaries (a user
   * message) within the chunk budget.
   */
  cutIndex(raw: Node[]): number {
    const budget = this.limits.compactionChunkTokens;
    const lastUser = raw.findLastIndex((n) => n.role === 'user' && n.kind === 'message');
    if (lastUser <= 0) return 0;
    const openCalls = new Set<string>();
    let tokens = 0;
    let bestTurn = 0;
    let bestSafe = 0;
    let firstSafe = 0;
    for (let j = 1; j <= lastUser; j++) {
      const prev = raw[j - 1]!;
      tokens += nodeTokens(prev);
      if (prev.kind === 'tool_call' && typeof prev.data?.tool_call_id === 'string')
        openCalls.add(prev.data.tool_call_id);
      if (prev.kind === 'tool_result' && typeof prev.data?.tool_call_id === 'string') {
        openCalls.delete(prev.data.tool_call_id);
      }
      const n = raw[j]!;
      const sameStep =
        n.role === 'assistant' &&
        prev.role === 'assistant' &&
        prev.run_id === n.run_id &&
        prev.data?.step === n.data?.step;
      const safe = openCalls.size === 0 && (n.role === 'user' || n.role === 'assistant') && !sameStep;
      if (!safe) continue;
      if (firstSafe === 0) firstSafe = j;
      if (tokens <= budget) {
        bestSafe = j;
        if (n.role === 'user' && n.kind === 'message') bestTurn = j;
      }
    }
    return bestTurn || bestSafe || firstSafe;
  }

  /** Per-thread serialisation: the job and a run's inline compaction never summarise the same span twice. */
  private readonly locks = new Map<number, Promise<unknown>>();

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

  /** Compact a thread once (level 1, then level 2 if the summaries grew too large). */
  async compact(threadId: number, signal?: AbortSignal, o: CompactOptions = {}): Promise<CompactionResult> {
    return this.locked(threadId, async () => {
      const result = await this.compactOnce(threadId, signal, o);
      if (result.summaryId !== null || result.recompactedId !== null) await this.afterCompaction(threadId, signal, o);
      return result;
    });
  }

  /**
   * Compact until the thread is below the trigger (each round summarises one ~40K chunk), at most
   * `maxRounds` rounds, stopping early when a round can make no progress (only the newest turn
   * is left raw). Main is warmed once at the end.
   */
  async compactWhileNeeded(
    threadId: number,
    signal?: AbortSignal,
    o: CompactOptions & { maxRounds?: number } = {},
  ): Promise<CompactionResult[]> {
    return this.locked(threadId, async () => {
      const out: CompactionResult[] = [];
      const max = o.maxRounds ?? 8;
      for (let i = 0; i < max; i++) {
        const thread = this.d.threads.get(threadId);
        if (!thread || !this.needs(thread)) break;
        const r = await this.compactOnce(threadId, signal, o);
        out.push(r);
        if (r.summaryId === null && r.recompactedId === null) break;
      }
      if (out.some((r) => r.summaryId !== null || r.recompactedId !== null)) {
        await this.afterCompaction(threadId, signal, o);
      }
      return out;
    });
  }

  private async lease(signal: AbortSignal | undefined, o: CompactOptions): Promise<SlotLease> {
    const priority = o.priority ?? TRIGGER_PRIORITY.worker;
    return this.d.slots.acquire(SLOTS.worker, {
      priority,
      preemptible: priority <= TRIGGER_PRIORITY.worker,
      ...(signal ? { signal } : {}),
    });
  }

  /** One round; the slot-3 lease is held per round so urgent slot-3 work can run in between. */
  private async compactOnce(
    threadId: number,
    signal: AbortSignal | undefined,
    o: CompactOptions,
  ): Promise<CompactionResult> {
    this.d.threads.require(threadId);
    const lease = await this.lease(signal, o);
    try {
      const result: CompactionResult = { summaryId: null, recompactedId: null };
      const win = this.d.assembler.window(threadId);
      const cut = this.cutIndex(win.raw);
      if (cut > 0) {
        const span = win.raw.slice(0, cut);
        const last = span.reduce((a, b) => (renderKey(b) > renderKey(a) ? b : a));
        const first = span.reduce((a, b) => (b.id < a.id ? b : a));
        const text = await this.summarise(span, signal);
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
        const covered = [...after.summaries].sort(byRenderKey);
        const text = await this.summarise(covered, signal);
        const level = Math.max(...covered.map((s) => Number(s.data?.level ?? 1))) + 1;
        const node = this.d.nodes.insert(threadId, {
          role: 'system',
          kind: 'summary',
          content: text,
          data: { level, covered_summary_ids: covered.map((s) => s.id) },
          covers_from: Math.min(...covered.map((s) => s.covers_from ?? s.id)),
          covers_to: covered.reduce((a, b) => ((b.covers_to ?? 0) > (a.covers_to ?? 0) ? b : a)).covers_to,
          tokens: estimateTokens(text),
        });
        result.recompactedId = node.id;
        this.d.log.info('re-compacted summaries', { thread: threadId, summary: node.id, level });
      }
      return result;
    } finally {
      lease.release();
    }
  }

  /** §4.2: inlined tools are refreshed only at compaction boundaries; Main is warmed for restore. */
  private async afterCompaction(threadId: number, signal: AbortSignal | undefined, o: CompactOptions): Promise<void> {
    this.d.threads.setState(threadId, { inlined_tools: this.d.dynamic.topTools() });
    if (threadId !== THREAD_IDS.main) return;
    const lease = await this.lease(signal, o);
    try {
      await this.warmMain(this.d.threads.require(threadId), signal);
    } finally {
      lease.release();
    }
  }

  private async summarise(span: Node[], signal?: AbortSignal): Promise<string> {
    const lines = span.map(transcriptLine).filter((l): l is string => l !== null);
    const messages: ChatMessage[] = [
      { role: 'system', content: this.d.prompt },
      { role: 'user', content: `<transcript>\n${lines.join('\n\n')}\n</transcript>` },
    ];
    const res = await this.d.chat.complete(
      { messages, reasoning: { effort: 'off' }, temperature: 0.2, max_tokens: 4096 },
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
  private async warmMain(thread: Thread, signal?: AbortSignal): Promise<void> {
    try {
      const win = this.d.assembler.window(thread.id);
      const prefix = this.d.assembler.prefix(thread, win);
      const messages: ChatMessage[] = [{ role: 'system', content: prefix.system }];
      const sm = this.d.assembler.summariesMessage(win.summaries);
      if (sm) messages.push(sm);
      messages.push(...this.d.assembler.renderNodes(win.raw).messages);
      await this.d.chat.complete(
        { messages, tools: this.d.assembler.tools(thread), max_tokens: 1, temperature: 0 },
        { slot: SLOTS.worker, ...(signal ? { signal } : {}) },
      );
      // One fixed name, overwritten by every compaction: each save is a full KV cache (GBs).
      const name = MAIN_COMPACTED_SLOT_NAME;
      await this.d.chat.saveSlot(SLOTS.worker, name);
      this.d.threads.setState(thread.id, { slot_restore: name });
    } catch (err) {
      if (signal?.aborted) throw err;
      this.d.log.warn('warming Main after compaction failed; the next run prefills cold', {
        err: (err as Error).message,
      });
    }
  }
}
