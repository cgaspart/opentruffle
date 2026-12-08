import { type Db, dbMigrationSource, migrate, openDb } from '@opentruffle/db';
import {
  createEventBus,
  createFakeClock,
  createJobQueue,
  createMemoryLogger,
  createSettings,
  type EventBusControl,
  type FakeClock,
  type LogRecord,
} from '@opentruffle/kernel';
import { embedText } from '@opentruffle/mock-llm';
import {
  type BusEvent,
  type Card,
  type CardDraft,
  type CardStore,
  type ChatEngine,
  type ChatRequest,
  type ChatResult,
  type EmbedEngine,
  type JobQueueControl,
  OtConfig,
  type ProfileEntry,
  type RerankEngine,
  type SettingsRepo,
  type ToolCtx,
} from '@opentruffle/shared';
import {
  createMemory,
  type MemoryModuleFull,
  type MemoryOptions,
  memoryMigrationSource,
  type ProfileSetResult,
} from '../src/index.js';

export const DAY = 86_400_000;
export const T0 = Date.UTC(2026, 11, 8, 12, 0);

export interface ChatCall {
  req: ChatRequest;
  system: string;
  user: string;
}

/** A scripted ChatEngine: the first handler whose `match` hits answers `complete()`. */
export interface FakeChat extends ChatEngine {
  calls: ChatCall[];
  on(match: (c: ChatCall) => boolean, reply: (c: ChatCall) => unknown): void;
  /** Drop every handler. */
  clear(): void;
  /** Make every call fail (engine down). */
  fail: boolean;
}

const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((p: { type: string; text?: string }) => (p.type === 'text' ? (p.text ?? '') : '[image]')).join('\n')
      : '';

export function fakeChat(): FakeChat {
  const handlers: { match: (c: ChatCall) => boolean; reply: (c: ChatCall) => unknown }[] = [];
  const chat: FakeChat = {
    calls: [],
    fail: false,
    on(match, reply) {
      handlers.push({ match, reply });
    },
    clear() {
      handlers.length = 0;
    },
    async complete(req): Promise<ChatResult> {
      const call: ChatCall = {
        req,
        system: textOf(req.messages.find((m) => m.role === 'system')?.content),
        user: textOf(req.messages.find((m) => m.role === 'user')?.content),
      };
      chat.calls.push(call);
      if (chat.fail) throw new Error('engine down');
      const h = handlers.find((x) => x.match(call));
      if (!h) throw new Error(`no fake chat handler for: ${call.system.slice(0, 80)}`);
      const out = h.reply(call);
      if (typeof out === 'string') return { text: out, tool_calls: [], finish_reason: 'stop' };
      return { text: JSON.stringify(out), json: out, tool_calls: [], finish_reason: 'stop' };
    },
    // biome-ignore lint/correctness/useYield: streaming is not used by memory
    async *chat() {
      throw new Error('not used');
    },
    async saveSlot() {},
    async restoreSlot() {
      return false;
    },
    async setAdapterScales() {},
    async health() {
      return { status: 'ok', checked_at: 0 };
    },
  };
  return chat;
}

/** Deterministic mock-llm embeddings (feature hashing), with a call log and a kill switch. */
export interface FakeEmbed extends EmbedEngine {
  calls: { texts: string[]; kind: 'query' | 'doc' }[];
  fail: boolean;
  /** Override vectors for specific texts (exact match). */
  overrides: Map<string, Float32Array>;
}

export function fakeEmbed(): FakeEmbed {
  const e: FakeEmbed = {
    dim: 1024,
    calls: [],
    fail: false,
    overrides: new Map(),
    async embed(texts, kind) {
      e.calls.push({ texts, kind });
      if (e.fail) throw new Error('embed engine down');
      return texts.map((t) => e.overrides.get(t) ?? embedText(t));
    },
  };
  return e;
}

/** A unit vector along axis `i` (plus a small shared component), for controlled similarities. */
export function axisVec(i: number, j?: number, wj = 0): Float32Array {
  const v = new Float32Array(1024);
  v[i] = 1;
  if (j !== undefined) v[j] = wj;
  let n = 0;
  for (const x of v) n += x * x;
  const s = Math.sqrt(n);
  for (let k = 0; k < v.length; k++) v[k] = v[k]! / s;
  return v;
}

export interface FakeRerank extends RerankEngine {
  calls: { query: string; documents: string[] }[];
  score: (query: string, doc: string) => number;
  fail: boolean;
  delayMs: number;
}

export function fakeRerank(score: (q: string, d: string) => number): FakeRerank {
  const r: FakeRerank = {
    calls: [],
    score,
    fail: false,
    delayMs: 0,
    async rerank(query, documents, o) {
      r.calls.push({ query, documents });
      if (r.delayMs) {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, r.delayMs);
          o?.signal?.addEventListener('abort', () => {
            clearTimeout(t);
            reject(new Error('aborted'));
          });
        });
      }
      if (r.fail) throw new Error('reranker down');
      return documents.map((d, index) => ({ index, score: r.score(query, d) }));
    },
  };
  return r;
}

export function fakeCards(): CardStore & { drafts: CardDraft[] } {
  const drafts: CardDraft[] = [];
  return {
    drafts,
    upsert(c) {
      drafts.push(c);
      return { id: `card-${drafts.length}`, ...c } as unknown as Card;
    },
    remove() {},
    active: () => [],
  };
}

export interface Harness {
  db: Db;
  clock: FakeClock;
  bus: EventBusControl;
  jobs: JobQueueControl;
  settings: SettingsRepo;
  chat: FakeChat;
  embed: FakeEmbed;
  events: BusEvent[];
  /** Warn+ log records. */
  logs: LogRecord[];
  memory: MemoryModuleFull;
}

export function harness(
  o: MemoryOptions & { rerank?: RerankEngine; cards?: CardStore; start?: number; timezone?: string } = {},
): Harness {
  const db = openDb();
  migrate(db, { sources: [dbMigrationSource(), memoryMigrationSource()] });
  const clock = createFakeClock(o.start ?? T0);
  const { log, records: logs } = createMemoryLogger('warn');
  const bus = createEventBus({ db, clock });
  const jobs = createJobQueue({ db, clock, log, backoff: () => 0 });
  const settings = createSettings({ db, clock });
  if (o.timezone) settings.set('timezone', o.timezone);
  const config = OtConfig.parse({});
  const chat = fakeChat();
  const embed = fakeEmbed();
  const events: BusEvent[] = [];
  bus.on('*', (e) => events.push(e));
  const { rerank, cards, start: _s, timezone: _t, ...opts } = o;
  const memory = createMemory({
    db,
    bus,
    jobs,
    clock,
    log,
    settings,
    config,
    chat,
    embed,
    ...(rerank ? { rerank } : {}),
    ...(cards ? { cards: () => cards } : {}),
    ...opts,
  });
  // The queue is not started: its poll timer would fire on every FakeClock.advance().
  // Tests run jobs with `jobs.drain()`.
  return { db, clock, bus, jobs, settings, chat, embed, events, logs, memory };
}

/** The entry a profile upsert wrote (throws when the write was blocked). */
export function entryOf(r: ProfileSetResult): ProfileEntry {
  if (!('entry' in r)) throw new Error(`profile write was ${r.op}`);
  return r.entry;
}

let nextNode = 1;
/** Insert a node directly (the agent owns `nodes`; tests stand in for it). */
export function addNode(
  h: Pick<Harness, 'db' | 'clock'>,
  n: {
    thread?: number;
    role?: string;
    kind?: string;
    content: string;
    source_app?: string | null;
    occurred_at?: number | null;
    data?: unknown;
    status?: string;
    run_id?: string | null;
    created_at?: number;
  },
): number {
  const r = h.db
    .prepare(
      `INSERT INTO nodes(thread_id, run_id, role, kind, content, data, status, source_app, occurred_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      n.thread ?? 0,
      n.run_id ?? null,
      n.role ?? 'user',
      n.kind ?? 'message',
      n.content,
      n.data === undefined ? null : JSON.stringify(n.data),
      n.status ?? 'ok',
      n.source_app ?? null,
      n.occurred_at ?? null,
      n.created_at ?? h.clock.now(),
    );
  nextNode = Number(r.lastInsertRowid) + 1;
  return Number(r.lastInsertRowid);
}

export function addContextItem(
  h: Pick<Harness, 'db' | 'clock'>,
  id: string,
  content: string,
  o: { app_id?: string; occurred_at?: number | null; uris?: string[] } = {},
): void {
  h.db
    .prepare('INSERT INTO context_items(id, app_id, content, uris, occurred_at, ingested_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, o.app_id ?? 'gmail', content, JSON.stringify(o.uris ?? []), o.occurred_at ?? null, h.clock.now());
}

export const peekNextNode = () => nextNode;

export function toolCtx(over: Partial<ToolCtx> = {}): ToolCtx {
  return {
    runId: 'run-1',
    threadId: 0,
    trigger: 'user',
    signal: new AbortController().signal,
    progress() {},
    ...over,
  };
}

/** Index text and embed it right away (bypassing the job queue). */
export async function indexNow(
  h: Harness,
  type: 'node' | 'context_item' | 'document',
  id: string,
  text: string,
  at?: number,
) {
  h.memory.retriever.index({ type, id }, text, at ?? h.clock.now());
  await h.memory.indexer.embedPending({ limit: 1000 });
}

export const isReflector = (c: ChatCall) => c.system.includes('memory reflector');
export const isSweeper = (c: ChatCall) => c.system.includes('memory sweeper');
export const isReview = (c: ChatCall) => c.system.includes('weekly memory reviewer');
