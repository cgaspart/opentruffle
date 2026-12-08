import { type Db, dbMigrationSource, migrate, openDb, vecBlob } from '@opentruffle/db';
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
  type AgentApi,
  type BusEvent,
  type Card,
  type CardDraft,
  type CardStore,
  type ChatEngine,
  type ChatRequest,
  type ChatResult,
  type EmbedEngine,
  type JobQueueControl,
  type NodeDraft,
  OtConfig,
  type RetrievedItem,
  type Retriever,
  type SendMessage,
  type Thread,
  type ThreadCreate,
  type ToolCtx,
} from '@opentruffle/shared';
import { createMap, type MapModuleFull, type MapOptions, mapMigrationSource } from '../src/index.js';

export const DAY = 86_400_000;
export const T0 = Date.UTC(2026, 11, 8, 12, 0);

export interface ChatCall {
  req: ChatRequest;
  slot: number | undefined;
  system: string;
  user: string;
}

export interface FakeChat extends ChatEngine {
  calls: ChatCall[];
  fail: boolean;
  reply: (c: ChatCall) => unknown;
}

const textOf = (content: unknown): string => (typeof content === 'string' ? content : '');

/** Labels a cluster from its first representative title unless `reply` is replaced. */
export function fakeChat(): FakeChat {
  const chat: FakeChat = {
    calls: [],
    fail: false,
    reply: (c) => {
      const first = /^- (.+)$/m.exec(c.user)?.[1] ?? 'Cluster';
      return { label: first.split(' ').slice(0, 2).join(' ') };
    },
    async complete(req, o): Promise<ChatResult> {
      const call: ChatCall = {
        req,
        slot: o?.slot,
        system: textOf(req.messages.find((m) => m.role === 'system')?.content),
        user: textOf(req.messages.find((m) => m.role === 'user')?.content),
      };
      chat.calls.push(call);
      if (chat.fail) throw new Error('engine down');
      const out = chat.reply(call);
      if (typeof out === 'string') return { text: out, tool_calls: [], finish_reason: 'stop' };
      return { text: JSON.stringify(out), json: out, tool_calls: [], finish_reason: 'stop' };
    },
    // biome-ignore lint/correctness/useYield: streaming is not used by the map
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

export interface FakeEmbed extends EmbedEngine {
  calls: { texts: string[]; kind: 'query' | 'doc' }[];
  fail: boolean;
}

/** mock-llm's deterministic feature-hashing embeddings (§7.2). */
export function fakeEmbed(): FakeEmbed {
  const e: FakeEmbed = {
    dim: 1024,
    calls: [],
    fail: false,
    async embed(texts, kind) {
      e.calls.push({ texts, kind });
      if (e.fail) throw new Error('embed engine down');
      return texts.map((t) => embedText(t));
    },
  };
  return e;
}

export interface FakeRetriever extends Retriever {
  hits: RetrievedItem[];
  indexed: { type: string; id: string; text: string }[];
}

export function fakeRetriever(): FakeRetriever {
  const r: FakeRetriever = {
    hits: [],
    indexed: [],
    async search() {
      return r.hits;
    },
    index(owner, text) {
      r.indexed.push({ type: owner.type, id: owner.id, text });
    },
  };
  return r;
}

export interface FakeAgent extends AgentApi {
  threads: Thread[];
  appended: { threadId: number; node: NodeDraft }[];
  sent: { threadId: number; msg: SendMessage }[];
  failSend: boolean;
}

export function fakeAgent(): FakeAgent {
  let nextThread = 100;
  let nextRun = 1;
  const notUsed = () => {
    throw new Error('not used by the map');
  };
  const a: FakeAgent = {
    threads: [],
    appended: [],
    sent: [],
    failSend: false,
    createThread(t: ThreadCreate) {
      const th = {
        id: nextThread++,
        kind: t.kind,
        title: t.title ?? null,
        hidden: t.hidden ?? false,
      } as unknown as Thread;
      a.threads.push(th);
      return th;
    },
    appendNode(threadId, node) {
      a.appended.push({ threadId, node });
      return a.appended.length;
    },
    async send(threadId, msg) {
      if (a.failSend) throw new Error('agent busy');
      a.sent.push({ threadId, msg });
      return { nodeId: 1, runId: `run-${nextRun++}` };
    },
    startRun: notUsed,
    interrupt: notUsed,
    registerProvider: notUsed,
    findThread: notUsed,
    getThread: (id) => a.threads.find((t) => t.id === id),
    callTool: notUsed,
    waitRun: notUsed,
    reconstructPrompt: notUsed,
    notePresence: notUsed,
    updateNode: notUsed,
  };
  return a;
}

export function fakeCards(): CardStore & { drafts: CardDraft[]; removed: string[] } {
  const drafts: CardDraft[] = [];
  const removed: string[] = [];
  const live = new Map<string, Card>();
  return {
    drafts,
    removed,
    upsert(c) {
      drafts.push(c);
      const prev = c.dedupe_key ? [...live.values()].find((x) => x.dedupe_key === c.dedupe_key) : undefined;
      const card = {
        ...c,
        id: prev?.id ?? `card-${drafts.length}`,
        dedupe_key: c.dedupe_key ?? null,
      } as unknown as Card;
      live.set(card.id, card);
      return card;
    },
    remove(id) {
      removed.push(id);
      live.delete(id);
    },
    active: () => [...live.values()],
  };
}

export interface Harness {
  db: Db;
  clock: FakeClock;
  bus: EventBusControl;
  jobs: JobQueueControl;
  chat: FakeChat;
  embed: FakeEmbed;
  retriever: FakeRetriever;
  agent: FakeAgent;
  cards: ReturnType<typeof fakeCards> | null;
  events: BusEvent[];
  logs: LogRecord[];
  map: MapModuleFull;
}

export function harness(o: MapOptions & { cards?: boolean; start?: number } = {}): Harness {
  const db = openDb();
  migrate(db, { sources: [dbMigrationSource(), mapMigrationSource()] });
  const clock = createFakeClock(o.start ?? T0);
  const { log, records: logs } = createMemoryLogger('warn');
  const bus = createEventBus({ db, clock });
  const jobs = createJobQueue({ db, clock, log, backoff: () => 0 });
  const settings = createSettings({ db, clock });
  const chat = fakeChat();
  const embed = fakeEmbed();
  const retriever = fakeRetriever();
  const agent = fakeAgent();
  const cards = o.cards === false ? null : fakeCards();
  const events: BusEvent[] = [];
  bus.on('*', (e) => events.push(e));
  const { cards: _c, start: _s, ...opts } = o;
  const map = createMap({
    db,
    bus,
    jobs,
    clock,
    log,
    settings,
    config: OtConfig.parse({}),
    chat,
    embed,
    retriever,
    agent,
    ...(cards ? { cards: () => cards } : {}),
    runner: 'inline',
    ...opts,
  });
  return { db, clock, bus, jobs, chat, embed, retriever, agent, cards, events, logs, map };
}

let chunkSeq = 0;

/** Index text as an embedded chunk (stands in for memory's indexer). */
export function addChunk(db: Db, ownerType: string, ownerId: string, text: string, at: number | null = null): number {
  const r = db
    .prepare('INSERT INTO chunks(owner_type, owner_id, seq, text, occurred_at, embedded) VALUES (?, ?, ?, ?, ?, 1)')
    .run(ownerType, ownerId, chunkSeq++, text, at);
  const id = Number(r.lastInsertRowid);
  db.prepare('INSERT INTO chunks_vec(rowid, embedding) VALUES (?, ?)').run(BigInt(id), vecBlob(embedText(text)));
  return id;
}

/** A memory row plus its embedded chunk. */
export function addMemory(h: Pick<Harness, 'db'>, id: string, text: string, at: number): void {
  h.db
    .prepare(
      `INSERT INTO memories(id, text, tags, entity_ids, importance, created_by, created_at, updated_at)
       VALUES (?, ?, '[]', '[]', 0.5, 'agent', ?, ?)`,
    )
    .run(id, text, at, at);
  addChunk(h.db, 'memory', id, text, at);
}

/** Deterministic PRNG for synthetic data. */
export function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** Topics with disjoint vocabularies, so feature-hashing embeddings separate them. */
export const TOPICS: Record<string, string[]> = {
  wedding: ['wedding', 'venue', 'florist', 'bride', 'catering', 'invitations', 'bouquet', 'ceremony'],
  lisbon: ['lisbon', 'offsite', 'flights', 'hotel', 'alfama', 'tram', 'itinerary', 'portugal'],
  garden: ['garden', 'tomatoes', 'compost', 'seedlings', 'raised', 'beds', 'watering', 'mulch'],
  finance: ['invoice', 'budget', 'quarterly', 'revenue', 'expenses', 'ledger', 'payroll', 'forecast'],
  fitness: ['marathon', 'running', 'intervals', 'tempo', 'stretching', 'recovery', 'mileage', 'sneakers'],
  kitchen: ['sourdough', 'starter', 'flour', 'hydration', 'proofing', 'oven', 'crumb', 'loaf'],
};

/** A sentence about `topic` (5 topic words plus a unique token). */
export function topicText(topic: string, i: number, rand: () => number): string {
  const words = TOPICS[topic]!;
  const picked: string[] = [];
  while (picked.length < 5) {
    const w = words[Math.floor(rand() * words.length)]!;
    if (!picked.includes(w)) picked.push(w);
  }
  return `${picked.join(' ')} note${topic}${i}`;
}

/** Seed `perTopic` memories per topic; topics in `recent` are dated within the last 7 days. */
export function seedTopics(
  h: Pick<Harness, 'db' | 'clock'>,
  o: { perTopic?: number; topics?: string[]; recent?: string[]; seed?: number; prefix?: string } = {},
): Map<string, string[]> {
  const rand = rng(o.seed ?? 7);
  const out = new Map<string, string[]>();
  for (const topic of o.topics ?? Object.keys(TOPICS)) {
    const ids: string[] = [];
    for (let i = 0; i < (o.perTopic ?? 12); i++) {
      const id = `${o.prefix ?? 'm'}-${topic}-${i}`;
      const at = (o.recent ?? []).includes(topic) ? h.clock.now() - (i % 5) * DAY : h.clock.now() - (30 + i) * DAY;
      addMemory(h, id, topicText(topic, i, rand), at);
      ids.push(`mem:${id}`);
    }
    out.set(topic, ids);
  }
  return out;
}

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
