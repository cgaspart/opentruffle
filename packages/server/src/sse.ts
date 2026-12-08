import { type BusEvent, type EventBus, EventsQuery, type EventType, routes } from '@opentruffle/shared';
import { Hono } from 'hono';
import type { AuthEnv } from './auth/index.js';
import { readQuery } from './http-util.js';

export interface SseOptions {
  bus: EventBus;
  /** Comment line sent this often so proxies keep the stream open (default 15 s). */
  heartbeatMs?: number;
  /** `retry:` hint for reconnecting clients (default 3 s). */
  retryMs?: number;
  /** Buffered live events per client before it is cut off as too slow (default 10 000). */
  maxBuffered?: number;
}

const enc = new TextEncoder();

/** One SSE frame: `id: <seq>`, `event: <type>`, `data: <payload json>` (§3.4 Events). */
export function sseFrame(e: BusEvent): string {
  return `id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e.payload)}\n\n`;
}

/** The replay cursor: `Last-Event-ID` (reconnect) wins over `?since=` (cold start with a saved cursor). */
export function replayCursor(lastEventId: string | undefined, since: number | undefined): number | null {
  if (lastEventId !== undefined && /^-?\d+$/.test(lastEventId.trim())) {
    const n = Number(lastEventId.trim());
    return n >= 0 ? n : null;
  }
  return since !== undefined && since >= 0 ? since : null;
}

/**
 * A live event stream with replay. The subscription starts first and buffers, then persisted
 * events after the cursor are replayed page by page, then the buffer is flushed and the stream
 * goes live. Only the replay/buffer overlap is deduplicated, and only by exact event (seq, type
 * and payload): unpersisted events (`node.delta`, or anything emitted with `persist: false`, such
 * as `ambient.state`) reuse the latest persisted seq and may even arrive ahead of the persisted
 * event that carries the same seq (a listener emitting re-entrantly), so a seq alone never
 * identifies a duplicate. Live events are never duplicated and are always forwarded.
 */
export function eventStream(
  bus: EventBus,
  o: { cursor: number | null; types?: ReadonlySet<EventType>; signal?: AbortSignal } & Omit<SseOptions, 'bus'>,
): ReadableStream<Uint8Array> {
  const heartbeatMs = o.heartbeatMs ?? 15_000;
  const maxBuffered = o.maxBuffered ?? 10_000;
  let cleanup = () => {};
  return new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let replaying = true;
      const buffer: BusEvent[] = [];
      /** Exact keys of replayed events that a buffered live event could duplicate. */
      const replayed = new Set<string>();
      const key = (e: BusEvent) => `${e.seq}\u0000${e.type}\u0000${JSON.stringify(e.payload)}`;
      const write = (s: string) => {
        if (closed) return;
        try {
          controller.enqueue(enc.encode(s));
        } catch {
          stop();
        }
      };
      const send = (e: BusEvent) => {
        if (!o.types || o.types.has(e.type)) write(sseFrame(e));
      };
      const off = bus.on('*', (e) => {
        if (closed) return;
        if (!replaying) {
          send(e);
          return;
        }
        buffer.push(e);
        if (buffer.length > maxBuffered) stop();
      });
      const heartbeat = setInterval(() => write(`: keep-alive ${Date.now()}\n\n`), heartbeatMs);
      heartbeat.unref?.();
      const stop = () => {
        if (closed) return;
        closed = true;
        off();
        clearInterval(heartbeat);
        o.signal?.removeEventListener('abort', stop);
        try {
          controller.close();
        } catch {
          // already closed or errored
        }
      };
      cleanup = stop;
      o.signal?.addEventListener('abort', stop, { once: true });
      if (o.signal?.aborted) {
        stop();
        return;
      }

      write(`retry: ${o.retryMs ?? 3000}\n\n`);
      if (o.cursor !== null) {
        let cursor = o.cursor;
        // replay() returns one capped page; keep paging until it comes back empty.
        for (;;) {
          const batch = bus.replay(cursor);
          if (closed) return;
          if (batch.length === 0) break;
          for (const e of batch) {
            // A persisted event lands in the buffer when it is emitted, before it can be read
            // back here, so only events replayed while the buffer is non-empty can be duplicates.
            if (buffer.length > 0) replayed.add(key(e));
            send(e);
          }
          const next = batch[batch.length - 1]?.seq ?? cursor;
          if (next <= cursor) break;
          cursor = next;
        }
      }
      if (closed) return;
      replaying = false;
      for (const e of buffer.splice(0)) {
        if (replayed.size > 0 && replayed.has(key(e))) continue;
        send(e);
      }
      replayed.clear();
    },
    cancel() {
      cleanup();
    },
  });
}

/** `GET /events` (SSE, Last-Event-ID replay). */
export function sseRoutes(o: SseOptions): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  app.get(routes['GET /events'].path, (c) => {
    const q = readQuery(c, EventsQuery);
    const cursor = replayCursor(c.req.header('last-event-id'), q.since);
    const stream = eventStream(o.bus, {
      cursor,
      ...(q.types ? { types: new Set(q.types) } : {}),
      signal: c.req.raw.signal,
      ...(o.heartbeatMs !== undefined ? { heartbeatMs: o.heartbeatMs } : {}),
      ...(o.retryMs !== undefined ? { retryMs: o.retryMs } : {}),
      ...(o.maxBuffered !== undefined ? { maxBuffered: o.maxBuffered } : {}),
    });
    return new Response(stream, {
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      },
    });
  });
  return app;
}
