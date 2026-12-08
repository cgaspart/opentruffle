import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Agent, agentMigrationSource, createAgent } from '@opentruffle/agent';
import { dbMigrationSource, migrate, openDb } from '@opentruffle/db';
import {
  createEventBus,
  createFakeClock,
  createIdGenerator,
  createJobQueue,
  createMemoryLogger,
  createSettings,
} from '@opentruffle/kernel';
import {
  type AppsApi,
  type ChatEngine,
  type ContextItemDraft,
  type NotificationDraft,
  OtConfig,
  type SettingsRepo,
  type SqlDb,
  THREAD_IDS,
  type ToolCtx,
} from '@opentruffle/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createProcessRunner, createSandbox, type SandboxModule } from '../src/index.js';
import { hasPython } from './helpers.js';

// Sandbox RPC through the real agent: tool_run → Python → ot.call_tool → agent.callTool →
// PermissionGate (§4.3) → app tool / built-in, with the decisions written to audit_log.

const noChat: ChatEngine = {
  chat: () => {
    throw new Error('no model in this test');
  },
  complete: async () => {
    throw new Error('no model in this test');
  },
  saveSlot: async () => {},
  restoreSlot: async () => false,
  setAdapterScales: async () => {},
  health: async () => ({ status: 'ok' }) as never,
};

function seedApp(db: SqlDb, permission: string) {
  db.prepare(
    "INSERT INTO apps(id, name, version, source, manifest, installed_at, updated_at) VALUES ('shop', 'Shop', '1.0.0', 'builtin', '{}', 1, 1)",
  ).run();
  db.prepare(
    "INSERT INTO connections(id, app_id, label, permission, created_at) VALUES ('me', 'shop', 'Me', ?, 1)",
  ).run(permission);
  const ins = db.prepare(
    'INSERT INTO tool_index(qualified_name, app_id, connection_id, name, description, input_schema, annotations, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1)',
  );
  const obj = { type: 'object', properties: { item: { type: 'string' } }, required: ['item'] };
  ins.run('shop.me.search', 'shop', 'me', 'search', 'Search products', JSON.stringify(obj), '{"readOnlyHint":true}');
  ins.run('shop.me.add_to_cart', 'shop', 'me', 'add_to_cart', 'Add to cart', JSON.stringify(obj), '{}');
}

describe.skipIf(!hasPython)('sandbox RPC through the agent and the permission gate', () => {
  let db: ReturnType<typeof openDb>;
  let agent: Agent;
  let sandbox: SandboxModule;
  let settings: SettingsRepo;
  let dataDir: string;
  const appCalls: { name: string; args: unknown; ctx: ToolCtx }[] = [];
  const notes: NotificationDraft[] = [];
  const items: ContextItemDraft[] = [];

  const setup = (permission: string) => {
    seedApp(db, permission);
  };

  beforeEach(async () => {
    appCalls.length = 0;
    db = openDb();
    migrate(db, { sources: [dbMigrationSource(), agentMigrationSource()] });
    const clock = createFakeClock(Date.UTC(2026, 11, 8, 12));
    const { log } = createMemoryLogger('silent');
    const bus = createEventBus({ db, clock, log });
    const jobs = createJobQueue({ db, clock, log, newId: createIdGenerator(clock) });
    settings = createSettings({ db, clock, log });
    dataDir = mkdtempSync(join(tmpdir(), 'ot-sandbox-int-'));
    const config = OtConfig.parse({ data_dir: dataDir });
    const apps: AppsApi = {
      vault: { get: async () => null, put: async () => {}, delete: async () => {} },
      runCycle: async () => ({ ingested: 0 }) as never,
      connections: () => [],
      async callTool(name, args, ctx) {
        appCalls.push({ name, args, ctx });
        return { content: `${name} ok`, data: { name, args } };
      },
    };
    agent = createAgent({
      db,
      bus,
      jobs,
      clock,
      log,
      settings,
      config,
      chat: noChat,
      apps,
      blobsDir: join(dataDir, 'blobs'),
      recover: false,
    });
    sandbox = createSandbox({
      db,
      bus,
      jobs,
      clock,
      log,
      settings,
      config,
      agent,
      gate: agent.gate,
      apps,
      notifier: { notify: async (n) => void notes.push(n) },
      sink: { submit: async (i) => void items.push(i) },
      runner: createProcessRunner(),
      bundledSkillDirs: [],
    });
    agent.registerProvider(sandbox.provider);
    const saved = await sandbox.create({
      name: 'shopper',
      description: 'search, then add to cart',
      schema: { type: 'object', properties: { item: { type: 'string' } }, required: ['item'] },
      code: [
        'def run(args, ot):',
        '    found = ot.call_tool("shop.me.search", {"item": args["item"]}).json()',
        '    try:',
        '        added = str(ot.call_tool("shop.me.add_to_cart", {"item": args["item"]}))',
        '    except ot.ToolError as e:',
        '        added = "error: " + e.content',
        '    except ot.ApprovalRequired as e:',
        '        added = "approval: " + e.approval_id',
        '    return {"found": found, "added": added}',
      ].join('\n'),
    });
    expect(saved.isError).toBeFalsy();
  });

  afterEach(async () => {
    await agent.stop();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const runTool = (trigger: ToolCtx['trigger']) =>
    agent.callTool(
      'tool_run',
      { name: 'shopper', args: { item: 'tea' } },
      { runId: 'r1', threadId: THREAD_IDS.main, trigger },
    );

  it('read_only: reads run, writes are denied by the gate', async () => {
    setup('read_only');
    const r = await runTool('user');
    expect('content' in r && r.data).toEqual({
      found: { name: 'shop.me.search', args: { item: 'tea' } },
      added: 'error: blocked by permission (read_only)',
    });
    expect(appCalls.map((c) => c.name)).toEqual(['shop.me.search']);
    const decisions = db
      .prepare(
        "SELECT target, json_extract(details, '$.decision') AS d FROM audit_log WHERE action = 'tool.permission' ORDER BY id",
      )
      .all();
    expect(decisions).toEqual([
      { target: 'tool_run', d: 'allow' },
      { target: 'shop.me.search', d: 'allow' },
      { target: 'shop.me.add_to_cart', d: 'deny' },
    ]);
  });

  it('read_write: the write runs for a user-triggered run', async () => {
    setup('read_write');
    const r = await runTool('user');
    expect('content' in r && (r.data as { added: string }).added).toBe('shop.me.add_to_cart ok');
    expect(appCalls.map((c) => c.name)).toEqual(['shop.me.search', 'shop.me.add_to_cart']);
  });

  it('read_write under a schedule: the write is parked on an approval', async () => {
    setup('read_write');
    const r = await runTool('schedule');
    const added = 'content' in r ? (r.data as { added: string }).added : '';
    expect(added).toMatch(/^approval: /);
    const approval = db.prepare('SELECT tool, state, reason FROM approvals').get();
    expect(approval).toEqual({
      tool: 'shop.me.add_to_cart',
      state: 'pending',
      reason: 'proactive writes need approval',
    });
    expect(appCalls.map((c) => c.name)).toEqual(['shop.me.search']);
  });

  it('a self-authored tool works as a schedule gate: called by name with {} (§4.10)', async () => {
    setup('read_only');
    const saved = await sandbox.create({
      name: 'tea_in_stock',
      description: 'gate: wake when tea is in stock',
      schema: { type: 'object', properties: {} },
      code: [
        'def run(args, ot):',
        '    found = ot.call_tool("shop.me.search", {"item": "tea"}).json()',
        '    return {"wake": bool(found), "context": "tea: " + found["name"]}',
      ].join('\n'),
    });
    expect(saved.isError).toBeFalsy();
    // What the proactive scheduler's runGate does: agent.callTool(gate_tool, {}) under a schedule.
    const r = await agent.callTool(
      'tea_in_stock',
      {},
      { runId: 'schedule:s1:r1:gate', threadId: THREAD_IDS.system, trigger: 'schedule' },
    );
    expect(r).not.toHaveProperty('approval');
    expect('content' in r && r.isError).toBeFalsy();
    expect('content' in r && r.data).toEqual({ wake: true, context: 'tea: shop.me.search' });
    sandbox.setEnabled('tea_in_stock', false);
    const off = await agent.callTool(
      'tea_in_stock',
      {},
      { runId: 'schedule:s1:r2:gate', threadId: THREAD_IDS.system, trigger: 'schedule' },
    );
    expect(off).toMatchObject({ isError: true, content: expect.stringContaining('disabled') });
  });

  it('tool_create always needs approval through the agent', async () => {
    setup('read_write');
    const r = await agent.callTool(
      'tool_create',
      { name: 'x', description: 'x', schema: {}, code: 'def run(args, ot):\n    return 1\n' },
      { runId: 'r2', threadId: THREAD_IDS.main, trigger: 'user' },
    );
    expect('approval' in r).toBe(true);
    expect(sandbox.store.get('x')).toBeUndefined();
  });
});
