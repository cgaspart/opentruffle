import { createEventBus, type EventBusControl } from '@opentruffle/kernel';
import type { BusEvent, EventType } from '@opentruffle/shared';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import type { AuthEnv } from '../src/auth/index.js';
import { eventStream, replayCursor, sseFrame, sseRoutes } from '../src/sse.js';

interface Frame {
  id: number;
  event: string;
  data: unknown;
}

function parse(text: string): Frame[] {
  const out: Frame[] = [];
  for (const block of text.split('\n\n')) {
    const f: Partial<Frame> = {};
    for (const line of block.split('\n')) {
      if (line.startsWith('id: ')) f.id = Number(line.slice(4));
      else if (line.startsWith('event: ')) f.event = line.slice(7);
      else if (line.startsWith('data: ')) f.data = JSON.parse(line.slice(6));
    }
    if (f.event) out.push(f as Frame);
  }
  return out;
}

/** Run `act` against an open stream, then close it and return every frame it carried. */
async function collect(
  bus: EventBusControl,
  o: { cursor: number | null; types?: ReadonlySet<EventType> },
  act: () => void = () => {},
): Promise<{ frames: Frame[]; text: string }> {
  const ctrl = new AbortController();
  const stream = eventStream(bus, { ...o, signal: ctrl.signal, heartbeatMs: 60_000, retryMs: 1500 });
  act();
  ctrl.abort();
  const text = await new Response(stream).text();
  return { frames: parse(text), text };
}

const memory = (id: string) => ({ entity: 'memory', op: 'create', id }) as const;

describe('SSE frames and cursors', () => {
  it('formats a frame with the seq as id', () => {
    const e = { seq: 7, ts: 1, type: 'memory.changed', payload: memory('m') } as BusEvent;
    expect(sseFrame(e)).toBe('id: 7\nevent: memory.changed\ndata: {"entity":"memory","op":"create","id":"m"}\n\n');
  });

  it('prefers Last-Event-ID over ?since and ignores junk', () => {
    expect(replayCursor('12', 3)).toBe(12);
    expect(replayCursor(' 0 ', undefined)).toBe(0);
    expect(replayCursor(undefined, 3)).toBe(3);
    expect(replayCursor('abc', 4)).toBe(4);
    expect(replayCursor('-1', undefined)).toBeNull();
    expect(replayCursor(undefined, undefined)).toBeNull();
  });
});

describe('eventStream', () => {
  it('starts with a retry hint and streams live events without a cursor', async () => {
    const bus = createEventBus();
    bus.emit('memory.changed', memory('before'));
    const { frames, text } = await collect(bus, { cursor: null }, () => {
      bus.emit('memory.changed', memory('live'));
    });
    expect(text.startsWith('retry: 1500\n\n')).toBe(true);
    expect(frames.map((f) => (f.data as { id: string }).id)).toEqual(['live']);
  });

  it('replays every page after the cursor, then goes live', async () => {
    const bus = createEventBus({ replayLimit: 2 });
    for (let i = 1; i <= 7; i++) bus.emit('memory.changed', memory(`m${i}`));
    const { frames } = await collect(bus, { cursor: 2 }, () => {
      bus.emit('memory.changed', memory('m8'));
    });
    expect(frames.map((f) => f.id)).toEqual([3, 4, 5, 6, 7, 8]);
  });

  it('forwards ephemeral deltas carrying the latest persisted seq', async () => {
    const bus = createEventBus();
    bus.emit('memory.changed', memory('m1'));
    const { frames } = await collect(bus, { cursor: 0 }, () => {
      bus.emit('node.delta', { node_id: 1, run_id: 'r', channel: 'text', delta: 'Hel' });
      bus.emit('node.delta', { node_id: 1, run_id: 'r', channel: 'text', delta: 'lo' });
      bus.emit('memory.changed', memory('m2'));
    });
    expect(frames.map((f) => [f.id, f.event])).toEqual([
      [1, 'memory.changed'],
      [1, 'node.delta'],
      [1, 'node.delta'],
      [2, 'memory.changed'],
    ]);
  });

  it('keeps a persisted event that arrives after an unpersisted one emitted re-entrantly with its seq', async () => {
    // A listener on memory.changed emits an unpersisted event; the '*' listeners see it first,
    // carrying the seq of the memory.changed event they have not been handed yet.
    const bus = createEventBus();
    bus.on('memory.changed', () => {
      bus.emit('ambient.state', { state: 'attention' }, { persist: false });
    });
    const { frames } = await collect(bus, { cursor: 0 }, () => {
      bus.emit('memory.changed', memory('m1'));
    });
    expect(frames.map((f) => [f.id, f.event])).toEqual([
      [1, 'ambient.state'],
      [1, 'memory.changed'],
    ]);
  });

  it('drops only the exact duplicates where replay and the live buffer overlap', async () => {
    const real = createEventBus();
    real.emit('memory.changed', memory('m1'));
    let first = true;
    // Events emitted while the replay is running land in the live buffer and in the store.
    const bus: EventBusControl = {
      ...real,
      replay(since) {
        if (first) {
          first = false;
          real.emit('memory.changed', memory('m2'));
          real.emit('node.delta', { node_id: 9, run_id: 'r', channel: 'text', delta: 'x' });
        }
        return real.replay(since);
      },
    };
    const { frames } = await collect(bus, { cursor: 0 }, () => {
      real.emit('memory.changed', memory('m3'));
    });
    expect(frames.map((f) => [f.id, f.event])).toEqual([
      [1, 'memory.changed'],
      [2, 'memory.changed'],
      [2, 'node.delta'],
      [3, 'memory.changed'],
    ]);
  });

  it('filters by type', async () => {
    const bus = createEventBus();
    const { frames } = await collect(bus, { cursor: 0, types: new Set<EventType>(['card.upserted']) }, () => {
      bus.emit('memory.changed', memory('m1'));
    });
    expect(frames).toEqual([]);
  });

  it('cuts off a client whose replay-time buffer overflows', async () => {
    const real = createEventBus();
    let calls = 0;
    const bus: EventBusControl = {
      ...real,
      replay(since) {
        calls++;
        for (let i = 0; i < 5; i++) real.emit('memory.changed', memory(`b${i}`));
        return real.replay(since);
      },
    };
    const stream = eventStream(bus, { cursor: 0, maxBuffered: 3, heartbeatMs: 60_000 });
    const text = await new Response(stream).text();
    expect(text).toBe('retry: 3000\n\n');
    expect(calls).toBe(1);
  });

  it('cuts off a client that stops reading once its live queue passes the byte limit', async () => {
    const bus = createEventBus();
    for (let i = 0; i < 20; i++) bus.emit('memory.changed', memory(`old-${'x'.repeat(500)}-${i}`));
    // A big replay is queued at once and does not count against the live limit.
    const stream = eventStream(bus, { cursor: 0, maxQueuedBytes: 8_000, heartbeatMs: 60_000 });
    const big = 'y'.repeat(1000);
    for (let i = 0; i < 100; i++) bus.emit('memory.changed', memory(`live-${big}-${i}`));
    // Nobody read anything: the stream has been closed instead of queueing all 100 live frames.
    const frames = parse(await new Response(stream).text());
    const live = frames.filter((f) => (f.data as { id: string }).id.startsWith('live-'));
    expect(frames.filter((f) => (f.data as { id: string }).id.startsWith('old-'))).toHaveLength(20);
    expect(live.length).toBeGreaterThan(3);
    expect(live.length).toBeLessThan(15);
    // Further events after the cut-off are dropped quietly.
    expect(() => bus.emit('memory.changed', memory('after'))).not.toThrow();
  });

  it('keeps a client that reads, however much flows through', async () => {
    const bus = createEventBus();
    const ctrl = new AbortController();
    const stream = eventStream(bus, { cursor: null, maxQueuedBytes: 8_000, heartbeatMs: 60_000, signal: ctrl.signal });
    const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
    let text = '';
    const big = 'z'.repeat(1000);
    for (let i = 0; i < 50; i++) {
      bus.emit('memory.changed', memory(`m-${big}-${i}`));
      const { value } = await reader.read();
      text += value ?? '';
    }
    ctrl.abort();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += value;
    }
    expect(parse(text)).toHaveLength(50);
  });
});

describe('GET /events', () => {
  it('serves text/event-stream and resumes from Last-Event-ID', async () => {
    const bus = createEventBus();
    for (let i = 1; i <= 3; i++) bus.emit('memory.changed', memory(`m${i}`));
    const app = new Hono<AuthEnv>().route('/', sseRoutes({ bus, heartbeatMs: 60_000 }));
    const ctrl = new AbortController();
    const res = await app.request('/events', { headers: { 'last-event-id': '1' }, signal: ctrl.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('cache-control')).toContain('no-store');
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = '';
    while (parse(text).length < 2) {
      const { value, done } = await reader.read();
      if (done) break;
      text += value;
    }
    ctrl.abort();
    await reader.cancel();
    expect(parse(text).map((f) => f.id)).toEqual([2, 3]);
  });

  it('signals cursor reset when Last-Event-ID is ahead of the bus seq', async () => {
    const bus = createEventBus();
    bus.emit('memory.changed', memory('m1'));
    const app = new Hono<AuthEnv>().route('/', sseRoutes({ bus, heartbeatMs: 60_000 }));
    const ctrl = new AbortController();
    const res = await app.request('/events', { headers: { 'last-event-id': '500' }, signal: ctrl.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-events-cursor-reset')).toBe('1');
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    bus.emit('memory.changed', memory('m2'));
    let text = '';
    while (parse(text).length < 1) {
      const { value, done } = await reader.read();
      if (done) break;
      text += value;
    }
    ctrl.abort();
    await reader.cancel();
    expect(parse(text).map((f) => f.id)).toEqual([2]);
  });
});
