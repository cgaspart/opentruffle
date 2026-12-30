import { type BusEvent, type EventBus, EventsQuery, type EventType, routes } from '@opentruffle/shared';
import { Hono } from 'hono';
import type { AuthEnv, Principal } from './auth/index.js';
import { errorResponse, readQuery } from './http-util.js';

export interface SseOptions {
  bus: EventBus;
  /** Comment line sent this often so proxies keep the stream open (default 15 s). */
  heartbeatMs?: number;
  /** `retry:` hint for reconnecting clients (default 3 s). */
  retryMs?: number;
  /** Live events buffered while the replay runs before the client is cut off (default 10 000). */
  maxBuffered?: number;
  /**
   * Live bytes queued for a client that is not reading (a phone in the background, a laptop gone
   * to sleep with the socket still open) before it is cut off; it reconnects with Last-Event-ID
   * and replays what it missed (default 4 MiB).
   */
  maxQueuedBytes?: number;
  /** Max persisted events replayed on one connection before closing for client resume (default 5 000). */
  maxReplayEvents?: number;
  /** Max persisted bytes replayed on one connection before closing for client resume (default 4 MiB). */
  maxReplayBytes?: number;
  /** Max concurrent SSE streams served by `GET /events` (default 64). */
  maxStreams?: number;
  /**
   * Whether the credential a stream was opened with is still good: the session has not been signed
   * out or expired, the API key has not been revoked. A stream is authorised once, when it opens,
   * and can stay open for days, so this is asked again before every live event and on every
   * heartbeat; the stream closes as soon as it says no. Default: always valid.
   */
  stillValid?: (principal: Principal) => boolean;
  /** Optional per-event authorization filter (e.g. hide owner-only server task events from plain API keys). */
  allowEvent?: (principal: Principal, e: BusEvent) => boolean;
}

/** Bytes the stream queue holds before the consumer is considered behind (its highWaterMark). */
const QUEUE_HIGH_WATER = 64 * 1024;
/** Events replayed synchronously before yielding between pages so large replays never block the loop. */
const SYNC_REPLAY_BUDGET = 250;
const DEFAULT_MAX_REPLAY_EVENTS = 5_000;
const DEFAULT_MAX_REPLAY_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_STREAMS = 64;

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
 * goes live. Only the replay/buffer overlap is deduplicated, by seq and only for persisted events
 * (the seq semantics in shared/events.ts): ephemeral events (`BusEvent.ephemeral`: `node.delta`,
 * `ambient.state`, anything emitted with `persist: false`) reuse the latest persisted seq but are
 * never replayed, so they are never duplicates. Live events are never duplicated and are always
 * forwarded, until the
 * client falls `maxQueuedBytes` behind: then the stream closes and the client resumes from its
 * Last-Event-ID (persisted events replay; ephemeral deltas are superseded by their final node).
 */
export function eventStream(
  bus: EventBus,
  o: {
    cursor: number | null;
    types?: ReadonlySet<EventType>;
    signal?: AbortSignal;
    onClose?: () => void;
    /** `SseOptions.stillValid` for this stream's caller: false closes the stream. */
    alive?: () => boolean;
    /** Per-event visibility check for this stream's caller. */
    allow?: (e: BusEvent) => boolean;
  } & Omit<SseOptions, 'bus' | 'maxStreams' | 'stillValid' | 'allowEvent'>,
): ReadableStream<Uint8Array> {
  const heartbeatMs = o.heartbeatMs ?? 15_000;
  const maxBuffered = o.maxBuffered ?? 10_000;
  const maxQueuedBytes = o.maxQueuedBytes ?? 4 * 1024 * 1024;
  const maxReplayEvents = o.maxReplayEvents ?? DEFAULT_MAX_REPLAY_EVENTS;
  const maxReplayBytes = o.maxReplayBytes ?? DEFAULT_MAX_REPLAY_BYTES;
  let cleanup = () => {};
  let pullMore: (() => void) | null = null;
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        let closed = false;
        let replaying = true;
        /**
         * Bytes still queued from the replay when the stream went live. The replay may legitimately
         * queue a lot at once; only what live events add on top of it counts against the limit.
         */
        let replayBacklog = 0;
        let replayedEvents = 0;
        let replayedBytes = 0;
        let replayCursorPos: number | null = o.cursor;
        const buffer: BusEvent[] = [];
        /** Seqs of replayed (persisted) events that a buffered live event could duplicate. */
        const replayed = new Set<number>();
        const writeBytes = (bytes: Uint8Array): boolean => {
          if (closed) return false;
          try {
            controller.enqueue(bytes);
          } catch {
            stop();
            return false;
          }
          // The node adapter stops reading while the socket waits for 'drain', so a stalled client
          // shows up as a queue that only grows. desiredSize = highWaterMark - queued bytes.
          if (!replaying) {
            const queued = QUEUE_HIGH_WATER - (controller.desiredSize ?? QUEUE_HIGH_WATER);
            if (queued > replayBacklog + maxQueuedBytes) {
              stop();
              return false;
            }
          }
          return true;
        };
        const write = (s: string) => {
          writeBytes(enc.encode(s));
        };
        /** Closes the stream and returns false once the caller's credential is gone. */
        const credentialOk = (): boolean => {
          if (closed) return false;
          if (!o.alive) return true;
          let ok = false;
          try {
            ok = o.alive();
          } catch {
            // The store is unavailable (shutting down): end the stream rather than send unchecked.
          }
          if (!ok) stop();
          return ok;
        };
        const send = (e: BusEvent) => {
          if ((!o.types || o.types.has(e.type)) && (!o.allow || o.allow(e)) && credentialOk()) write(sseFrame(e));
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
        const heartbeat =
          heartbeatMs > 0
            ? setInterval(() => {
                if (credentialOk()) write(`: keep-alive ${Date.now()}\n\n`);
              }, heartbeatMs)
            : null;
        heartbeat?.unref?.();
        const stop = () => {
          if (closed) return;
          closed = true;
          pullMore = null;
          off();
          if (heartbeat !== null) clearInterval(heartbeat);
          o.signal?.removeEventListener('abort', stop);
          o.onClose?.();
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

        const finishReplay = () => {
          if (closed) return;
          replaying = false;
          pullMore = null;
          replayBacklog = Math.max(0, QUEUE_HIGH_WATER - (controller.desiredSize ?? QUEUE_HIGH_WATER));
          for (const e of buffer.splice(0)) {
            if (closed) return;
            if (!e.ephemeral && replayed.has(e.seq)) continue;
            send(e);
          }
          replayed.clear();
        };

        /** Replay up to `budget` events synchronously; returns true when replay is complete or closed. */
        const pumpReplay = (budget: number): boolean => {
          if (closed || o.signal?.aborted) {
            stop();
            return true;
          }
          // A long replay is paged across several pulls: a sign-out in between ends it too.
          if (!credentialOk()) return true;
          if (replayCursorPos === null) {
            finishReplay();
            return true;
          }
          let stepCount = 0;
          while (stepCount < budget) {
            if (closed || o.signal?.aborted) {
              stop();
              return true;
            }
            const batch = bus.replay(replayCursorPos);
            if (closed || o.signal?.aborted) {
              stop();
              return true;
            }
            if (batch.length === 0) {
              finishReplay();
              return true;
            }
            for (const e of batch) {
              if (closed || o.signal?.aborted) {
                stop();
                return true;
              }
              stepCount += 1;
              if ((!o.types || o.types.has(e.type)) && (!o.allow || o.allow(e))) {
                const bytes = enc.encode(sseFrame(e));
                if (replayedEvents + 1 > maxReplayEvents || replayedBytes + bytes.byteLength > maxReplayBytes) {
                  // Cut off cleanly so the client can reconnect from its last delivered Last-Event-ID.
                  write(': replay-limit\n\n');
                  stop();
                  return true;
                }
                if (buffer.length > 0) replayed.add(e.seq);
                replayedEvents += 1;
                replayedBytes += bytes.byteLength;
                if (!writeBytes(bytes)) return true;
              }
              if (e.seq > replayCursorPos) replayCursorPos = e.seq;
              if (stepCount >= budget) break;
            }
            const lastSeq = batch[batch.length - 1]?.seq ?? replayCursorPos;
            if (lastSeq <= replayCursorPos && stepCount < budget) {
              // Cursor did not advance on the batch — avoid an infinite loop.
              if (batch.length === 0 || lastSeq < replayCursorPos) {
                finishReplay();
                return true;
              }
            }
            // If we broke out mid-batch because we hit `budget`, keep `replayCursorPos` at the
            // last delivered seq so the next pull resumes cleanly from there.
          }
          return false;
        };

        write(`retry: ${o.retryMs ?? 3000}\n\n`);
        if (!pumpReplay(SYNC_REPLAY_BUDGET) && !closed) {
          pullMore = () => {
            if (pumpReplay(SYNC_REPLAY_BUDGET)) pullMore = null;
          };
        }
      },
      pull() {
        pullMore?.();
      },
      cancel() {
        cleanup();
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: QUEUE_HIGH_WATER }),
  );
}

/** `GET /events` (SSE, Last-Event-ID replay). */
export function sseRoutes(o: SseOptions): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  const maxStreams = o.maxStreams ?? DEFAULT_MAX_STREAMS;
  let activeStreams = 0;

  app.get(routes['GET /events'].path, (c) => {
    if (activeStreams >= maxStreams) {
      return errorResponse(503, 'too_many_streams', 'too many concurrent event streams', undefined, {
        'retry-after': '5',
      });
    }
    const q = readQuery(c, EventsQuery);
    const requestedCursor = replayCursor(c.req.header('last-event-id'), q.since);
    const busWithHead = o.bus as EventBus & { lastSeq?: () => number };
    const busHead = typeof busWithHead.lastSeq === 'function' ? busWithHead.lastSeq() : null;
    const cursorReset = requestedCursor !== null && busHead !== null && requestedCursor > busHead;
    const cursor = cursorReset ? null : requestedCursor;
    const { stillValid, allowEvent } = o;
    const principal = c.get('principal');
    activeStreams += 1;
    let released = false;
    const onClose = () => {
      if (released) return;
      released = true;
      activeStreams = Math.max(0, activeStreams - 1);
    };
    const stream = eventStream(o.bus, {
      cursor,
      ...(q.types ? { types: new Set(q.types) } : {}),
      signal: c.req.raw.signal,
      onClose,
      ...(stillValid ? { alive: () => stillValid(principal) } : {}),
      ...(allowEvent ? { allow: (e) => allowEvent(principal, e) } : {}),
      ...(o.heartbeatMs !== undefined ? { heartbeatMs: o.heartbeatMs } : {}),
      ...(o.retryMs !== undefined ? { retryMs: o.retryMs } : {}),
      ...(o.maxBuffered !== undefined ? { maxBuffered: o.maxBuffered } : {}),
      ...(o.maxQueuedBytes !== undefined ? { maxQueuedBytes: o.maxQueuedBytes } : {}),
      ...(o.maxReplayEvents !== undefined ? { maxReplayEvents: o.maxReplayEvents } : {}),
      ...(o.maxReplayBytes !== undefined ? { maxReplayBytes: o.maxReplayBytes } : {}),
    });
    return new Response(stream, {
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        ...(cursorReset ? { 'x-events-cursor-reset': '1' } : {}),
      },
    });
  });
  return app;
}
