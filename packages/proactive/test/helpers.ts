import { dbMigrationSource, migrate, openDb } from '@opentruffle/db';
import {
  createEventBus,
  createFakeClock,
  createIdGenerator,
  createJobQueue,
  createMemoryLogger,
  createSettings,
  type EventBusControl,
  type FakeClock,
  flushPromises,
  type LogRecord,
} from '@opentruffle/kernel';
import {
  type AgentApi,
  type BusEvent,
  type CallToolCtx,
  type CallToolResult,
  type ChatEngine,
  type ChatRequest,
  type ChatResult,
  type Insight,
  type JobQueueControl,
  type MemoryApi,
  type Node,
  type NodeDraft,
  type NotificationDraft,
  type Notifier,
  OtConfig,
  type ProfileEntry,
  type RetrievedItem,
  type Retriever,
  type RunOutcome,
  type RunStatus,
  type RunTrigger,
  type SendMessage,
  type Settings,
  type SettingsRepo,
  type SqlDb,
  type Thread,
  type ThreadCreate,
  type ToolProvider,
  type ToolResult,
} from '@opentruffle/shared';
import {
  createProactive,
  type ProactiveModule,
  type ProactiveOptions,
  proactiveMigrationSource,
} from '../src/index.js';

/** Tue 2026-12-08 12:00 UTC. */
export const T0 = Date.UTC(2026, 11, 8, 12, 0);
export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;

// ---------------------------------------------------------------------------
// Fake chat engine (scripted complete())
// ---------------------------------------------------------------------------

export interface ChatCall {
  req: ChatRequest;
  system: string;
  user: string;
}

export interface FakeChat extends ChatEngine {
  calls: ChatCall[];
  on(match: (c: ChatCall) => boolean, reply: (c: ChatCall) => unknown): void;
  fail: boolean;
}

const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((p: { type: string; text?: string }) => (p.type === 'text' ? (p.text ?? '') : '')).join('\n')
      : '';

export function fakeChat(): FakeChat {
  const handlers: { match: (c: ChatCall) => boolean; reply: (c: ChatCall) => unknown }[] = [];
  const chat: FakeChat = {
    calls: [],
    fail: false,
    on(match, reply) {
      handlers.unshift({ match, reply });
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
    // biome-ignore lint/correctness/useYield: streaming is not used by proactive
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

// ---------------------------------------------------------------------------
// Fake agent (AgentApi over the real threads table)
// ---------------------------------------------------------------------------

export interface StartedRun {
  id: string;
  threadId: number;
  trigger: RunTrigger;
  seed: NodeDraft[];
}

export interface FakeAgent extends AgentApi {
  runs: StartedRun[];
  sent: { threadId: number; msg: SendMessage; runId: string }[];
  appended: { id: number; threadId: number; node: NodeDraft }[];
  providers: ToolProvider[];
  toolCalls: { name: string; args: unknown; ctx: CallToolCtx }[];
  /** Answer AgentApi.callTool (default: a successful empty result). */
  toolHandler: (name: string, args: unknown, ctx: CallToolCtx) => CallToolResult | Promise<CallToolResult>;
  /** When set, runs finish as soon as they are waited on. */
  autoFinish: { status: RunStatus; finalText?: string | null; error?: string } | null;
  /** Finish a run (resolves waitRun). */
  finish(runId: string, status?: RunStatus, finalText?: string | null, error?: string): void;
  /** Execute a registered provider's tool directly (as the run loop would). */
  runTool(name: string, args: unknown, o?: { threadId?: number; trigger?: RunTrigger }): Promise<ToolResult>;
}

export function fakeAgent(db: SqlDb, clock: FakeClock): FakeAgent {
  let runSeq = 0;
  let nodeSeq = 1000;
  const waiters = new Map<string, { promise: Promise<RunOutcome>; resolve: (o: RunOutcome) => void }>();

  const outcome = (r: StartedRun, status: RunStatus, finalText: string | null, error?: string): RunOutcome => ({
    run: {
      id: r.id,
      thread_id: r.threadId,
      trigger: r.trigger,
      status,
      slot: null,
      adapter_id: null,
      started_at: clock.now(),
      ended_at: clock.now(),
      error: error ?? null,
      metrics: null,
    },
    finalText,
    nodes: [] as Node[],
  });

  const waiter = (id: string) => {
    let w = waiters.get(id);
    if (!w) {
      let resolve!: (o: RunOutcome) => void;
      const promise = new Promise<RunOutcome>((r) => {
        resolve = r;
      });
      w = { promise, resolve };
      waiters.set(id, w);
    }
    return w;
  };

  const thread = (id: number): Thread => {
    const r = db
      .prepare<{
        id: number;
        kind: Thread['kind'];
        title: string | null;
        parent_thread_id: number | null;
        parent_node_id: number | null;
        card_id: string | null;
        hidden: number;
        created_at: number;
        updated_at: number;
      }>(
        'SELECT id, kind, title, parent_thread_id, parent_node_id, card_id, hidden, created_at, updated_at FROM threads WHERE id = ?',
      )
      .get(id)!;
    return {
      ...r,
      hidden: r.hidden === 1,
      last_read_node_id: null,
      latest_node_id: null,
      unread_count: 0,
      slot_hint: null,
    };
  };

  const agent: FakeAgent = {
    runs: [],
    sent: [],
    appended: [],
    providers: [],
    toolCalls: [],
    autoFinish: null,
    toolHandler: () => ({ content: 'ok' }),

    async send(threadId, msg) {
      const runId = `run-${++runSeq}`;
      agent.runs.push({ id: runId, threadId, trigger: 'user', seed: [] });
      agent.sent.push({ threadId, msg, runId });
      return { nodeId: ++nodeSeq, runId };
    },
    async startRun(threadId, trigger, seed = []) {
      if (!db.prepare('SELECT 1 FROM threads WHERE id = ?').get(threadId))
        throw new Error(`thread ${threadId} not found`);
      const id = `run-${++runSeq}`;
      agent.runs.push({ id, threadId, trigger, seed });
      return id;
    },
    interrupt() {},
    appendNode(threadId, node) {
      const id = ++nodeSeq;
      agent.appended.push({ id, threadId, node });
      return id;
    },
    registerProvider(p) {
      agent.providers = agent.providers.filter((x) => x.id !== p.id);
      agent.providers.push(p);
    },
    createThread(t: ThreadCreate) {
      const now = clock.now();
      const r = db
        .prepare(
          `INSERT INTO threads(kind, title, parent_thread_id, parent_node_id, card_id, hidden, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          t.kind,
          t.title ?? null,
          t.parent_thread_id ?? null,
          t.parent_node_id ?? null,
          t.card_id ?? null,
          t.hidden ? 1 : 0,
          now,
          now,
        );
      return thread(Number(r.lastInsertRowid));
    },
    getThread(id) {
      return db.prepare('SELECT 1 FROM threads WHERE id = ?').get(id) ? thread(id) : undefined;
    },
    findThread(q) {
      const r = db
        .prepare<{ id: number }>(
          'SELECT id FROM threads WHERE (? IS NULL OR card_id = ?) AND (? IS NULL OR kind = ?) ORDER BY id LIMIT 1',
        )
        .get(q.card_id ?? null, q.card_id ?? null, q.kind ?? null, q.kind ?? null);
      return r ? thread(r.id) : undefined;
    },
    async callTool(name, args, ctx) {
      agent.toolCalls.push({ name, args, ctx });
      return agent.toolHandler(name, args, ctx);
    },
    async waitRun(runId) {
      const r = agent.runs.find((x) => x.id === runId);
      if (!r) throw new Error(`unknown run ${runId}`);
      if (agent.autoFinish) {
        const f = agent.autoFinish;
        return outcome(r, f.status, f.finalText ?? null, f.error);
      }
      return waiter(runId).promise;
    },
    finish(runId, status = 'ok', finalText = null, error) {
      const r = agent.runs.find((x) => x.id === runId);
      if (!r) throw new Error(`unknown run ${runId}`);
      waiter(runId).resolve(outcome(r, status, finalText, error));
    },
    async reconstructPrompt() {
      throw new Error('not used');
    },
    notePresence() {},
    updateNode() {
      throw new Error('not used');
    },
    runTool(name, args, o = {}) {
      for (const p of agent.providers) {
        const t = p.tools({ threadKind: 'bulletin' }).find((x) => x.name === name);
        if (t) {
          return t.execute(args, {
            runId: 'run-tool',
            threadId: o.threadId ?? 0,
            trigger: o.trigger ?? 'user',
            signal: new AbortController().signal,
            progress() {},
          });
        }
      }
      throw new Error(`no tool ${name}`);
    },
  };
  return agent;
}

// ---------------------------------------------------------------------------
// Other fakes
// ---------------------------------------------------------------------------

export interface FakeMemory extends MemoryApi {
  profileEntries: ProfileEntry[];
  insights: string[];
}

export function fakeMemory(clock: FakeClock): FakeMemory {
  const m: FakeMemory = {
    profileEntries: [],
    insights: [],
    async recallFor() {
      return { memories: [], history: [], tokens: 0, text: '', memory_ids: [] };
    },
    insightsAsOf() {
      return m.insights.map(
        (text, i): Insight => ({
          id: `ins-${i}`,
          text,
          scope: 'global',
          scope_ref: null,
          created_at: clock.now(),
          updated_at: clock.now(),
          retired_at: null,
        }),
      );
    },
    profile: () => m.profileEntries,
    customInstructions: () => '',
    insightChanges: () => [],
    markDreamed() {},
  };
  return m;
}

export interface FakeRetriever extends Retriever {
  indexed: { owner: { type: string; id: string }; text: string }[];
  hits: RetrievedItem[];
  searches: string[];
}

export function fakeRetriever(): FakeRetriever {
  const r: FakeRetriever = {
    indexed: [],
    hits: [],
    searches: [],
    async search(q) {
      r.searches.push(q);
      return r.hits;
    },
    index(owner, text) {
      r.indexed.push({ owner, text });
    },
  };
  return r;
}

export function fakeNotifier(): Notifier & { sent: NotificationDraft[] } {
  const sent: NotificationDraft[] = [];
  return {
    sent,
    async notify(n) {
      sent.push(n);
    },
  };
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

export interface Harness {
  db: SqlDb;
  clock: FakeClock;
  bus: EventBusControl;
  jobs: JobQueueControl;
  settings: SettingsRepo;
  chat: FakeChat;
  agent: FakeAgent;
  memory: FakeMemory;
  retriever: FakeRetriever;
  notifier: ReturnType<typeof fakeNotifier>;
  events: BusEvent[];
  logs: LogRecord[];
  p: ProactiveModule;
}

export function harness(
  o: ProactiveOptions & { start?: number; settings?: Partial<Settings>; startScheduler?: boolean } = {},
): Harness {
  const db = openDb();
  migrate(db, { sources: [dbMigrationSource(), proactiveMigrationSource()] });
  const clock = createFakeClock(o.start ?? T0);
  const { log, records } = createMemoryLogger('debug');
  const bus = createEventBus({ db, clock, log });
  const jobs = createJobQueue({ db, clock, log, newId: createIdGenerator(clock), backoff: () => 0 });
  const settings = createSettings({ db, clock, log, ...(o.settings ? { seed: o.settings } : {}) });
  const chat = fakeChat();
  const agent = fakeAgent(db, clock);
  const memory = fakeMemory(clock);
  const retriever = fakeRetriever();
  const notifier = fakeNotifier();
  const events: BusEvent[] = [];
  bus.on('*', (e) => events.push(e));
  const { start: _s, settings: _st, startScheduler, ...opts } = o;
  const p = createProactive({
    db,
    bus,
    jobs,
    clock,
    log,
    settings,
    config: OtConfig.parse({}),
    agent,
    retriever,
    memory,
    notifier,
    chat,
    ...opts,
  });
  if (startScheduler) p.start();
  // The job queue is not started (its poll timer would fire on every FakeClock advance);
  // tests run jobs with `jobs.drain()`.
  return { db, clock, bus, jobs, settings, chat, agent, memory, retriever, notifier, events, logs: records, p };
}

/** Let async work triggered by timers settle. */
export async function settle(times = 5): Promise<void> {
  for (let i = 0; i < times; i++) await flushPromises();
}

export const eventsOf = <T extends BusEvent['type']>(h: Pick<Harness, 'events'>, type: T) =>
  h.events.filter((e): e is Extract<BusEvent, { type: T }> => e.type === type);

export const jobsOf = (h: Pick<Harness, 'jobs'>, type: string) => h.jobs.list({ type });
