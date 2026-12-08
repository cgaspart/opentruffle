import type { IncomingMessage, ServerResponse } from 'node:http';
import { createMockLlm, type MockLlm } from '@opentruffle/mock-llm';
import { afterEach, describe, expect, it } from 'vitest';
import { EXIT } from '../src/exit.js';
import { type FakeCore, ot, startFakeCore, type TestEnv, testEnv } from './helpers.js';

let core: FakeCore | undefined;
let t: TestEnv | undefined;
afterEach(async () => {
  await core?.close();
  t?.cleanup();
  core = undefined;
  t = undefined;
});

/** Proxy /v1/* to an in-process mock-llm, and serve a tiny MCP server at /mcp. */
function extras(llm: MockLlm, mcpCalls: unknown[], o: { sseMcp?: boolean } = {}) {
  return async (req: IncomingMessage, res: ServerResponse, body: Buffer) => {
    const url = req.url ?? '/';
    if (req.headers.authorization !== 'Bearer test-key') {
      res
        .writeHead(401, { 'content-type': 'application/json' })
        .end('{"error":{"code":"unauthorized","message":"no"}}');
      return true;
    }
    if (url.startsWith('/v1/')) {
      const r = await llm.fetch(
        new Request(`http://mock${url}`, {
          method: req.method ?? 'GET',
          headers: { 'content-type': 'application/json' },
          ...(body.length ? { body: new Uint8Array(body) } : {}),
        }),
      );
      res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/json' });
      res.end(Buffer.from(await r.arrayBuffer()));
      return true;
    }
    if (url === '/mcp') {
      const msg = JSON.parse(body.toString('utf8')) as {
        id?: number;
        method: string;
        params?: { name?: string; arguments?: { query?: string } };
      };
      mcpCalls.push(msg);
      if (msg.id === undefined) {
        res.writeHead(202).end();
        return true;
      }
      let result: unknown;
      if (msg.method === 'initialize')
        result = {
          protocolVersion: '2026-07-28',
          capabilities: { tools: {} },
          serverInfo: { name: 'box', version: '1' },
        };
      else if (msg.method === 'tools/list')
        result = {
          tools: [
            {
              name: 'memory_search',
              description: 'Search memory',
              inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
            },
          ],
        };
      else if (msg.method === 'tools/call')
        result = {
          content: [{ type: 'text', text: `Sam's birthday is 3 May (searched: ${msg.params?.arguments?.query})` }],
        };
      const payload = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result });
      if (o.sseMcp) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-9' });
        res.end(`event: message\ndata: ${payload}\n\n`);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' }).end(payload);
      }
      return true;
    }
    return false;
  };
}

async function setup(o: { sseMcp?: boolean } = {}) {
  const llm = createMockLlm({
    builtins: false,
    scenarios: [
      {
        name: 'plain',
        match: { last_user_regex: 'good morning' },
        steps: [{ think: 'translating' }, { text: 'Guten Morgen' }],
      },
      {
        name: 'mcp-call',
        match: { tool_names_include: 'memory_search', has_tool_result: false },
        steps: [{ tool_call: { name: 'memory_search', args: { query: 'Sam birthday' } } }],
      },
      {
        name: 'mcp-answer',
        match: { tool_names_include: 'memory_search', has_tool_result: true },
        steps: [{ text: 'Sam was born on {{tool_result}}' }],
      },
    ],
  });
  const mcpCalls: unknown[] = [];
  core = await startFakeCore({ extra: extras(llm, mcpCalls, o) });
  t = testEnv({ env: { OT_URL: core.url, OT_API_KEY: 'test-key' } });
  return { t, mcpCalls };
}

describe('ot infer', () => {
  it('streams a one-shot answer', async () => {
    const { t } = await setup();
    const r = await ot(t, 'infer', 'translate to German: good morning');
    expect(r.code).toBe(0);
    expect(r.out).toBe('Guten Morgen\n');
  });

  it('returns JSON with the reasoning', async () => {
    const { t } = await setup();
    const r = await ot(t, 'infer', '--json', '--reasoning', 'on', 'good morning');
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({ ok: true, text: 'Guten Morgen', reasoning: 'translating' });
  });

  it('runs the box MCP tools in a loop with --mcp', async () => {
    const { t, mcpCalls } = await setup();
    const r = await ot(t, 'infer', '--mcp', '--json', "when is Sam's birthday?");
    expect(r.code).toBe(0);
    const doc = r.json<{ text: string; tools_run: { name: string; arguments: unknown; result: string }[] }>();
    expect(doc.tools_run).toEqual([
      expect.objectContaining({ name: 'memory_search', arguments: { query: 'Sam birthday' }, is_error: false }),
    ]);
    expect(doc.text).toMatch(/3 May/);
    expect((mcpCalls as { method: string }[]).map((m) => m.method)).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/list',
      'tools/call',
    ]);
  });

  it('handles MCP answers sent as an SSE stream', async () => {
    const { t } = await setup({ sseMcp: true });
    const r = await ot(t, 'infer', '--mcp', '--json', "when is Sam's birthday?");
    expect(r.code).toBe(0);
    expect(r.json<{ text: string }>().text).toMatch(/3 May/);
  });

  it('REPL: /mcp lists tools, /reset clears, Ctrl-D exits', async () => {
    const { t } = await setup();
    t.deps.io = { ...t.io, stdinIsTTY: true };
    const answers = ['/mcp', 'good morning', '/reset', '/reasoning off', '/exit'];
    t.deps.io.prompt = async () => answers.shift() ?? null;
    const r = await ot(t, 'infer');
    expect(r.code).toBe(0);
    expect(r.err).toMatch(/memory_search/);
    expect(r.out).toMatch(/Guten Morgen/);
    expect(r.err).toMatch(/conversation cleared/);
    expect(r.err).toMatch(/reasoning off/);
  });

  it('reads stdin only without a prompt argument, or with --stdin', async () => {
    const { t } = await setup();
    let reads = 0;
    t.deps.io = {
      ...t.io,
      readStdin: async () => {
        reads++;
        return 'translate to German: good morning';
      },
    };
    let r = await ot(t, 'infer', '--json', 'good morning');
    expect(r.code).toBe(0);
    expect(reads).toBe(0);
    r = await ot(t, 'infer', '--json');
    expect(r.code).toBe(0);
    expect(reads).toBe(1);
    expect(r.json<{ text: string }>().text).toBe('Guten Morgen');
    r = await ot(t, 'infer', '--json', '--stdin', 'please:');
    expect(r.code).toBe(0);
    expect(reads).toBe(2);
  });

  it('exits 130 when interrupted in the middle of a streamed answer', async () => {
    core = await startFakeCore({
      extra: async (req, res) => {
        if (!req.url?.startsWith('/v1/chat/completions')) return false;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: 'Hel' }, finish_reason: null }] })}\n\n`,
        );
        // Never finishes: the client has to abort.
        return true;
      },
    });
    t = testEnv({ env: { OT_URL: core.url, OT_API_KEY: 'test-key' } });
    const pending = ot(t, 'infer', 'say hello slowly');
    await new Promise((r) => setTimeout(r, 200));
    expect(t.deps.interrupts.fire()).toBe(true);
    const r = await pending;
    expect(r.out).toContain('Hel');
    expect(r.code).toBe(EXIT.interrupted);
    expect(r.err).toMatch(/interrupted/);
  });

  it('exits 3 with a bad key and 2 without a prompt', async () => {
    const { t } = await setup();
    expect((await ot(t, 'infer', '--api-key', 'bad', 'hi')).code).toBe(EXIT.auth);
    expect((await ot(t, 'infer', '--json')).code).toBe(EXIT.usage);
  });
});
