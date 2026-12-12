import { API_PREFIX, type BusEvent, EPHEMERAL_EVENTS, type EventType, parseEvent } from '@opentruffle/shared';

/**
 * The single SSE connection to `GET /api/events` (§5.1). Implemented over fetch + ReadableStream
 * rather than EventSource so we control reconnect backoff, the `Last-Event-ID` cursor and 401s.
 */

// ---------------------------------------------------------------------------
// Wire parser (WHATWG "event stream interpretation")
// ---------------------------------------------------------------------------

export interface SseMessage {
  id: string | null;
  event: string;
  data: string;
  retry?: number;
}

export class SseParser {
  private buf = '';
  private data: string[] = [];
  private event = '';
  private id: string | null = null;
  private retry: number | undefined;
  private sawField = false;

  constructor(private readonly onMessage: (m: SseMessage) => void) {}

  push(chunk: string): void {
    this.buf += chunk;
    for (;;) {
      const nl = this.buf.search(/\r\n|\r|\n/);
      if (nl < 0) break;
      // A lone trailing \r may be the first half of \r\n: wait for more input.
      if (this.buf[nl] === '\r' && nl === this.buf.length - 1) break;
      const line = this.buf.slice(0, nl);
      const sepLen = this.buf.startsWith('\r\n', nl) ? 2 : 1;
      this.buf = this.buf.slice(nl + sepLen);
      this.line(line);
    }
  }

  /** Flush at end of stream: an unterminated event is discarded per spec. */
  end(): void {
    this.buf = '';
    this.reset();
  }

  private reset() {
    this.data = [];
    this.event = '';
    this.retry = undefined;
    this.sawField = false;
  }

  private line(line: string) {
    if (line === '') {
      if (this.sawField && this.data.length > 0) {
        this.onMessage({
          id: this.id,
          event: this.event || 'message',
          data: this.data.join('\n'),
          ...(this.retry !== undefined ? { retry: this.retry } : {}),
        });
      } else if (this.retry !== undefined) {
        this.onMessage({ id: this.id, event: '__retry', data: '', retry: this.retry });
      }
      this.reset();
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    this.sawField = true;
    switch (field) {
      case 'data':
        this.data.push(value);
        break;
      case 'event':
        this.event = value;
        break;
      case 'id':
        if (!value.includes('\0')) this.id = value;
        break;
      case 'retry':
        if (/^\d+$/.test(value)) this.retry = Number(value);
        break;
      default:
        break;
    }
  }
}

// ---------------------------------------------------------------------------
// Event hub: other views subscribe to event types without owning the connection.
// ---------------------------------------------------------------------------

type Listener = (e: BusEvent) => void;

export class EventHub {
  private readonly byType = new Map<string, Set<Listener>>();

  on<T extends EventType>(type: T | '*', fn: (e: BusEvent<T>) => void): () => void {
    let set = this.byType.get(type);
    if (!set) {
      set = new Set();
      this.byType.set(type, set);
    }
    set.add(fn as Listener);
    return () => set.delete(fn as Listener);
  }

  emit(e: BusEvent): void {
    for (const key of [e.type, '*']) {
      const set = this.byType.get(key);
      if (!set) continue;
      for (const fn of [...set]) {
        try {
          fn(e);
        } catch (err) {
          console.error(`[events] listener for ${e.type} failed`, err);
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

export type StreamStatus = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'unauthorized' | 'closed';

export interface EventStreamOptions {
  /** Origin prefix (empty = same origin). */
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  /** Resume after this persisted seq (e.g. restored from a previous session). */
  since?: number;
  onEvent: (e: BusEvent) => void;
  onStatus?: (s: StreamStatus) => void;
  /**
   * Called every time the stream opens. `reconnect` is false for the first open of this stream
   * object; `resumed` is true when the connection carried a `Last-Event-ID` (replay expected).
   */
  onOpen?: (info: { reconnect: boolean; resumed: boolean }) => void;
  /** Called after a reconnect re-opens the stream (not on the first open). */
  onReconnect?: () => void;
  /** The persisted-event cursor advanced (to save it for the next cold start). */
  onSeq?: (seq: number) => void;
  /** The server signalled that our saved cursor is ahead of its event log (e.g. after a reset). */
  onCursorReset?: () => void;
  /** Backoff schedule in ms; the last value repeats. Jitter of ±20% is applied. */
  backoff?: readonly number[];
  /**
   * Drop and reopen a connection that has delivered nothing for this long (default 45 s; 0 turns
   * the check off). The box writes a keep-alive comment every 15 s, so silence means the
   * connection is dead even when the socket never reports it (a phone that changed networks or
   * woke from sleep).
   */
  idleTimeoutMs?: number;
  random?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (h: unknown) => void;
}

export interface EventStream {
  start(): void;
  stop(): void;
  /** Drop the current connection and reconnect now (e.g. on `online`). */
  reconnect(): void;
  readonly lastSeq: number;
  readonly status: StreamStatus;
}

const DEFAULT_BACKOFF = [500, 1000, 2000, 4000, 8000, 15000, 30000] as const;
const DEFAULT_IDLE_TIMEOUT_MS = 45_000;

export function createEventStream(o: EventStreamOptions): EventStream {
  const doFetch = (...a: Parameters<typeof fetch>) => (o.fetch ?? globalThis.fetch)(...a);
  const backoff = o.backoff ?? DEFAULT_BACKOFF;
  const rand = o.random ?? Math.random;
  const st = o.setTimeout ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms));
  const ct = o.clearTimeout ?? ((h: unknown) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>));
  const idleMs = o.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

  let lastSeq = o.since ?? -1;
  let status: StreamStatus = 'idle';
  let attempt = 0;
  let opened = false;
  let ctrl: AbortController | null = null;
  let timer: unknown = null;
  let running = false;
  let serverRetry: number | null = null;

  const setStatus = (s: StreamStatus) => {
    if (s === status) return;
    status = s;
    o.onStatus?.(s);
  };

  const handle = (m: SseMessage) => {
    if (m.retry !== undefined) serverRetry = Math.max(500, m.retry);
    if (m.event === '__retry' || m.event === 'message') return;
    const seq = m.id !== null && m.id !== '' ? Number(m.id) : Number.NaN;
    const type = m.event as EventType;
    const ephemeral = EPHEMERAL_EVENTS.has(type);
    if (!ephemeral && Number.isFinite(seq)) {
      // The seq rules are in shared/events.ts (EPHEMERAL_EVENTS): anything below the cursor was
      // already delivered. The cursor's own seq is not a duplicate: the server replays only
      // seq > cursor and never repeats a live event (server/src/sse.ts), while events emitted
      // with `persist: false` (Dream progress, ...) reuse the latest persisted seq, can repeat
      // legitimately and can even arrive just ahead of the persisted event that carries their
      // seq (a listener emitting re-entrantly). Only max(seq) is kept as the resume cursor.
      if (seq < lastSeq) return;
      if (seq > lastSeq) {
        lastSeq = seq;
        o.onSeq?.(seq);
      }
    }
    let payload: unknown;
    try {
      payload = JSON.parse(m.data);
    } catch {
      console.warn(`[events] dropped ${m.event}: data is not JSON`);
      return;
    }
    let ev: BusEvent;
    try {
      ev = parseEvent({ seq: Number.isFinite(seq) ? seq : lastSeq, ts: Date.now(), type, payload });
    } catch (err) {
      // Unknown types come from newer servers; invalid payloads are contract drift. Neither
      // may take the stream down.
      console.warn(`[events] dropped ${m.event}`, err);
      return;
    }
    o.onEvent(ev);
  };

  const schedule = () => {
    if (!running) return;
    setStatus('reconnecting');
    const scheduled = backoff[Math.min(attempt, backoff.length - 1)] ?? 30000;
    const base = serverRetry !== null ? Math.max(serverRetry, scheduled) : scheduled;
    attempt += 1;
    const ms = Math.round(base * (0.8 + rand() * 0.4));
    timer = st(() => {
      timer = null;
      void connect();
    }, ms);
  };

  async function connect(): Promise<void> {
    if (!running) return;
    ctrl = new AbortController();
    const myCtrl = ctrl;
    // Idle watchdog (see `idleTimeoutMs`): armed while connecting and again on every chunk.
    let stalled = false;
    let idle: ReturnType<typeof globalThis.setTimeout> | null = null;
    const disarm = () => {
      if (idle !== null) globalThis.clearTimeout(idle);
      idle = null;
    };
    const arm = () => {
      if (idleMs <= 0) return;
      disarm();
      idle = globalThis.setTimeout(() => {
        idle = null;
        stalled = true;
        myCtrl.abort();
      }, idleMs);
    };
    /** stop() or reconnect() took over; an abort by the watchdog alone still reconnects from here. */
    const superseded = () => !running || ctrl !== myCtrl || (myCtrl.signal.aborted && !stalled);
    setStatus(opened ? 'reconnecting' : 'connecting');
    const headers: Record<string, string> = { accept: 'text/event-stream' };
    const resumed = lastSeq >= 0;
    if (resumed) headers['last-event-id'] = String(lastSeq);
    arm();
    let res: Response;
    try {
      res = await doFetch(`${o.baseUrl ?? ''}${API_PREFIX}/events`, {
        headers,
        credentials: 'same-origin',
        cache: 'no-store',
        signal: myCtrl.signal,
      });
    } catch {
      disarm();
      if (superseded()) return;
      schedule();
      return;
    }
    if (myCtrl.signal.aborted || !running) {
      disarm();
      void res.body?.cancel().catch(() => {});
      if (!superseded()) schedule();
      return;
    }
    if (res.status === 401) {
      disarm();
      void res.body?.cancel().catch(() => {});
      running = false;
      setStatus('unauthorized');
      return;
    }
    if (!res.ok || !res.body) {
      disarm();
      void res.body?.cancel().catch(() => {});
      schedule();
      return;
    }
    const cursorReset = res.headers.get('x-events-cursor-reset') === '1';
    if (cursorReset) {
      lastSeq = -1;
      o.onCursorReset?.();
    }
    const wasOpened = opened;
    opened = true;
    attempt = 0;
    setStatus('open');
    o.onOpen?.({ reconnect: wasOpened, resumed: resumed && !cursorReset });
    if (wasOpened) o.onReconnect?.();
    const parser = new SseParser(handle);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    arm();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        arm();
        const text = decoder.decode(value, { stream: true });
        if (text) parser.push(text);
      }
      const tail = decoder.decode();
      if (tail) parser.push(tail);
    } catch {
      // network drop: fall through to reconnect
    } finally {
      disarm();
      void reader.cancel().catch(() => {});
      parser.end();
    }
    if (superseded()) return;
    schedule();
  }

  return {
    start() {
      if (running) return;
      running = true;
      void connect();
    },
    stop() {
      running = false;
      if (timer !== null) ct(timer);
      timer = null;
      ctrl?.abort();
      ctrl = null;
      setStatus('closed');
    },
    reconnect() {
      if (!running) {
        running = true;
      }
      if (timer !== null) ct(timer);
      timer = null;
      ctrl?.abort();
      attempt = 0;
      void connect();
    },
    get lastSeq() {
      return lastSeq;
    },
    get status() {
      return status;
    },
  };
}
