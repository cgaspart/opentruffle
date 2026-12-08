/**
 * The messaging connectors running inside the real apps runtime: built-in install with the
 * connector's own install steps, background cycles through `runCycle`, cursor persistence, tool
 * discovery and calls by qualified name.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type AppsModule, appsMigrationSource, createApps, staticKeySource } from '@opentruffle/apps';
import { dbMigrationSource, migrate, openDb } from '@opentruffle/db';
import {
  createEventBus,
  createFakeClock,
  createJobQueue,
  createMemoryLogger,
  createSettings,
  newId,
} from '@opentruffle/kernel';
import {
  type BuiltinApp,
  type Card,
  type ContextItemDraft,
  OtConfig,
  type Schedule,
  type Scheduler,
} from '@opentruffle/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDiscordApp } from '../../src/discord/index.js';
import { createSlackApp } from '../../src/slack/index.js';
import { createTelegramApp } from '../../src/telegram/index.js';
import { FakeDiscord } from './fake-discord.js';
import { FakeSlack } from './fake-slack.js';
import { FakeTelegram } from './fake-telegram.js';
import { type MockHttp, mockHttp, toolCtx } from './helpers.js';

const NOW = Date.parse('2026-12-08T12:00:00Z');

interface Rig {
  apps: AppsModule;
  items: ContextItemDraft[];
  schedules: Schedule[];
  cleanup(): Promise<void>;
}

function rig(builtinApps: BuiltinApp[], fetchFn: typeof fetch): Rig {
  const db = openDb();
  migrate(db, { sources: [dbMigrationSource(), appsMigrationSource()] });
  const clock = createFakeClock(NOW);
  const { log } = createMemoryLogger('silent');
  const dataDir = mkdtempSync(join(tmpdir(), 'ot-connectors-apps-'));
  const items: ContextItemDraft[] = [];
  const schedules: Schedule[] = [];
  const cards = new Map<string, Card>();
  const scheduler: Scheduler = {
    start() {},
    stop() {},
    create(c) {
      const s = {
        id: newId(),
        owner: c.owner ?? 'user',
        app_id: c.app_id ?? null,
        name: c.name,
        kind: c.spec.kind,
        spec: c.spec,
        action: c.action,
        gate_tool: null,
        enabled: true,
        next_run_at: null,
        last_run_at: null,
        last_status: null,
        created_at: clock.now(),
      } as Schedule;
      schedules.push(s);
      return s;
    },
    remove() {},
    async runNow() {
      return { runId: null, jobId: null };
    },
    reminder() {
      throw new Error('unused');
    },
  };
  const apps = createApps({
    db,
    bus: createEventBus({ db, clock }),
    jobs: createJobQueue({ db, clock, log }),
    clock,
    log,
    settings: createSettings({ db, clock }),
    config: OtConfig.parse({ data_dir: dataDir, dev: true, server: { public_url: 'https://box.example.ts.net' } }),
    sink: {
      async submit(item) {
        items.push(item);
      },
    },
    notifier: { async notify() {} },
    scheduler,
    cards: {
      upsert: (d) => {
        const c = { ...d, id: newId() } as unknown as Card;
        cards.set(c.id, c);
        return c;
      },
      remove: (id) => cards.delete(id),
      active: () => [...cards.values()],
    },
    builtinApps,
    fetch: fetchFn,
    vaultKeys: [staticKeySource(Buffer.alloc(32, 7))],
    podmanRunner: null,
  });
  return {
    apps,
    items,
    schedules,
    async cleanup() {
      await apps.close();
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

async function install(m: AppsModule, bundleId: string, label: string, answers: Record<string, string>) {
  const s = await m.install({ source: bundleId, label });
  const asking = (await m.installer.settled(s.id))!;
  expect(asking.prompt?.type).toBe('form');
  await m.installer.answer(s.id, answers);
  const done = (await m.installer.settled(s.id))!;
  expect(done.status).toBe('done');
  return done.connection_id!;
}

let http: MockHttp;
let r: Rig | undefined;

beforeEach(() => {
  http = mockHttp();
});

afterEach(async () => {
  await r?.cleanup();
  r = undefined;
  await http.close();
});

describe('messaging connectors in the apps runtime', () => {
  it('slack: installs per workspace, cycles into the sink and serves qualified tools', async () => {
    const slack = new FakeSlack(http);
    r = rig([createSlackApp({ now: () => NOW })], http.fetch);
    const id = await install(r.apps, 'dev.opentruffle.slack', 'Acme', { user_token: 'xoxp-test-token', channels: '' });

    expect(r.schedules.filter((x) => x.owner === 'app')).toEqual([
      expect.objectContaining({
        owner: 'app',
        spec: { kind: 'interval', every: '5m' },
        action: { type: 'app_cycle', connection_id: id },
      }),
    ]);
    const res = await r.apps.runCycle(id);
    expect(res).toMatchObject({ items: 7, auth_failure: false });
    expect(r.items.every((i) => i.app_id === 'dev.opentruffle.slack' && i.connection_id === id)).toBe(true);
    expect(r.apps.repo.state(id)?.cursor).toBe(res.cursor);

    const tools = r.apps.repo.tools({ connectionId: id }).map((t) => t.qualified_name);
    expect(tools).toContain('slack.acme.send_message');
    expect(tools).toContain('slack.acme.read_messages');
    const read = await r.apps.callTool('slack.acme.read_messages', { channel: '#design' }, toolCtx());
    expect(read.isError).toBeFalsy();
    expect(read.content).toContain('New mocks are up');

    // A revoked token three cycles in a row pauses the connection (A5).
    slack.ws.token = 'xoxp-rotated';
    for (let i = 0; i < 3; i++) expect(await r.apps.runCycle(id)).toMatchObject({ auth_failure: true });
    expect(r.apps.repo.connection(id)).toMatchObject({ status: 'needs_auth' });
  });

  it('telegram: installs with a bot token and keeps its log in the connection data dir', async () => {
    new FakeTelegram(http);
    r = rig([createTelegramApp()], http.fetch);
    const id = await install(r.apps, 'dev.opentruffle.telegram', 'Personal bot', {
      bot_token: '123456:TEST-token',
      allowed_chats: '',
    });
    expect(await r.apps.runCycle(id)).toMatchObject({ items: 6, cursor: '500105' });
    const list = await r.apps.callTool('telegram.personal-bot.list_chats', {}, toolCtx());
    expect(list.content).toContain('DM with Ana Silva (@anasilva)');
  });

  it('discord: installs with a bot token and cycles', async () => {
    new FakeDiscord(http);
    r = rig([createDiscordApp({ now: () => NOW, retries: 0 })], http.fetch);
    const id = await install(r.apps, 'dev.opentruffle.discord', 'Makers', { bot_token: 'discord-bot-token' });
    expect(await r.apps.runCycle(id)).toMatchObject({ items: 5, auth_failure: false });
    const servers = await r.apps.callTool('discord.makers.list_servers', {}, toolCtx());
    expect(servers.content).toContain('Makers');
  });
});
