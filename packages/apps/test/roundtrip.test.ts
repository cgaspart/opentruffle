import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AppsModule, createProcessRunner, http } from '../src/index.js';
import { apps, type Harness, harness, SDK_SRC, TEMPLATE_DIR, toolCtx } from './helpers.js';

// The §4.9 integration test: the example Python app (templates/app-python, built with the SDK in
// sdk/python) installed from a local path, run by the ProcessRunner and spoken to over real MCP.

describe('process runner MCP round trip with the Python template app', () => {
  let h: Harness;
  let m: AppsModule;
  let core: Server;
  let connectionId: string;

  beforeAll(async () => {
    h = harness();
    // A real HTTP listener for core, so the app's submit_text (POST /api/apps/context) works too.
    let routes: ReturnType<typeof http> | undefined;
    core = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const path = url.pathname.replace(/^\/api/, '');
      const r = await routes!.request(path + url.search, {
        method: req.method ?? 'GET',
        headers: req.headers as Record<string, string>,
        ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
      });
      res.writeHead(r.status, Object.fromEntries(r.headers));
      res.end(Buffer.from(await r.arrayBuffer()));
    });
    await new Promise<void>((resolve) => core.listen(0, '127.0.0.1', resolve));
    const port = (core.address() as AddressInfo).port;
    m = apps(h, {
      processRunner: createProcessRunner({ baseEnv: { PYTHONPATH: SDK_SRC }, log: h.log }),
      coreUrl: { process: `http://127.0.0.1:${port}` },
    });
    routes = http({ ...h, apps: m });
  });

  afterAll(async () => {
    await m?.close();
    await new Promise((r) => core?.close(r));
    h?.cleanup();
  });

  it('installs from a local path through the form step', async () => {
    const started = await m.install({ source: TEMPLATE_DIR, label: 'Personal' });
    expect(started.app_id === '' || started.app_id === 'dev.opentruffle.example.hello').toBe(true);
    const asking = await m.installer.settled(started.id);
    expect(asking).toMatchObject({ status: 'awaiting_user', step_type: 'text' });
    expect(asking?.prompt).toEqual({
      type: 'form',
      fields: [{ id: 'name', label: 'What should Hello call you?', secret: false, placeholder: 'Ada' }],
    });

    await m.installer.answer(started.id, { name: '' });
    const rejected = await m.installer.settled(started.id);
    expect(rejected?.status).toBe('awaiting_user');
    expect(rejected?.error).toBe('What should Hello call you? is required');

    await m.installer.answer(started.id, { name: 'Ada' });
    const done = await m.installer.settled(started.id);
    expect(done?.error).toBeNull();
    expect(done?.status).toBe('done');
    expect(done?.prompt).toEqual({ type: 'welcome', markdown: expect.stringContaining('Hello is connected') });
    connectionId = done!.connection_id!;

    const app = m.repo.app('dev.opentruffle.example.hello')!;
    expect(app).toMatchObject({ name: 'Hello', version: '0.1.0', source: 'local', enabled: true });
    expect(m.repo.runtime(app.id)).toMatchObject({ runner: 'process', source_dir: TEMPLATE_DIR });
    const conn = m.repo.connection(connectionId)!;
    expect(conn).toMatchObject({ label: 'Personal', permission: 'read_write', status: 'ok' });
    // The app token lives in the vault only; the DB keeps its hash.
    const secrets = (await m.vault.get(conn.vault_ref!)) as { app_token: string };
    expect(secrets.app_token).toMatch(/^ot_app_/);
    expect(m.repo.state(connectionId)?.token_hash).not.toContain(secrets.app_token);
    expect(m.repo.state(connectionId)?.config).toEqual({ name: 'Ada' });
    // Background schedule from the manifest.
    const schedule = [...h.scheduler.schedules.values()].find((x) => x.owner === 'app')!;
    expect(schedule).toMatchObject({
      owner: 'app',
      app_id: app.id,
      spec: { kind: 'interval', every: '1h' },
      action: { type: 'app_cycle', connection_id: connectionId },
    });
    expect(h.events.some((e) => e.type === 'app.installed')).toBe(true);
  }, 60_000);

  it('populated tool_index from MCP tools/list', () => {
    const tools = m.repo.tools({ connectionId });
    expect(tools.map((t) => t.qualified_name).sort()).toEqual([
      'hello.personal.add_note',
      'hello.personal.greet',
      'hello.personal.list_notes',
    ]);
    const greet = tools.find((t) => t.name === 'greet')!;
    expect(greet.annotations).toEqual({ readOnlyHint: true, title: 'Greet' });
    expect(greet.description).toBe('Return a friendly greeting.');
    expect(greet.icon).toBe('hand-waving');
    const addNote = tools.find((t) => t.name === 'add_note')!;
    expect(addNote.input_schema).toMatchObject({ type: 'object', required: ['text'] });
  });

  it('calls tools over MCP with the app token, config and per-connection data', async () => {
    const ctx = toolCtx();
    expect(await m.callTool('hello.personal.greet', {}, ctx)).toEqual({ content: 'Hello, Ada!' });
    expect(await m.callTool('hello.personal.greet', { name: 'Grace' }, ctx)).toEqual({ content: 'Hello, Grace!' });

    const added = await m.callTool('hello.personal.add_note', { text: 'buy oat milk' }, ctx);
    expect(added.isError).toBeUndefined();
    expect(added.data).toMatchObject({ id: 1, text: 'buy oat milk' });
    const notesFile = join(h.dataDir, 'apps', 'dev.opentruffle.example.hello', 'data', 'connections', connectionId);
    expect(JSON.parse(readFileSync(join(notesFile, 'notes.json'), 'utf8'))).toHaveLength(1);
    const listed = await m.callTool('hello.personal.list_notes', {}, ctx);
    expect(listed.content).toContain('buy oat milk');

    const invalid = await m.callTool('hello.personal.add_note', { text: 42 }, ctx);
    expect(invalid).toMatchObject({ isError: true, content: expect.stringContaining('text: expected string') });
    const toolError = await m.callTool('hello.personal.add_note', { text: '   ' }, ctx);
    expect(toolError).toEqual({ content: 'a note needs some text', isError: true });
    expect(m.foreground.running()).toEqual([connectionId]);
  }, 30_000);

  it('the foreground server rejects callers without the app token', async () => {
    const fg = await m.foreground.acquire(connectionId);
    try {
      const res = await fetch(fg.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(res.status).toBe(401);
    } finally {
      await fg.release();
    }
  });

  it('runs a background cycle: JSONL context lands in the sink and state persists', async () => {
    const first = await m.runCycle(connectionId);
    expect(first).toEqual({ items: 1, auth_failure: false });
    const second = await m.runCycle(connectionId);
    expect(second.items).toBe(1);
    const rows = h.db
      .prepare(
        'SELECT content, external_id, priority, uris FROM context_items WHERE connection_id = ? ORDER BY external_id',
      )
      .all(connectionId);
    expect(rows).toEqual([
      {
        content: 'Hello app check-in #1 for Ada.',
        external_id: 'checkin-1',
        priority: 'low',
        uris: '["hello://checkin/1"]',
      },
      {
        content: 'Hello app check-in #2 for Ada.',
        external_id: 'checkin-2',
        priority: 'low',
        uris: '["hello://checkin/2"]',
      },
    ]);
    expect(h.sink.items.every((i) => i.app_id === 'dev.opentruffle.example.hello')).toBe(true);
    expect(m.repo.state(connectionId)).toMatchObject({ last_cycle_status: 'ok', last_error: null });
    const stateFile = join(
      h.dataDir,
      'apps',
      'dev.opentruffle.example.hello',
      'data',
      'connections',
      connectionId,
      'state.json',
    );
    expect(existsSync(stateFile)).toBe(true);
    expect(JSON.parse(readFileSync(stateFile, 'utf8'))).toEqual({ runs: 2 });
  }, 60_000);

  it('accepts POST /api/apps/context from the app with its token', async () => {
    const conn = m.repo.connection(connectionId)!;
    const { app_token } = (await m.vault.get(conn.vault_ref!)) as { app_token: string };
    const res = await m.submitContext(app_token, { content: 'pushed directly', external_id: 'direct-1' });
    expect(res).toMatchObject({ deduped: false });
    const again = await m.submitContext(app_token, { content: 'pushed directly', external_id: 'direct-1' });
    expect(again).toEqual({ id: (res as { id: string }).id, deduped: true });
    expect(await m.submitContext('ot_app_wrong', { content: 'x' })).toBe('unauthorized');
  });

  it('removing the connection stops its server and drops tools, schedule and secrets', async () => {
    const conn = m.repo.connection(connectionId)!;
    expect(await m.removeConnection(connectionId, { purgeData: true })).toBe(true);
    expect(m.foreground.running()).toEqual([]);
    expect(m.repo.tools({ connectionId })).toEqual([]);
    expect([...h.scheduler.schedules.values()].filter((x) => x.owner === 'app')).toEqual([]);
    expect(await m.vault.get(conn.vault_ref!)).toBeNull();
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM context_items WHERE connection_id = ?').get(connectionId)).toEqual({
      n: 0,
    });
  });
});
