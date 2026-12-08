import type { BusEvent, Thread } from '@opentruffle/shared';
import { describe, expect, it, vi } from 'vitest';
import { createEventBus, createFakeClock, createMemoryLogger } from '../src/index.js';
import { testDb } from './helpers.js';

const thread: Thread = {
  id: 0,
  kind: 'main',
  title: 'Main',
  parent_thread_id: null,
  parent_node_id: null,
  card_id: null,
  hidden: false,
  last_read_node_id: null,
  latest_node_id: null,
  unread_count: 0,
  slot_hint: 0,
  created_at: 0,
  updated_at: 0,
};

const delta = (d: string) => ({ node_id: 1, run_id: 'r1', channel: 'text' as const, delta: d });

describe('EventBus', () => {
  it('delivers to typed and wildcard listeners with increasing seq', () => {
    const clock = createFakeClock(1000);
    const bus = createEventBus({ db: testDb(), clock });
    const typed: BusEvent<'thread.updated'>[] = [];
    const all: BusEvent[] = [];
    bus.on('thread.updated', (e) => typed.push(e));
    bus.on('*', (e) => all.push(e));
    const s1 = bus.emit('thread.updated', { thread });
    const s2 = bus.emit('map.updated', { view: 'all', epoch: 3, full: true });
    expect(s2).toBe(s1 + 1);
    expect(typed).toHaveLength(1);
    expect(typed[0]).toMatchObject({ seq: s1, ts: 1000, type: 'thread.updated', payload: { thread } });
    expect(all.map((e) => e.type)).toEqual(['thread.updated', 'map.updated']);
  });

  it('unsubscribes', () => {
    const bus = createEventBus();
    const fn = vi.fn();
    const off = bus.on('map.updated', fn);
    bus.emit('map.updated', { view: 'now', epoch: 1, full: false });
    off();
    bus.emit('map.updated', { view: 'now', epoch: 2, full: false });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(bus.listenerCount()).toBe(0);
  });

  it('persists events and replays those after a seq', () => {
    const db = testDb();
    const bus = createEventBus({ db, clock: createFakeClock(5) });
    const a = bus.emit('map.updated', { view: 'all', epoch: 1, full: true });
    const b = bus.emit('card.removed', { id: 'c1', reason: 'dismissed' });
    const c = bus.emit('notification', { title: 't', body: 'b', urgency: 'normal' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM events').get()).toEqual({ n: 3 });
    const replayed = bus.replay(a);
    expect(replayed.map((e) => e.seq)).toEqual([b, c]);
    expect(replayed[0]).toEqual({ seq: b, ts: 5, type: 'card.removed', payload: { id: 'c1', reason: 'dismissed' } });
    expect(bus.replay(c)).toEqual([]);
  });

  it('never persists node.delta; it carries the latest persisted seq', () => {
    const db = testDb();
    const bus = createEventBus({ db });
    const seen: number[] = [];
    bus.on('node.delta', (e) => seen.push(e.seq));
    const s1 = bus.emit('node.delta', delta('Hel'));
    const s2 = bus.emit('map.updated', { view: 'all', epoch: 1, full: true });
    const s3 = bus.emit('node.delta', delta('lo'));
    const s4 = bus.emit('map.updated', { view: 'all', epoch: 2, full: true });
    expect([s1, s2, s3, s4]).toEqual([0, 1, 1, 2]);
    expect(seen).toEqual([0, 1]);
    expect(bus.lastSeq()).toBe(2);
    expect(bus.replay(0).map((e) => e.type)).toEqual(['map.updated', 'map.updated']);
    // A client whose Last-Event-ID came from the delta still gets the next persisted event.
    expect(bus.replay(s3).map((e) => e.seq)).toEqual([s4]);
  });

  it('does not skip persisted events after a restart when the client last saw a delta', () => {
    const db = testDb();
    const first = createEventBus({ db });
    first.emit('map.updated', { view: 'all', epoch: 1, full: true });
    let lastDeltaSeq = 0;
    for (let i = 0; i < 5; i++) lastDeltaSeq = first.emit('node.delta', delta(`t${i}`));
    const second = createEventBus({ db });
    const next = second.emit('run.status', { run_id: 'r1', thread_id: 0, trigger: 'user', status: 'ok' });
    expect(next).toBeGreaterThan(lastDeltaSeq);
    expect(second.replay(lastDeltaSeq).map((e) => e.seq)).toEqual([next]);
  });

  it('honours persist:false for any type; EPHEMERAL_EVENTS types are never persisted', () => {
    const bus = createEventBus({ db: testDb() });
    const seen: { type: string; seq: number; ephemeral?: true }[] = [];
    bus.on('*', (e) => seen.push({ type: e.type, seq: e.seq, ...(e.ephemeral ? { ephemeral: e.ephemeral } : {}) }));
    bus.emit('map.updated', { view: 'all', epoch: 1, full: true }, { persist: false });
    bus.emit('node.delta', delta('x'), { persist: true });
    const s = bus.emit('map.updated', { view: 'all', epoch: 2, full: true });
    bus.emit('ambient.state', { state: 'thinking' });
    expect(bus.replay(0).map((e) => e.type)).toEqual(['map.updated']);
    expect(seen).toEqual([
      { type: 'map.updated', seq: 0, ephemeral: true },
      { type: 'node.delta', seq: 0, ephemeral: true },
      { type: 'map.updated', seq: s },
      { type: 'ambient.state', seq: s, ephemeral: true },
    ]);
  });

  it('resumes seq from the events table after a restart', () => {
    const db = testDb();
    const first = createEventBus({ db });
    first.emit('map.updated', { view: 'all', epoch: 1, full: true });
    const last = first.emit('map.updated', { view: 'all', epoch: 2, full: true });
    const second = createEventBus({ db });
    expect(second.lastSeq()).toBe(last);
    expect(second.emit('map.updated', { view: 'all', epoch: 3, full: true })).toBe(last + 1);
    expect(second.replay(0)).toHaveLength(3);
  });

  it('validates payloads against shared/events.ts', () => {
    const bus = createEventBus();
    expect(() =>
      // @ts-expect-error — invalid channel
      bus.emit('node.delta', { node_id: 1, run_id: 'r', channel: 'audio', delta: 'x' }),
    ).toThrow();
    // @ts-expect-error — unknown type
    expect(() => bus.emit('nope', {})).toThrow(/unknown event type/);
    expect(bus.lastSeq()).toBe(0);
  });

  it('isolates listener errors', () => {
    const { log, records } = createMemoryLogger();
    const bus = createEventBus({ log });
    const ok = vi.fn();
    bus.on('map.updated', () => {
      throw new Error('boom');
    });
    bus.on('map.updated', ok);
    bus.emit('map.updated', { view: 'all', epoch: 1, full: true });
    expect(ok).toHaveBeenCalledOnce();
    expect(records.some((r) => r.level === 'error' && r.msg === 'event listener threw')).toBe(true);
  });

  it('replays from an in-memory ring when no db is given', () => {
    const bus = createEventBus({ memoryRing: 2 });
    bus.emit('map.updated', { view: 'all', epoch: 1, full: true });
    bus.emit('map.updated', { view: 'all', epoch: 2, full: true });
    bus.emit('map.updated', { view: 'all', epoch: 3, full: true });
    expect(bus.replay(0).map((e) => e.seq)).toEqual([2, 3]);
  });

  it('prunes old events but keeps the newest so seq stays monotonic', () => {
    const db = testDb();
    const clock = createFakeClock(0);
    const bus = createEventBus({ db, clock });
    bus.emit('map.updated', { view: 'all', epoch: 1, full: true });
    clock.advance(10);
    const last = bus.emit('map.updated', { view: 'all', epoch: 2, full: true });
    expect(bus.prune(1_000_000)).toBe(1);
    expect(createEventBus({ db }).lastSeq()).toBe(last);
  });
});
