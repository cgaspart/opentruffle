import type { AppsApi, SqlDb, ToolCtx } from '@opentruffle/shared';
import { THREAD_IDS } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { inlinedFunctionName } from '../src/dynamic-tools.js';
import { type Harness, harness, provider, schema } from './helpers.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const MAIN = THREAD_IDS.main;

function seedApp(db: SqlDb, o: { permission?: string } = {}): void {
  db.prepare(
    "INSERT INTO apps(id, name, version, source, manifest, installed_at, updated_at) VALUES ('gmail', 'Gmail', '1.0.0', 'builtin', '{}', 1, 1)",
  ).run();
  db.prepare(
    "INSERT INTO connections(id, app_id, label, permission, created_at) VALUES ('work', 'gmail', 'Work', ?, 1)",
  ).run(o.permission ?? 'default');
  const ins = db.prepare(
    'INSERT INTO tool_index(qualified_name, app_id, connection_id, name, description, input_schema, annotations, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1)',
  );
  ins.run(
    'gmail.work.search',
    'gmail',
    'work',
    'search',
    'Search email messages by query',
    JSON.stringify(schema({ query: { type: 'string' } }, ['query'])),
    JSON.stringify({ readOnlyHint: true }),
  );
  ins.run(
    'gmail.work.send_email',
    'gmail',
    'work',
    'send_email',
    'Send an email',
    JSON.stringify(schema({ to: { type: 'string' }, body: { type: 'string' } }, ['to', 'body'])),
    JSON.stringify({ readOnlyHint: false }),
  );
}

function appsStub(calls: { name: string; args: unknown; ctx: ToolCtx }[]): AppsApi {
  return {
    vault: { get: async () => null, put: async () => {}, delete: async () => {} },
    runCycle: async () => ({ ingested: 0 }) as never,
    connections: () => [],
    async callTool(name, args, ctx) {
      calls.push({ name, args, ctx });
      return { content: `${name} ok: ${JSON.stringify(args)}` };
    },
  };
}

describe('app tools through tools_find and app_call (§4.2)', () => {
  it('finds tools, runs app_call through the gate with the resolved connection', async () => {
    const calls: { name: string; args: unknown; ctx: ToolCtx }[] = [];
    h = await harness({
      apps: appsStub(calls),
      scenarios: [
        {
          name: 'find',
          match: { last_user_regex: 'mail', has_tool_result: false },
          steps: [{ tool_call: { name: 'tools_find', args: { query: 'search email' } } }],
        },
        {
          name: 'call',
          match: { last_user_regex: 'mail', last_tool_name: 'tools_find' },
          steps: [
            { tool_call: { name: 'app_call', args: { tool: 'gmail.work.search', args: { query: 'from:ana' } } } },
          ],
        },
        {
          name: 'done',
          match: { last_user_regex: 'mail', last_tool_name: 'app_call' },
          steps: [{ text: '{{tool_result}}' }],
        },
      ],
    });
    seedApp(h.db);
    const { runId } = await h.agent.send(MAIN, { text: 'check my mail from Ana' });
    const out = await h.agent.waitRun(runId, { timeoutMs: 5000 });
    expect(out.run.status).toBe('ok');
    const found = out.nodes.find((n) => n.kind === 'tool_result' && n.data?.name === 'tools_find')!;
    expect(found.content).toContain('gmail.work.search');
    expect(found.content).toContain('"query"');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ name: 'gmail.work.search', args: { query: 'from:ana' } });
    expect(calls[0]!.ctx.connectionId).toBe('work');
    expect(out.finalText).toBe('gmail.work.search ok: {"query":"from:ana"}');
    const callNode = out.nodes.find((n) => n.kind === 'tool_call' && n.data?.name === 'app_call')!;
    expect(callNode.data).toMatchObject({ qualified: 'gmail.work.search', app_id: 'gmail', connection_id: 'work' });
    // the audit names the real tool, not the wrapper
    const audited = h.db
      .prepare<{ target: string }>("SELECT target FROM audit_log WHERE action = 'tool.permission'")
      .all();
    expect(audited.map((r) => r.target)).toEqual(['tools_find', 'gmail.work.search']);
  });

  it('gates app_call writes by the real tool (read_only global → blocked)', async () => {
    const calls: { name: string; args: unknown; ctx: ToolCtx }[] = [];
    h = await harness({
      apps: appsStub(calls),
      scenarios: [
        {
          name: 'send',
          match: { last_user_regex: 'send', has_tool_result: false },
          steps: [
            {
              tool_call: {
                name: 'app_call',
                args: { tool: 'gmail.work.send_email', args: { to: 'a@b.c', body: 'hi' } },
              },
            },
          ],
        },
        {
          name: 'done',
          match: { last_user_regex: 'send', has_tool_result: true },
          steps: [{ text: '{{tool_result}}' }],
        },
      ],
    });
    seedApp(h.db);
    const { runId } = await h.agent.send(MAIN, { text: 'send it' });
    const out = await h.agent.waitRun(runId, { timeoutMs: 5000 });
    expect(out.finalText).toBe('blocked by permission (read_only)');
    expect(calls).toHaveLength(0);
  });

  it('reports unknown app tools and invalid app arguments to the model', async () => {
    const calls: { name: string; args: unknown; ctx: ToolCtx }[] = [];
    h = await harness({ apps: appsStub(calls) });
    seedApp(h.db);
    const ctx = { runId: 'r', threadId: MAIN, trigger: 'user' as const };
    const unknown = await h.agent.callTool('app_call', { tool: 'gmail.work.nope', args: {} }, ctx);
    expect(unknown).toMatchObject({ isError: true });
    expect('content' in unknown && unknown.content).toMatch(/tools_find/);
    const invalid = await h.agent.callTool('gmail.work.search', { q: 1 }, ctx);
    expect(invalid).toMatchObject({ isError: true });
    expect('content' in invalid && invalid.content).toMatch(/Invalid arguments/);
    const ok = await h.agent.callTool('gmail.search', { query: 'x' }, ctx);
    expect(ok).toEqual({ content: 'gmail.work.search ok: {"query":"x"}' });
    expect(calls).toHaveLength(1);
  });

  it('validates app arguments before the gate, so invalid calls never create an approval', async () => {
    const calls: { name: string; args: unknown; ctx: ToolCtx }[] = [];
    h = await harness({ apps: appsStub(calls), settings: { global_permission: 'read_write' } });
    seedApp(h.db);
    const ctx = { runId: 'p1', threadId: MAIN, trigger: 'proactive' as const };
    const bad = await h.agent.callTool('app_call', { tool: 'gmail.work.send_email', args: { to: 'ana' } }, ctx);
    expect(bad).toMatchObject({ isError: true });
    expect('content' in bad && bad.content).toMatch(/Invalid arguments for gmail.work.send_email/);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM approvals').get()).toEqual({ n: 0 });
    const good = await h.agent.callTool(
      'app_call',
      { tool: 'gmail.work.send_email', args: { to: 'ana', body: 'hi' } },
      ctx,
    );
    expect('approval' in good).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('inlines the most used app tools into new threads and calls them by function name', async () => {
    const calls: { name: string; args: unknown; ctx: ToolCtx }[] = [];
    h = await harness({ apps: appsStub(calls) });
    seedApp(h.db);
    // usage history: tool_call nodes with data.qualified
    for (let i = 0; i < 3; i++) {
      h.agent.nodes.insert(MAIN, {
        role: 'assistant',
        kind: 'tool_call',
        content: '{}',
        data: { tool_call_id: `x${i}`, name: 'app_call', args: {}, qualified: 'gmail.work.search' },
        status: 'ok',
      });
    }
    const side = h.agent.createThread({ kind: 'side', title: 'mail' });
    expect(h.agent.threads.state(side.id).inlined_tools).toEqual(['gmail.work.search']);
    const fn = inlinedFunctionName('gmail.work.search');
    const tools = h.agent.assembler.tools(side);
    expect(tools.map((t) => t.function.name)).toContain(fn);
    h.mock.addScenarios([
      {
        name: 'inline',
        match: { last_user_regex: 'inbox', has_tool_result: false },
        steps: [{ tool_call: { name: fn, args: { query: 'is:unread' } } }],
      },
      { name: 'inline-done', match: { last_user_regex: 'inbox', has_tool_result: true }, steps: [{ text: 'done' }] },
    ]);
    const { runId } = await h.agent.send(side.id, { text: 'inbox please' });
    const out = await h.agent.waitRun(runId, { timeoutMs: 5000 });
    expect(out.run.status).toBe('ok');
    expect(out.run.slot).toBe(2);
    expect(calls.map((c) => c.name)).toEqual(['gmail.work.search']);
    // side threads get an automatic title
    expect(h.agent.threads.require(side.id).title).toBe('mail');
  });
});

describe('registry and the fixed toolset', () => {
  it('sorts the toolset, hides Bulletin-only tools elsewhere and drops air-gapped tools', async () => {
    h = await harness();
    const mk = (name: string) => ({
      name,
      description: name,
      inputSchema: schema(),
      annotations: { readOnlyHint: true },
      execute: async () => ({ content: name }),
    });
    h.agent.registerProvider(provider('x', [mk('web_search'), mk('home_card_upsert'), mk('zz_last'), mk('bad name!')]));
    const main = h.agent.tools.toolset('main').map((t) => t.name);
    expect(main).toEqual([...main].sort());
    expect(main).toContain('web_search');
    expect(main).not.toContain('home_card_upsert');
    expect(main).not.toContain('bad name!');
    expect(main).toEqual(
      expect.arrayContaining([
        'tools_find',
        'app_call',
        'history_search',
        'history_read',
        'history_expand',
        'context_message',
        'threads_list',
        'attachment_read',
        'doc_extract',
      ]),
    );
    expect(h.agent.tools.toolset('bulletin').map((t) => t.name)).toContain('home_card_upsert');
    h.settings.set('airgap', true);
    expect(h.agent.tools.toolset('main').map((t) => t.name)).not.toContain('web_search');
    expect(h.agent.tools.resolve('home_card_upsert')?.name).toBe('home_card_upsert');
  });

  it('context_message leaves a context node on another thread; threads_list lists threads', async () => {
    h = await harness();
    const side = h.agent.createThread({ kind: 'side', title: 'Planning' });
    const ctx = { runId: 'r', threadId: THREAD_IDS.bulletin, trigger: 'proactive' as const };
    const res = await h.agent.callTool('context_message', { thread: MAIN, text: 'Ana confirmed lunch.' }, ctx);
    expect('content' in res && res.content).toMatch(/Delivered/);
    const node = h.agent.nodes.query("SELECT * FROM nodes WHERE thread_id = 0 AND role = 'context'")[0]!;
    expect(node.data).toMatchObject({ purpose: 'context_message', from_thread_id: THREAD_IDS.bulletin });
    const list = await h.agent.callTool('threads_list', {}, ctx);
    expect('content' in list && list.content).toContain(`thread ${side.id} (side): Planning`);
    // The next Main turn sees the context message.
    const { runId } = await h.agent.send(MAIN, { text: 'hi' });
    await h.agent.waitRun(runId, { timeoutMs: 5000 });
    expect(JSON.stringify(h.mock.requests.at(-1)!.body.messages)).toContain('Ana confirmed lunch.');
  });
});
