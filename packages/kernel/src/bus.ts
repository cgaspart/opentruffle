import {
  type BusEvent,
  type Clock,
  EVENT_PAYLOADS,
  type EventBus,
  type EventPayloadInput,
  type EventType,
  isPersistedEmit,
  type Logger,
  type SqlDb,
} from '@opentruffle/shared';
import { systemClock } from './clock.js';
import { nullLogger } from './log.js';

export interface EventBusOptions {
  /** Persist to the `events` table and replay from it. Without a db, replay uses an in-memory ring. */
  db?: SqlDb;
  clock?: Clock;
  log?: Logger;
  /** Validate (and normalise) payloads against shared/events.ts (default true). */
  validate?: boolean;
  /** Max events returned by one replay() (default 5000). */
  replayLimit?: number;
  /** Ring size when running without a db (default 5000). */
  memoryRing?: number;
}

export interface EventBusControl extends EventBus {
  /** Seq of the latest persisted event: the replay cursor (ephemeral events reuse it). */
  lastSeq(): number;
  /** Delete persisted events older than `beforeTs`; returns rows removed. */
  prune(beforeTs: number): number;
  /** Number of listeners (diagnostics). */
  listenerCount(): number;
}

type Listener = (e: BusEvent) => void;

/**
 * In-process event bus. Persisted events get a strictly increasing seq and go to
 * `events(seq, ts, type, payload)` so SSE clients can replay with Last-Event-ID (§3.4).
 * Ephemeral events (EPHEMERAL_EVENTS, or `persist:false`) are never persisted and do not advance
 * the seq: they carry the seq of the latest persisted event and `ephemeral: true` (the seq
 * semantics in shared/events.ts). That keeps the counter derivable
 * from MAX(events.seq) after a restart, so an SSE `id:` taken from any event never runs ahead
 * of what replay() can serve.
 */
export function createEventBus(o: EventBusOptions = {}): EventBusControl {
  const clock = o.clock ?? systemClock;
  const log = o.log ?? nullLogger;
  const validate = o.validate ?? true;
  const replayLimit = o.replayLimit ?? 5000;
  const ringSize = o.memoryRing ?? 5000;
  const listeners = new Map<EventType | '*', Set<Listener>>();
  const ring: BusEvent[] = [];
  const db = o.db;

  let seq = db ? ((db.prepare<{ m: number | null }>('SELECT MAX(seq) AS m FROM events').get()?.m ?? 0) as number) : 0;
  const insert = db?.prepare('INSERT INTO events(seq, ts, type, payload) VALUES (?, ?, ?, ?)');
  const select = db?.prepare<{ seq: number; ts: number; type: EventType; payload: string }>(
    'SELECT seq, ts, type, payload FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?',
  );

  const deliver = (set: Set<Listener> | undefined, e: BusEvent) => {
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(e);
      } catch (err) {
        log.error('event listener threw', { type: e.type, seq: e.seq, err });
      }
    }
  };

  const bus: EventBusControl = {
    emit<T extends EventType>(type: T, payload: EventPayloadInput<T>, opts?: { persist?: boolean }): number {
      const schema = EVENT_PAYLOADS[type];
      if (!schema) throw new Error(`unknown event type: ${type}`);
      const value = validate ? schema.parse(payload) : payload;
      const persist = isPersistedEmit(type, opts);
      const e = (
        persist
          ? { seq: seq + 1, ts: clock.now(), type, payload: value }
          : { seq, ts: clock.now(), type, payload: value, ephemeral: true }
      ) as BusEvent;
      if (persist) {
        if (insert) insert.run(e.seq, e.ts, e.type, JSON.stringify(e.payload));
        else {
          ring.push(e);
          if (ring.length > ringSize) ring.splice(0, ring.length - ringSize);
        }
        seq = e.seq;
      }
      deliver(listeners.get(type), e);
      deliver(listeners.get('*'), e);
      return e.seq;
    },
    on<T extends EventType>(type: T | '*', fn: (e: BusEvent<T>) => void): () => void {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      const l = fn as unknown as Listener;
      set.add(l);
      return () => {
        set.delete(l);
      };
    },
    replay(sinceSeq: number): BusEvent[] {
      if (!select) return ring.filter((e) => e.seq > sinceSeq).slice(0, replayLimit);
      return select
        .all(sinceSeq, replayLimit)
        .map((r) => ({ seq: r.seq, ts: r.ts, type: r.type, payload: JSON.parse(r.payload) }) as BusEvent);
    },
    lastSeq: () => seq,
    prune(beforeTs: number): number {
      if (!db) {
        const before = ring.length;
        for (let i = ring.length - 1; i >= 0; i--) if (ring[i]!.ts < beforeTs) ring.splice(i, 1);
        return before - ring.length;
      }
      // Always keep the newest row so seq stays monotonic across restarts.
      return db.prepare('DELETE FROM events WHERE ts < ? AND seq < (SELECT MAX(seq) FROM events)').run(beforeTs)
        .changes;
    },
    listenerCount: () => [...listeners.values()].reduce((n, s) => n + s.size, 0),
  };
  return bus;
}
