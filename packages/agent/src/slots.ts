import {
  type ChatEngine,
  type Logger,
  type RunTrigger,
  SLOTS,
  type SlotId,
  THREAD_IDS,
  type Thread,
  type ThreadKind,
} from '@opentruffle/shared';
import { errorMessage } from './util.js';

/** Engine slot per thread kind (§2.4, §4.1); `threads.slot_hint` overrides. */
const KIND_SLOT: Record<ThreadKind, SlotId> = {
  main: SLOTS.main,
  bulletin: SLOTS.bulletin,
  side: SLOTS.side,
  card: SLOTS.side,
  meeting: SLOTS.side,
  private: SLOTS.side,
  automation: SLOTS.worker,
  system: SLOTS.worker,
};

export function slotForThread(t: Pick<Thread, 'kind' | 'slot_hint'>): SlotId {
  return t.slot_hint ?? KIND_SLOT[t.kind];
}

/** Scheduling priority per trigger: a waiting run with a higher priority gets the slot first. */
export const TRIGGER_PRIORITY: Record<RunTrigger, number> = {
  user: 100,
  api: 90,
  card: 85,
  proactive: 60,
  schedule: 50,
  worker: 20,
  dream: 10,
};

/** Background work that a higher-priority run may preempt (it is retried, §4.1). */
export const PREEMPTIBLE_TRIGGERS: readonly RunTrigger[] = ['worker', 'dream'];

export interface SlotLease {
  readonly slot: SlotId;
  release(): void;
}

interface Holder {
  id: number;
  priority: number;
  preemptible: boolean;
  preempt?: () => void;
  /** Who holds the lease (a run id), so work on behalf of that run can reuse it. */
  owner?: string;
}

interface Waiter extends Holder {
  seq: number;
  grant(lease: SlotLease): void;
  fail(err: unknown): void;
  cleanup?: () => void;
}

export class SlotAbortedError extends Error {
  override name = 'SlotAbortedError';
}

/**
 * Exclusive leases over the four engine slots (§2.4): one request sequence per slot at a time,
 * waiting requests ordered by priority then arrival. A waiting request with a higher priority
 * preempts a preemptible holder (worker/dream on slot 3). Slot 2 is shared by side, card and
 * meeting threads: when its thread changes, the outgoing thread's KV cache is saved and the
 * incoming one's restored (LRU over a fixed pool of save names), so switching back does not
 * re-prefill and the engine never accumulates more than `maxSaved` save files.
 */
export class SlotManager {
  private readonly holders = new Map<SlotId, Holder>();
  private readonly queues = new Map<SlotId, Waiter[]>();
  private seq = 0;
  /** Thread currently resident in the shared slot. */
  private resident: number | null = null;
  /** Saved thread caches of the shared slot, least recently used first. */
  private readonly saved: number[] = [];
  /**
   * Slot-save file name per thread. Names come from a fixed pool of `maxSaved` (`side-<k>`) and
   * are reused when a thread is evicted, so the engine's slot-save directory holds at most
   * `maxSaved` files for the shared slot (each is a full KV cache, several GB at long contexts).
   */
  private readonly names = new Map<number, string>();
  private readonly freeNames: string[] = [];
  private nameCount = 0;

  constructor(
    private readonly chat: ChatEngine,
    private readonly log: Logger,
    private readonly maxSaved = 16,
  ) {}

  busy(slot: SlotId): boolean {
    return this.holders.has(slot);
  }

  /** The owner tag of the slot's current lease holder, if it gave one. */
  heldBy(slot: SlotId): string | undefined {
    return this.holders.get(slot)?.owner;
  }

  acquire(
    slot: SlotId,
    o: { priority: number; preemptible: boolean; signal?: AbortSignal; preempt?: () => void; owner?: string },
  ): Promise<SlotLease> {
    if (o.signal?.aborted) return Promise.reject(new SlotAbortedError('aborted while waiting for a slot'));
    const id = ++this.seq;
    return new Promise<SlotLease>((resolve, reject) => {
      const waiter: Waiter = {
        id,
        seq: id,
        priority: o.priority,
        preemptible: o.preemptible,
        ...(o.preempt ? { preempt: o.preempt } : {}),
        ...(o.owner !== undefined ? { owner: o.owner } : {}),
        grant: resolve,
        fail: reject,
      };
      const q = this.queues.get(slot) ?? [];
      q.push(waiter);
      q.sort((a, b) => b.priority - a.priority || a.seq - b.seq);
      this.queues.set(slot, q);
      const onAbort = () => {
        const list = this.queues.get(slot) ?? [];
        const i = list.indexOf(waiter);
        if (i >= 0) {
          list.splice(i, 1);
          reject(new SlotAbortedError('aborted while waiting for a slot'));
        }
      };
      if (o.signal) {
        o.signal.addEventListener('abort', onAbort, { once: true });
        waiter.cleanup = () => o.signal?.removeEventListener('abort', onAbort);
      }
      const holder = this.holders.get(slot);
      if (holder?.preemptible && holder.priority < o.priority && holder.preempt) {
        this.log.info('preempting background work on slot', { slot, priority: o.priority });
        holder.preempt();
      }
      this.pump(slot);
    });
  }

  private pump(slot: SlotId): void {
    if (this.holders.has(slot)) return;
    const q = this.queues.get(slot);
    const next = q?.shift();
    if (!next) return;
    next.cleanup?.();
    this.holders.set(slot, next);
    let released = false;
    next.grant({
      slot,
      release: () => {
        if (released) return;
        released = true;
        if (this.holders.get(slot) === next) this.holders.delete(slot);
        this.pump(slot);
      },
    });
  }

  /**
   * Make `threadId`'s KV cache resident in the shared slot (save the previous resident, restore
   * this thread's save if one exists). Failures only cost a cold prefill, so they are logged.
   */
  async prepareShared(slot: SlotId, threadId: number): Promise<void> {
    if (slot !== SLOTS.side || this.resident === threadId) return;
    const prev = this.resident;
    // A slot save is a file: the private chat's cache is dropped instead.
    if (prev !== null && prev !== THREAD_IDS.private) {
      const name = this.nameFor(prev);
      try {
        await this.chat.saveSlot(slot, name);
        this.touch(prev);
      } catch (err) {
        this.log.warn('slot save failed', { slot, thread: prev, err: errorMessage(err) });
        this.drop(prev);
      }
    }
    const name = this.names.get(threadId);
    if (name !== undefined && this.saved.includes(threadId)) {
      try {
        const restored = await this.chat.restoreSlot(slot, name);
        if (restored) this.touch(threadId);
        else this.drop(threadId);
      } catch (err) {
        this.log.warn('slot restore failed', { slot, thread: threadId, err: errorMessage(err) });
        this.drop(threadId);
      }
    }
    this.resident = threadId;
  }

  /** The thread's save name, allocated from the pool (evicting the least recently used save). */
  private nameFor(threadId: number): string {
    const have = this.names.get(threadId);
    if (have !== undefined) return have;
    let name = this.freeNames.pop();
    if (name === undefined && this.nameCount < this.maxSaved) name = `side-${this.nameCount++}`;
    if (name === undefined) {
      const victim = this.saved.find((t) => t !== this.resident) ?? this.saved[0];
      if (victim === undefined) {
        // Every pooled name belongs to a thread without a save (failed saves): reuse the oldest.
        const [oldest, n] = this.names.entries().next().value as [number, string];
        this.names.delete(oldest);
        name = n;
      } else {
        name = this.names.get(victim)!;
        this.drop(victim, false);
      }
    }
    this.names.set(threadId, name);
    return name;
  }

  private touch(threadId: number): void {
    const i = this.saved.indexOf(threadId);
    if (i >= 0) this.saved.splice(i, 1);
    this.saved.push(threadId);
  }

  /** Forget a thread's save; its pooled name is freed (or handed over when `free` is false). */
  private drop(threadId: number, free = true): void {
    const i = this.saved.indexOf(threadId);
    if (i >= 0) this.saved.splice(i, 1);
    const name = this.names.get(threadId);
    this.names.delete(threadId);
    if (free && name !== undefined) this.freeNames.push(name);
  }

  /** Forget a thread (hard reset): its saved cache must not be restored. */
  forget(threadId: number): void {
    this.drop(threadId);
    if (this.resident === threadId) this.resident = null;
  }
}

/** Priority of background `ChatEngine` worker-slot callers (below compaction/reviewer/schedules). */
export const BACKGROUND_WORKER_PRIORITY = TRIGGER_PRIORITY.worker - 5;

/**
 * Wrap a `ChatEngine` so calls targeting `SLOTS.worker` acquire a `SlotManager` lease instead of
 * racing compaction (`warmMain` + `saveSlot`), reviewer, automation runs or long jobs on slot 3.
 * Preempted `complete()` calls release the lease, wait for slot 3 and retry unless the caller's
 * own signal aborted.
 */
export function serializeWorkerChat(
  engine: ChatEngine,
  slots: () => SlotManager | undefined,
  o: { priority?: number } = {},
): ChatEngine {
  const priority = o.priority ?? BACKGROUND_WORKER_PRIORITY;
  return {
    async *chat(req, opts) {
      const mgr = opts?.slot === SLOTS.worker ? slots() : undefined;
      if (!mgr) return yield* engine.chat(req, opts);
      const ac = new AbortController();
      const lease = await mgr.acquire(SLOTS.worker, {
        priority,
        preemptible: true,
        ...(opts?.signal ? { signal: opts.signal } : {}),
        preempt: () => ac.abort(new SlotAbortedError('preempted on worker slot')),
      });
      try {
        const signal = opts?.signal ? AbortSignal.any([opts.signal, ac.signal]) : ac.signal;
        yield* engine.chat(req, { ...opts, signal });
      } finally {
        lease.release();
      }
    },
    async complete(req, opts) {
      const mgr = opts?.slot === SLOTS.worker ? slots() : undefined;
      if (!mgr) return engine.complete(req, opts);
      for (;;) {
        opts?.signal?.throwIfAborted();
        const ac = new AbortController();
        const lease = await mgr.acquire(SLOTS.worker, {
          priority,
          preemptible: true,
          ...(opts?.signal ? { signal: opts.signal } : {}),
          preempt: () => ac.abort(new SlotAbortedError('preempted on worker slot')),
        });
        try {
          const signal = opts?.signal ? AbortSignal.any([opts.signal, ac.signal]) : ac.signal;
          return await engine.complete(req, { ...opts, signal });
        } catch (err) {
          if (!ac.signal.aborted || opts?.signal?.aborted) throw err;
        } finally {
          lease.release();
        }
      }
    },
    saveSlot: (slot, name) => engine.saveSlot(slot, name),
    restoreSlot: (slot, name) => engine.restoreSlot(slot, name),
    setAdapterScales: (scales) => engine.setAdapterScales(scales),
    health: () => engine.health(),
  };
}
