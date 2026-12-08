import { createHash, sign as cryptoSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Db, dbMigrationSource, migrate, openDb } from '@opentruffle/db';
import {
  createEventBus,
  createFakeClock,
  createJobQueue,
  createMemoryLogger,
  createSettings,
  type EventBusControl,
  type FakeClock,
  newId,
} from '@opentruffle/kernel';
import {
  type AppsDeps,
  type BuiltinApp,
  type BusEvent,
  type Card,
  type CardDraft,
  type CardStore,
  type ContextItemDraft,
  type ContextSink,
  type JobQueueControl,
  type NotificationDraft,
  type Notifier,
  OtConfig,
  type Schedule,
  type Scheduler,
  type SettingsRepo,
  type ToolCtx,
} from '@opentruffle/shared';
import {
  type AppsModule,
  type AppsModuleDeps,
  type AppsOptions,
  appsMigrationSource,
  createApps,
  staticKeySource,
} from '../src/index.js';

export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
export const TEMPLATE_DIR = join(REPO_ROOT, 'templates/app-python');
export const SDK_SRC = join(REPO_ROOT, 'sdk/python/opentruffle_app/src');
export const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));

export interface FakeCards extends CardStore {
  cards: Map<string, Card>;
}

export function fakeCards(clock: { now(): number }): FakeCards {
  const cards = new Map<string, Card>();
  return {
    cards,
    upsert(d: CardDraft) {
      const existing = [...cards.values()].find((c) => d.dedupe_key && c.dedupe_key === d.dedupe_key);
      const now = clock.now();
      const card: Card = {
        id: existing?.id ?? newId(),
        kind: d.kind,
        app_id: d.app_id ?? null,
        connection_id: d.connection_id ?? null,
        title: d.title,
        body: d.body ?? null,
        data: (d.data ?? {}) as Card['data'],
        actions: (d.actions ?? []) as Card['actions'],
        live: null,
        priority: d.priority ?? 50,
        score: 0,
        dedupe_key: d.dedupe_key ?? null,
        thread_id: null,
        source_context_ids: [],
        state: 'active',
        engaged_at: null,
        created_at: existing?.created_at ?? now,
        updated_at: now,
        expires_at: null,
      };
      cards.set(card.id, card);
      return card;
    },
    remove(id) {
      cards.delete(id);
    },
    active: () => [...cards.values()],
  };
}

export interface FakeScheduler extends Scheduler {
  schedules: Map<string, Schedule>;
}

/** A scheduler that keeps schedules in memory and mirrors them into the `schedules` table like the real one. */
export function fakeScheduler(clock: { now(): number }, db?: Db): FakeScheduler {
  const schedules = new Map<string, Schedule>();
  const make = (s: Partial<Schedule> & Pick<Schedule, 'name' | 'spec' | 'action'>): Schedule => ({
    id: newId(),
    owner: 'user',
    app_id: null,
    kind: s.spec.kind,
    gate_tool: null,
    enabled: true,
    next_run_at: null,
    last_run_at: null,
    last_status: null,
    created_at: clock.now(),
    ...s,
  });
  return {
    schedules,
    start() {},
    stop() {},
    create(c) {
      const s = make({
        name: c.name,
        spec: c.spec,
        action: c.action,
        owner: c.owner ?? 'user',
        app_id: c.app_id ?? null,
        enabled: c.enabled ?? true,
      } as Schedule);
      schedules.set(s.id, s);
      db?.prepare(
        'INSERT INTO schedules(id, owner, app_id, name, kind, spec, action, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        s.id,
        s.owner,
        s.app_id,
        s.name,
        s.kind,
        JSON.stringify(s.spec),
        JSON.stringify(s.action),
        s.enabled ? 1 : 0,
        s.created_at,
      );
      return s;
    },
    remove(id) {
      schedules.delete(id);
      db?.prepare('DELETE FROM schedules WHERE id = ?').run(id);
    },
    async runNow() {
      return { runId: null, jobId: null };
    },
    reminder() {
      throw new Error('not used by apps');
    },
  };
}

/** A ContextSink that writes context_items the way proactive's sink does (dedupe on external_id). */
export function dbSink(db: Db, clock: { now(): number }): ContextSink & { items: ContextItemDraft[] } {
  const items: ContextItemDraft[] = [];
  return {
    items,
    async submit(item) {
      items.push(item);
      db.prepare(
        `INSERT OR IGNORE INTO context_items(id, app_id, connection_id, external_id, content, uris, priority, occurred_at, ingested_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        newId(),
        item.app_id,
        item.connection_id ?? null,
        item.external_id ?? null,
        item.content,
        JSON.stringify(item.uris ?? []),
        item.priority ?? 'normal',
        item.occurred_at ?? null,
        clock.now(),
      );
    },
  };
}

export interface Harness extends AppsDeps {
  db: Db;
  bus: EventBusControl;
  jobs: JobQueueControl;
  clock: FakeClock;
  settings: SettingsRepo;
  events: BusEvent[];
  notifications: NotificationDraft[];
  cards: FakeCards;
  scheduler: FakeScheduler;
  sink: ContextSink & { items: ContextItemDraft[] };
  dataDir: string;
  cleanup(): void;
}

export function harness(o: { builtinApps?: BuiltinApp[]; start?: number; dev?: boolean } = {}): Harness {
  const db = openDb();
  migrate(db, { sources: [dbMigrationSource(), appsMigrationSource()] });
  const clock = createFakeClock(o.start ?? Date.UTC(2026, 11, 8, 12, 0));
  const { log } = createMemoryLogger('silent');
  const bus = createEventBus({ db, clock });
  const jobs = createJobQueue({ db, clock, log });
  const settings = createSettings({ db, clock });
  const dataDir = mkdtempSync(join(tmpdir(), 'ot-apps-'));
  const config = OtConfig.parse({
    data_dir: dataDir,
    dev: o.dev ?? true,
    server: { public_url: 'https://box.example.ts.net', port: 8443 },
  });
  const events: BusEvent[] = [];
  bus.on('*', (e) => events.push(e));
  const notifications: NotificationDraft[] = [];
  const notifier: Notifier = {
    async notify(n) {
      notifications.push(n);
    },
  };
  return {
    db,
    bus,
    jobs,
    clock,
    settings,
    config,
    log,
    events,
    notifications,
    notifier,
    cards: fakeCards(clock),
    scheduler: fakeScheduler(clock, db),
    sink: dbSink(db, clock),
    builtinApps: o.builtinApps ?? [],
    dataDir,
    cleanup: () => rmSync(dataDir, { recursive: true, force: true }),
  };
}

export const TEST_VAULT_KEY = Buffer.alloc(32, 7);

/** A fetch that reaches loopback only and fails like an unreachable network otherwise. */
export const offlineFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return fetch(input, init);
  throw new TypeError(`fetch failed: offline test (${url.href})`);
};

/** createApps with a static vault key, no Podman and an offline fetch unless overridden. */
export function apps(h: Harness, o: AppsOptions & Pick<AppsModuleDeps, 'convo'> = {}): AppsModule {
  return createApps({
    ...h,
    fetch: offlineFetch,
    vaultKeys: [staticKeySource(TEST_VAULT_KEY)],
    podmanRunner: null,
    ...o,
  });
}

/** Poll until `fn` returns a truthy value (real time; for child processes and sockets). */
export async function until<T>(fn: () => T | Promise<T>, timeoutMs = 15_000, what = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** A minisign key pair implemented from the format spec, to sign fixtures in tests. */
export function minisignKeys(keyId = randomBytes(8)) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ format: 'der', type: 'spki' }).subarray(12);
  const pubLine = Buffer.concat([Buffer.from('Ed'), keyId, rawPub]).toString('base64');
  return {
    keyId,
    publicKey: `untrusted comment: minisign public key ${keyId.toString('hex').toUpperCase()}\n${pubLine}\n`,
    sign(data: Buffer, o: { prehash?: boolean; trustedComment?: string } = {}): string {
      const prehash = o.prehash ?? true;
      const message = prehash ? createHash('blake2b512').update(data).digest() : data;
      const signature = cryptoSign(null, message, privateKey);
      const tc = o.trustedComment ?? `timestamp:${Math.floor(Date.now() / 1000)}\tfile:index.json`;
      const globalSig = cryptoSign(null, Buffer.concat([signature, Buffer.from(tc)]), privateKey);
      return [
        'untrusted comment: signature from minisign secret key',
        Buffer.concat([Buffer.from(prehash ? 'ED' : 'Ed'), keyId, signature]).toString('base64'),
        `trusted comment: ${tc}`,
        globalSig.toString('base64'),
        '',
      ].join('\n');
    },
  };
}

export function toolCtx(o: Partial<ToolCtx> = {}): ToolCtx & { progressLog: string[] } {
  const progressLog: string[] = [];
  return {
    runId: 'run-test',
    threadId: 1,
    trigger: 'user',
    signal: new AbortController().signal,
    progress: (m) => progressLog.push(m),
    progressLog,
    ...o,
  };
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
