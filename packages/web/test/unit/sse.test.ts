import { describe, expect, it, vi } from 'vitest';
import { createEventStream, EventHub, type SseMessage, SseParser } from '../../src/lib/sse.ts';
import { node } from './helpers.ts';

describe('SseParser', () => {
  const collect = (chunks: string[]) => {
    const out: SseMessage[] = [];
    const p = new SseParser((m) => out.push(m));
    for (const c of chunks) p.push(c);
    return out;
  };

  it('parses id, event and multi-line data across chunk boundaries', () => {
    const out = collect(['id: 4\nevent: node.cre', 'ated\ndata: {"a":\ndata: 1}\n', '\n']);
    expect(out).toEqual([{ id: '4', event: 'node.created', data: '{"a":\n1}' }]);
  });

  it('handles CRLF split between chunks, comments and the default event name', () => {
    const out = collect([': ping\r\n\r\ndata: x\r', '\n\r\n']);
    expect(out).toEqual([{ id: null, event: 'message', data: 'x' }]);
  });

  it('keeps the last id for following events and reports retry', () => {
    const out = collect(['retry: 300\n\n', 'id: 7\nevent: a\ndata: 1\n\nevent: b\ndata: 2\n\n']);
    expect(out[0]).toMatchObject({ event: '__retry', retry: 300 });
    expect(out[1]).toMatchObject({ id: '7', event: 'a' });
    expect(out[2]).toMatchObject({ id: '7', event: 'b' });
  });

  it('drops an unterminated event at end of stream', () => {
    const out: SseMessage[] = [];
    const p = new SseParser((m) => out.push(m));
    p.push('event: a\ndata: 1\n');
    p.end();
    p.push('\n');
    expect(out).toEqual([]);
  });
});

describe('EventHub', () => {
  it('delivers to typed and wildcard listeners and survives a throwing listener', () => {
    const hub = new EventHub();
    const seen: string[] = [];
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    hub.on('node.created', () => {
      throw new Error('boom');
    });
    const off = hub.on('node.created', (e) => seen.push(`typed:${e.payload.node.id}`));
    hub.on('*', (e) => seen.push(`any:${e.type}`));
    const e = { seq: 1, ts: 0, type: 'node.created' as const, payload: { node: node({ id: 9 }) } };
    hub.emit(e);
    off();
    hub.emit(e);
    expect(seen).toEqual(['typed:9', 'any:node.created', 'any:node.created']);
    err.mockRestore();
  });
});

/** A fetch whose response bodies the test writes into. */
function scriptedFetch() {
  const calls: { headers: Record<string, string> }[] = [];
  const bodies: ReadableStreamDefaultController<Uint8Array>[] = [];
  let status = 200;
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    calls.push({ headers: { ...(init?.headers as Record<string, string>) } });
    if (status !== 200) return new Response(null, { status });
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        bodies.push(c);
        init?.signal?.addEventListener('abort', () => {
          try {
            c.error(new DOMException('aborted', 'AbortError'));
          } catch {
            // already closed
          }
        });
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  });
  const enc = new TextEncoder();
  return {
    fetch: fetch as unknown as typeof globalThis.fetch,
    calls,
    setStatus: (s: number) => {
      status = s;
    },
    write: (text: string) => bodies[bodies.length - 1]!.enqueue(enc.encode(text)),
    close: () => bodies[bodies.length - 1]!.close(),
  };
}

const frame = (seq: number, type: string, payload: unknown) =>
  `id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;

const tick = () => new Promise((r) => setTimeout(r, 5));

describe('createEventStream', () => {
  it('delivers parsed events, dedupes replayed seqs and resumes with Last-Event-ID', async () => {
    const f = scriptedFetch();
    const timers: (() => void)[] = [];
    const events: { type: string; seq: number }[] = [];
    const reconnects = vi.fn();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = createEventStream({
      fetch: f.fetch,
      onEvent: (e) => events.push({ type: e.type, seq: e.seq }),
      onReconnect: reconnects,
      setTimeout: (fn) => timers.push(fn),
      clearTimeout: () => {},
      random: () => 0.5,
    });
    s.start();
    await tick();
    expect(s.status).toBe('open');
    expect(f.calls[0]!.headers['last-event-id']).toBeUndefined();
    f.write(frame(1, 'node.created', { node: node({ id: 1 }) }));
    f.write(frame(1, 'node.delta', { node_id: 1, run_id: 'r', channel: 'text', delta: 'hi' }));
    f.write(frame(0, 'node.created', { node: node({ id: 0 }) })); // replayed, below the cursor
    f.write(frame(2, 'not.a.type', {}));
    await tick();
    expect(events).toEqual([
      { type: 'node.created', seq: 1 },
      { type: 'node.delta', seq: 1 },
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();

    f.close();
    await tick();
    expect(s.status).toBe('reconnecting');
    timers.shift()!();
    await tick();
    expect(f.calls[1]!.headers['last-event-id']).toBe(String(s.lastSeq));
    expect(reconnects).toHaveBeenCalledTimes(1);
    s.stop();
    expect(s.status).toBe('closed');
  });

  it('reports every open (first one too) and each advance of the persisted cursor', async () => {
    const f = scriptedFetch();
    const timers: (() => void)[] = [];
    const opens: { reconnect: boolean; resumed: boolean }[] = [];
    const seqs: number[] = [];
    const s = createEventStream({
      fetch: f.fetch,
      since: 41,
      onEvent: () => {},
      onOpen: (i) => opens.push(i),
      onSeq: (n) => seqs.push(n),
      setTimeout: (fn) => timers.push(fn),
      clearTimeout: () => {},
      random: () => 0.5,
    });
    s.start();
    await tick();
    expect(f.calls[0]!.headers['last-event-id']).toBe('41');
    expect(opens).toEqual([{ reconnect: false, resumed: true }]);
    f.write(frame(42, 'node.created', { node: node({ id: 1 }) }));
    f.write(frame(42, 'node.delta', { node_id: 1, run_id: 'r', channel: 'text', delta: 'x' }));
    f.write(frame(43, 'node.created', { node: node({ id: 2 }) }));
    await tick();
    expect(seqs).toEqual([42, 43]);
    f.close();
    await tick();
    timers.shift()!();
    await tick();
    expect(opens[1]).toEqual({ reconnect: true, resumed: true });
    s.stop();
  });

  it('keeps every event at the cursor seq: unpersisted repeats and a persisted event after them', async () => {
    const f = scriptedFetch();
    const timers: (() => void)[] = [];
    const events: { type: string; seq: number; state?: string }[] = [];
    const seqs: number[] = [];
    const s = createEventStream({
      fetch: f.fetch,
      onEvent: (e) =>
        events.push({
          type: e.type,
          seq: e.seq,
          ...(e.type === 'ambient.state' ? { state: (e.payload as { state: string }).state } : {}),
        }),
      onSeq: (n) => seqs.push(n),
      setTimeout: (fn) => timers.push(fn),
      clearTimeout: () => {},
      random: () => 0.5,
    });
    s.start();
    await tick();
    const ok = { run_id: 'r', thread_id: 5, trigger: 'user', status: 'ok', error: null, slot: 2 };
    const ambient = (state: string) => frame(8, 'ambient.state', { state, theme: 'default' });
    f.write(frame(7, 'node.created', { node: node({ id: 1 }) }));
    // A run.status listener emits ambient.state (persist: false) re-entrantly: it takes the
    // run.status's seq and reaches the stream first.
    f.write(ambient('idle'));
    f.write(frame(8, 'run.status', ok));
    // Unpersisted events keep that seq until the next persisted one: A → B → A is three changes.
    f.write(ambient('off'));
    f.write(ambient('idle'));
    f.write(frame(7, 'node.created', { node: node({ id: 1 }) })); // replayed, below the cursor
    await tick();
    expect(events).toEqual([
      { type: 'node.created', seq: 7 },
      { type: 'ambient.state', seq: 8, state: 'idle' },
      { type: 'run.status', seq: 8 },
      { type: 'ambient.state', seq: 8, state: 'off' },
      { type: 'ambient.state', seq: 8, state: 'idle' },
    ]);
    expect(seqs).toEqual([7, 8]);

    // After a reconnect the server replays only seq > 8; a live state equal to one seen before
    // the drop is still a change.
    f.close();
    await tick();
    timers.shift()!();
    await tick();
    expect(f.calls[1]!.headers['last-event-id']).toBe('8');
    f.write(ambient('idle'));
    f.write(frame(9, 'node.created', { node: node({ id: 2 }) }));
    await tick();
    expect(events.slice(5)).toEqual([
      { type: 'ambient.state', seq: 8, state: 'idle' },
      { type: 'node.created', seq: 9 },
    ]);
    expect(seqs).toEqual([7, 8, 9]);
    s.stop();
  });

  it('drops a connection that goes silent (no event, no keep-alive) and resumes from the cursor', async () => {
    vi.useFakeTimers();
    try {
      const f = scriptedFetch();
      const backoffTimers: (() => void)[] = [];
      const opens: { reconnect: boolean; resumed: boolean }[] = [];
      const s = createEventStream({
        fetch: f.fetch,
        onEvent: () => {},
        onOpen: (i) => opens.push(i),
        setTimeout: (fn) => backoffTimers.push(fn),
        clearTimeout: () => {},
        random: () => 0.5,
      });
      s.start();
      await vi.advanceTimersByTimeAsync(10);
      expect(s.status).toBe('open');
      f.write(frame(3, 'node.created', { node: node({ id: 1 }) }));
      // Keep-alive comments count as activity: 60 s without an event, never 45 s without a byte.
      await vi.advanceTimersByTimeAsync(30_000);
      f.write(': keep-alive 1\n\n');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(s.status).toBe('open');
      expect(backoffTimers).toHaveLength(0);
      // The socket stays open but nothing arrives any more (a phone that changed networks).
      await vi.advanceTimersByTimeAsync(46_000);
      expect(s.status).toBe('reconnecting');
      expect(backoffTimers).toHaveLength(1);
      backoffTimers.shift()!();
      await vi.advanceTimersByTimeAsync(10);
      expect(s.status).toBe('open');
      expect(f.calls).toHaveLength(2);
      expect(f.calls[1]!.headers['last-event-id']).toBe('3');
      expect(opens[1]).toEqual({ reconnect: true, resumed: true });
      s.stop();
      // The aborted read settles on the next tick and takes its idle timer with it.
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the idle check off when asked, and never reconnects after stop()', async () => {
    vi.useFakeTimers();
    try {
      const f = scriptedFetch();
      const backoffTimers: (() => void)[] = [];
      const s = createEventStream({
        fetch: f.fetch,
        onEvent: () => {},
        idleTimeoutMs: 0,
        setTimeout: (fn) => backoffTimers.push(fn),
        clearTimeout: () => {},
      });
      s.start();
      await vi.advanceTimersByTimeAsync(10);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(s.status).toBe('open');
      s.stop();

      const s2 = createEventStream({
        fetch: f.fetch,
        onEvent: () => {},
        setTimeout: (fn) => backoffTimers.push(fn),
        clearTimeout: () => {},
      });
      s2.start();
      await vi.advanceTimersByTimeAsync(10);
      s2.stop();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(s2.status).toBe('closed');
      expect(backoffTimers).toHaveLength(0);
      expect(f.calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops on 401 and can be restarted', async () => {
    const f = scriptedFetch();
    f.setStatus(401);
    const s = createEventStream({ fetch: f.fetch, onEvent: () => {}, setTimeout: () => 0, clearTimeout: () => {} });
    s.start();
    await tick();
    expect(s.status).toBe('unauthorized');
    f.setStatus(200);
    s.reconnect();
    await tick();
    expect(s.status).toBe('open');
    s.stop();
  });

  it('backs off with jitter on server errors', async () => {
    const f = scriptedFetch();
    f.setStatus(503);
    const delays: number[] = [];
    const pending: (() => void)[] = [];
    const s = createEventStream({
      fetch: f.fetch,
      onEvent: () => {},
      backoff: [100, 200],
      random: () => 1,
      setTimeout: (fn, ms) => {
        delays.push(ms);
        pending.push(fn);
      },
      clearTimeout: () => {},
    });
    s.start();
    await tick();
    pending.shift()!();
    await tick();
    pending.shift()!();
    await tick();
    expect(delays).toEqual([120, 240, 240]);
    s.stop();
  });

  it('resets a stale cursor when the server signals x-events-cursor-reset', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const enc = new TextEncoder();
    const fakeFetch = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'x-events-cursor-reset': '1' },
      });
    }) as unknown as typeof globalThis.fetch;

    const events: { type: string; seq: number }[] = [];
    const opens: { reconnect: boolean; resumed: boolean }[] = [];
    const onCursorReset = vi.fn();
    const s = createEventStream({
      fetch: fakeFetch,
      since: 500,
      onEvent: (e) => events.push({ type: e.type, seq: e.seq }),
      onOpen: (info) => opens.push(info),
      onCursorReset,
      setTimeout: () => 0,
      clearTimeout: () => {},
    });
    s.start();
    await tick();
    expect(onCursorReset).toHaveBeenCalledTimes(1);
    expect(opens).toEqual([{ reconnect: false, resumed: false }]);
    expect(s.lastSeq).toBe(-1);

    controller.enqueue(enc.encode(frame(3, 'node.created', { node: node({ id: 3, content: 'hi' }) })));
    await tick();
    expect(events).toEqual([{ type: 'node.created', seq: 3 }]);
    expect(s.lastSeq).toBe(3);
    s.stop();
  });

  it('decodes multi-byte UTF-8 characters split across stream chunks', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const enc = new TextEncoder();
    const fakeFetch = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as unknown as typeof globalThis.fetch;

    const deltas: string[] = [];
    const s = createEventStream({
      fetch: fakeFetch,
      onEvent: (e) => {
        if (e.type === 'node.delta') deltas.push(e.payload.delta);
      },
      setTimeout: () => 0,
      clearTimeout: () => {},
    });
    s.start();
    await tick();
    const raw = enc.encode(frame(1, 'node.delta', { node_id: 1, run_id: 'r', channel: 'text', delta: '“hello” 🎉' }));
    const split = raw.indexOf(0xe2) + 1;
    controller.enqueue(raw.subarray(0, split));
    controller.enqueue(raw.subarray(split));
    await tick();
    expect(deltas).toEqual(['“hello” 🎉']);
    s.stop();
  });
});
