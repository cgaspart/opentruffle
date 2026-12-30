import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentMigrationSource } from '@opentruffle/agent';
import { type Db, dbMigrationSource, migrate, openDb } from '@opentruffle/db';
import { createFakeSupervisor, type FakeSupervisor } from '@opentruffle/inference';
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
import {
  type AgentApi,
  type BusEvent,
  type ChatEngine,
  type ChatMessage,
  type ChatRequest,
  type ChatResult,
  type EngineProfile,
  type InsightChange,
  type JobQueueControl,
  type LessonCategory,
  type LessonSplit,
  type MemoryApi,
  type NodeDraft,
  type NotificationDraft,
  type Notifier,
  OtConfig,
  type ReconstructedPrompt,
  type RetrievedItem,
  type Retriever,
  type Settings,
  type SettingsRepo,
  type SqlDb,
} from '@opentruffle/shared';
import {
  createDream,
  createFakeTrainer,
  type DreamModule,
  type DreamTuning,
  dreamMigrationSource,
  dreamPaths,
  type FakeTrainer,
  type FakeTrainerOutcome,
  type LessonRecord,
  type LessonSource,
  splitForDay,
} from '../src/index.js';

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
/** 2026-12-08 12:00 UTC. */
export const T0 = Date.UTC(2026, 11, 8, 12, 0);

/** Local (UTC) date of a timestamp. */
export const dayOf = (ts: number) => new Date(ts).toISOString().slice(0, 10);

/** The latest instant at noon on a day of the given split, at or before `before`. */
export function noonOf(split: LessonSplit, before: number = T0): number {
  let t = Date.UTC(
    new Date(before).getUTCFullYear(),
    new Date(before).getUTCMonth(),
    new Date(before).getUTCDate(),
    12,
    0,
  );
  if (t > before) t -= DAY;
  for (let i = 0; i < 400; i++, t -= DAY) if (splitForDay(dayOf(t)) === split) return t;
  throw new Error(`no ${split} day found`);
}

// ---------------------------------------------------------------------------
// Fake chat
// ---------------------------------------------------------------------------

export interface ChatCall {
  req: ChatRequest;
  system: string;
  user: string;
}

export const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((p: { type: string; text?: string }) => (p.type === 'text' ? (p.text ?? '') : '')).join('\n')
      : '';

export const isDatagen = (c: ChatCall) => c.system.includes('Dream data-generation');
export const isSummary = (c: ChatCall) => c.system.includes('dream summary');
export const isRewrite = (c: ChatCall) => c.system.startsWith("Rewrite the user's message");
export const isGenerationEval = (c: ChatCall) => c.req.lora !== undefined && c.req.seed !== undefined;

type Reply = string | ChatResult | { json: unknown };

export interface FakeChat extends ChatEngine {
  calls: ChatCall[];
  scaleCalls: { id: number; scale: number }[][];
  /** Handlers tried newest first; the built-in defaults answer the rest. */
  on(match: (c: ChatCall) => boolean, reply: (c: ChatCall) => Reply): void;
  fail: boolean;
}

/**
 * Default behaviour: datagen writes one `preference` lesson per moment ([n:<id>]), the summary is a
 * fixed first-person line, the rewrite prefixes "Generic:", everything else (generation evals) gets
 * "ok" with no tool call — identical for the best and the candidate adapter.
 */
export function fakeChat(): FakeChat {
  const handlers: { match: (c: ChatCall) => boolean; reply: (c: ChatCall) => Reply }[] = [];
  const toResult = (out: Reply): ChatResult => {
    if (typeof out === 'string') return { text: out, tool_calls: [], finish_reason: 'stop' };
    if ('json' in out && !('text' in out)) {
      return { text: JSON.stringify(out.json), json: out.json, tool_calls: [], finish_reason: 'stop' };
    }
    return out as ChatResult;
  };
  const chat: FakeChat = {
    calls: [],
    scaleCalls: [],
    fail: false,
    on(match, reply) {
      handlers.unshift({ match, reply });
    },
    async complete(req) {
      const call: ChatCall = {
        req,
        system: textOf(req.messages.find((m) => m.role === 'system')?.content),
        user: textOf(req.messages.findLast((m) => m.role === 'user')?.content),
      };
      chat.calls.push(call);
      if (chat.fail) throw new Error('engine down');
      const h = handlers.find((x) => x.match(call));
      if (h) return toResult(h.reply(call));
      if (isDatagen(call)) return toResult({ json: { lessons: defaultLessons(call.user) } });
      if (isSummary(call)) return toResult("I'll keep my answers short and get to the point faster.");
      if (isRewrite(call)) return toResult(`Generic: ${call.user}`);
      return toResult('ok');
    },
    // biome-ignore lint/correctness/useYield: streaming is not used by Dream
    async *chat() {
      throw new Error('not used');
    },
    async saveSlot() {},
    async restoreSlot() {
      return false;
    },
    async setAdapterScales(scales) {
      chat.scaleCalls.push(scales);
    },
    async health() {
      return { status: 'ok', checked_at: 0 };
    },
  };
  return chat;
}

export const momentIds = (user: string): number[] => [...user.matchAll(/\[n:(\d+)\]/g)].map((m) => Number(m[1]));

export function defaultLessons(user: string) {
  return momentIds(user).map((id) => ({
    moment_node_id: id,
    category: 'preference' as const,
    text: 'When the user asks for a plan, keep it to three short steps and skip the preamble.',
    applies_to: [],
  }));
}

// ---------------------------------------------------------------------------
// Fake agent / memory / retriever / notifier
// ---------------------------------------------------------------------------

export interface FakeAgent extends AgentApi {
  appended: { threadId: number; node: NodeDraft; id: number }[];
  reconstructed: { runId: string; step: number; lesson?: string }[];
  /** Runs whose reconstruction throws. */
  broken: Set<string>;
}

const notUsed = (what: string) => () => {
  throw new Error(`${what} is not used by Dream`);
};

/** Rebuilds prompts from the convo tables: system (+insights, +lesson), the user message, the completion. */
export function fakeAgent(db: SqlDb, clock: FakeClock): FakeAgent {
  const agent: FakeAgent = {
    appended: [],
    reconstructed: [],
    broken: new Set(),
    send: notUsed('send'),
    startRun: notUsed('startRun'),
    interrupt: notUsed('interrupt'),
    registerProvider: notUsed('registerProvider'),
    createThread: notUsed('createThread'),
    findThread: notUsed('findThread'),
    getThread: notUsed('getThread'),
    callTool: notUsed('callTool'),
    waitRun: notUsed('waitRun'),
    notePresence: notUsed('notePresence'),
    updateNode: notUsed('updateNode'),
    appendNode(threadId, node) {
      const r = db
        .prepare('INSERT INTO nodes(thread_id, role, kind, content, data, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(
          threadId,
          node.role,
          node.kind,
          node.content ?? '',
          node.data === undefined ? null : JSON.stringify(node.data),
          clock.now(),
        );
      const id = Number(r.lastInsertRowid);
      agent.appended.push({ threadId, node, id });
      return id;
    },
    async reconstructPrompt(runId, step, override) {
      agent.reconstructed.push({ runId, step, ...(override?.lesson ? { lesson: override.lesson } : {}) });
      if (agent.broken.has(runId)) throw new Error(`run ${runId} has no manifest`);
      const rs = db
        .prepare<{ completion_node_id: number }>(
          'SELECT completion_node_id FROM run_steps WHERE run_id = ? AND step = ?',
        )
        .get(runId, step);
      if (!rs) throw new Error(`no step ${runId}/${step}`);
      const done = db
        .prepare<{ id: number; thread_id: number; content: string }>(
          'SELECT id, thread_id, content FROM nodes WHERE id = ?',
        )
        .get(rs.completion_node_id);
      if (!done) throw new Error('completion node missing');
      const users = db
        .prepare<{ content: string }>(
          `SELECT content FROM nodes WHERE thread_id = ? AND id < ? AND role = 'user' AND kind = 'message' ORDER BY id`,
        )
        .all(done.thread_id, done.id);
      const insights = (override?.insights ?? []).map((i) => `- ${i.text}`).join('\n');
      const system = [
        'You are opentruffle.',
        ...(insights ? [`<insights>\n${insights}\n</insights>`] : []),
        ...(override?.lesson ? [`<lesson>${override.lesson}</lesson>`] : []),
      ].join('\n');
      const messages: ChatMessage[] = [
        { role: 'system', content: system },
        ...users.map((u) => ({ role: 'user' as const, content: u.content })),
      ];
      const out: ReconstructedPrompt = {
        messages,
        tools: [],
        completion: { role: 'assistant', content: done.content },
        chatTemplateKwargs: { enable_thinking: false },
      };
      return out;
    },
  };
  return agent;
}

export interface FakeMemory extends MemoryApi {
  changes: InsightChange[];
  dreamed: { ids: string[]; dreamId: string }[];
}

export function fakeMemory(): FakeMemory {
  const m: FakeMemory = {
    changes: [],
    dreamed: [],
    recallFor: notUsed('recallFor'),
    profile: () => [],
    customInstructions: () => '',
    insightsAsOf: () => [],
    insightChanges(o) {
      return m.changes
        .filter((c) => (!o.undreamed || c.dreamed_in === null) && (o.since === undefined || c.created_at >= o.since))
        .sort((a, b) => a.created_at - b.created_at)
        .slice(0, o.limit ?? 1000);
    },
    markDreamed(ids, dreamId) {
      m.dreamed.push({ ids, dreamId });
      for (const c of m.changes) if (ids.includes(c.id)) c.dreamed_in = dreamId;
    },
  };
  return m;
}

export interface FakeRetriever extends Retriever {
  queries: string[];
  hits: RetrievedItem[];
}

export function fakeRetriever(): FakeRetriever {
  const r: FakeRetriever = {
    queries: [],
    hits: [],
    async search(q) {
      r.queries.push(q);
      return r.hits;
    },
    index() {},
  };
  return r;
}

export function fakeNotifier(): Notifier & { sent: NotificationDraft[]; fail: boolean } {
  const n = {
    sent: [] as NotificationDraft[],
    fail: false,
    async notify(d: NotificationDraft) {
      if (n.fail) throw new Error('push down');
      n.sent.push(d);
    },
  };
  return n;
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

export interface Harness {
  db: Db;
  clock: FakeClock;
  bus: EventBusControl;
  jobs: JobQueueControl;
  settings: SettingsRepo;
  chat: FakeChat;
  supervisor: FakeSupervisor;
  agent: FakeAgent;
  memory: FakeMemory;
  retriever: FakeRetriever;
  notifier: ReturnType<typeof fakeNotifier>;
  trainer: FakeTrainer;
  dataDir: string;
  dream: DreamModule;
  events: BusEvent[];
  logs: LogRecord[];
  close(): Promise<void>;
}

export interface HarnessOptions {
  outcome?: FakeTrainerOutcome;
  tuning?: Partial<DreamTuning>;
  dream?: Partial<Settings['dream']>;
  profile?: EngineProfile;
  /** Give the fake supervisor a live `profile()` and let Dream read it (no `profile` option). */
  supervisorProfile?: () => EngineProfile;
  start?: number;
  /** Start the module (boot recovery + tick loop). Default false: tests drive tick() themselves. */
  autoStart?: boolean;
  /** Reuse a database (restart tests). */
  db?: Db;
  dataDir?: string;
  /** Require the likelihood eval pack in `<data>/evals` as the container trainer does. */
  requireEvalPack?: boolean;
  verifySkippedNights?: boolean;
  requireBaseModel?: boolean;
  /** Override free disk bytes reader (defaults to 100 GiB in tests). */
  freeDiskBytes?: (dir: string) => number | null;
}

/** Small thresholds so a handful of seeded lessons can train. */
export const TEST_TUNING: Partial<DreamTuning> = {
  minLessons: 4,
  minScoredTokens: 40,
  minUserAnchors: 2,
  maxUserAnchors: 8,
};

export function harness(o: HarnessOptions = {}): Harness {
  const db = o.db ?? openDb();
  if (!o.db) migrate(db, { sources: [dbMigrationSource(), agentMigrationSource(), dreamMigrationSource()] });
  const clock = createFakeClock(o.start ?? T0);
  const { log, records: logs } = createMemoryLogger('info');
  const bus = createEventBus({ db, clock });
  const jobs = createJobQueue({ db, clock, log, backoff: () => 0 });
  const settings = createSettings({ db, clock });
  settings.set('timezone', 'UTC');
  if (o.dream) settings.set('dream', { ...settings.get('dream'), ...o.dream });
  const dataDir = o.dataDir ?? mkdtempSync(join(tmpdir(), 'ot-dream-'));
  const config = OtConfig.parse({ data_dir: dataDir });
  const chat = fakeChat();
  const supervisor = createFakeSupervisor({ clock });
  const agent = fakeAgent(db, clock);
  const memory = fakeMemory();
  const retriever = fakeRetriever();
  const notifier = fakeNotifier();
  const trainer = createFakeTrainer(dreamPaths(dataDir), { outcome: o.outcome ?? 'promote' });
  const events: BusEvent[] = [];
  bus.on('*', (e) => events.push(e));
  const profile = o.profile ?? 'standard';
  if (o.supervisorProfile) Object.assign(supervisor, { profile: o.supervisorProfile });
  const dream = createDream({
    db,
    bus,
    jobs,
    clock,
    log,
    settings,
    config,
    chat,
    supervisor,
    agent,
    memory,
    retriever,
    notifier,
    trainer,
    doctorRunner: trainer,
    ...(o.supervisorProfile ? {} : { profile: () => profile }),
    tuning: { ...TEST_TUNING, ...o.tuning },
    autoStart: o.autoStart ?? false,
    verifySkippedNights: o.verifySkippedNights ?? false,
    ...(o.requireEvalPack !== undefined ? { requireEvalPack: o.requireEvalPack } : {}),
    ...(o.requireBaseModel !== undefined ? { requireBaseModel: o.requireBaseModel } : {}),
    freeDiskBytes: o.freeDiskBytes ?? (() => 100 * 1024 ** 3),
  });
  return {
    db,
    clock,
    bus,
    jobs,
    settings,
    chat,
    supervisor,
    agent,
    memory,
    retriever,
    notifier,
    trainer,
    dataDir,
    dream,
    events,
    logs,
    async close() {
      await dream.stop();
      if (!o.dataDir) rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------------------
// Convo fixtures (the agent owns these tables; tests stand in for it)
// ---------------------------------------------------------------------------

let runSeq = 0;

export interface SeededMoment {
  runId: string;
  step: number;
  nodeId: number;
  userNodeId: number;
  threadId: number;
  at: number;
}

/** One user message answered by one assistant turn (run step 0, completion = the assistant node). */
export function addMoment(
  h: Pick<Harness, 'db'>,
  o: { at: number; user?: string; assistant?: string; thread?: number; trigger?: string; status?: string },
): SeededMoment {
  const thread = o.thread ?? 0;
  const runId = `run-${++runSeq}`;
  h.db
    .prepare('INSERT INTO runs(id, thread_id, trigger, status, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(runId, thread, o.trigger ?? 'user', o.status ?? 'ok', o.at - 1000, o.at);
  const userNodeId = addNode(h, {
    thread,
    role: 'user',
    content: o.user ?? 'Can you help me plan my week? I have a lot going on.',
    created_at: o.at - 1000,
  });
  const nodeId = addNode(h, {
    thread,
    role: 'assistant',
    run_id: runId,
    content:
      o.assistant ??
      'Sure! Here is a detailed plan for your week, starting with an overview of priorities, then a day by day breakdown with time blocks for focused work, errands and rest.',
    data: { step: 0 },
    created_at: o.at,
  });
  h.db
    .prepare('INSERT INTO run_steps(run_id, step, manifest, completion_node_id) VALUES (?, 0, ?, ?)')
    .run(runId, '{}', nodeId);
  return { runId, step: 0, nodeId, userNodeId, threadId: thread, at: o.at };
}

export function addNode(
  h: Pick<Harness, 'db'>,
  n: {
    thread?: number;
    role?: string;
    kind?: string;
    content: string;
    data?: unknown;
    status?: string;
    run_id?: string | null;
    created_at: number;
  },
): number {
  const r = h.db
    .prepare(
      'INSERT INTO nodes(thread_id, run_id, role, kind, content, data, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(
      n.thread ?? 0,
      n.run_id ?? null,
      n.role ?? 'user',
      n.kind ?? 'message',
      n.content,
      n.data === undefined ? null : JSON.stringify(n.data),
      n.status ?? 'ok',
      n.created_at,
    );
  return Number(r.lastInsertRowid);
}

let changeSeq = 0;

/** An insight change caused by the user's feedback right after a moment. */
export function addFeedbackChange(
  h: Pick<Harness, 'db' | 'memory'>,
  m: SeededMoment,
  feedback = 'Too long. Just give me three bullet points next time.',
): InsightChange {
  const fb = addNode(h, { thread: m.threadId, role: 'user', content: feedback, created_at: m.at + 60_000 });
  const c: InsightChange = {
    id: `chg-${++changeSeq}`,
    insight_id: `ins-${changeSeq}`,
    op: 'create',
    before_text: null,
    after_text: 'Prefers short plans of three bullet points.',
    cause_kind: 'feedback',
    cause_node_ids: [fb],
    created_at: m.at + 120_000,
    dreamed_in: null,
  };
  h.memory.changes.push(c);
  return c;
}

let lessonSeq = 0;

/** A pending, lint-clean lesson on a seeded moment. */
export function addLesson(
  h: Pick<Harness, 'dream'>,
  m: SeededMoment,
  o: {
    category?: LessonCategory;
    split?: LessonSplit;
    text?: string;
    dreamId?: string | null;
    source?: LessonSource;
    appliesTo?: number[];
    createdAt?: number;
  } = {},
): LessonRecord {
  return h.dream.store.insertLesson({
    id: `lesson-${++lessonSeq}`,
    dream_id: o.dreamId ?? null,
    moment_node_id: m.nodeId,
    moment_run_id: m.runId,
    moment_step: m.step,
    moment_at: m.at,
    insight_change_id: null,
    category: o.category ?? 'preference',
    text: o.text ?? 'When planning, lead with the three things that matter most.',
    applies_to: o.appliesTo ?? [],
    split: o.split ?? 'train',
    lint: { ok: true, overlap6: 0, post_moment_hits: [], too_long: false, reasons: [] },
    source: o.source ?? 'insight_change',
    source_ref: null,
    created_at: o.createdAt ?? m.at + 1,
  });
}

/**
 * A trainable history: `lessons` pending train lessons on train-day moments, plus user messages on a
 * held-out day (authored personalization items) and a few untouched train-day moments (anchors).
 */
export function seedHistory(
  h: Harness,
  o: { lessons?: number; before?: number; categories?: LessonCategory[]; authored?: number } = {},
) {
  const before = o.before ?? h.clock.now();
  const train = noonOf('train', before - HOUR);
  const heldout = noonOf('heldout', before - HOUR);
  const moments: SeededMoment[] = [];
  const lessons: LessonRecord[] = [];
  const cats = o.categories ?? ['preference', 'voice', 'intent', 'tool_use'];
  for (let i = 0; i < (o.lessons ?? 6); i++) {
    const m = addMoment(h, { at: train - (i + 1) * 10 * MIN });
    moments.push(m);
    lessons.push(addLesson(h, m, { category: cats[i % cats.length] as LessonCategory }));
  }
  // Enough held-out authored items for the gate to judge authorship_margin (MIN_JUDGE_ITEMS).
  const authored: SeededMoment[] = [];
  for (let i = 0; i < (o.authored ?? 5); i++) {
    authored.push(
      addMoment(h, {
        at: heldout - i * 10 * MIN,
        user: `hey can u move my dentist thing to thurs, ${i} pm works best tbh`,
        assistant: 'Done, I moved your dentist appointment to Thursday afternoon.',
      }),
    );
  }
  // Untouched train-day moments: the user_unchanged anchors.
  const untouched: SeededMoment[] = [];
  for (let i = 0; i < 3; i++) {
    untouched.push(
      addMoment(h, {
        at: train - (i + 1) * 7 * MIN - 2 * HOUR,
        user: `what's the weather like on saturday ${i}`,
        assistant: 'Sunny with a light breeze, around 18°C.',
      }),
    );
  }
  return { moments, lessons, authored, untouched, train, heldout };
}

/** Settle pending microtasks and immediate callbacks. */
export const flush = () => new Promise<void>((r) => setImmediate(r));
