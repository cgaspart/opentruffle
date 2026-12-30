import {
  ALWAYS_APPROVE_TOOLS,
  ALWAYS_WRITE_PATTERNS,
  defaultSettings,
  type Settings,
  type SettingsKey,
  type SettingsRepo,
  type SqlDb,
  type ToolCtx,
} from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import {
  ASK_FRONTIER_TOOL,
  createFrontier,
  createFrontierClient,
  FRONTIER_SECRET_KEYS,
  FrontierError,
  frontierPrompt,
  frontierTools,
} from '../src/index.js';
import { deps, handlerFetch } from './helpers.js';

function memorySettings(init: Partial<Settings> = {}): SettingsRepo {
  let s: Settings = { ...defaultSettings(), ...init };
  return {
    get: <K extends SettingsKey>(k: K) => s[k],
    set: (k, v) => {
      s = { ...s, [k]: v };
    },
    patch: (v) => {
      s = { ...s, ...v };
      return s;
    },
    all: () => s,
    onChange: () => () => {},
  };
}

const enabled = (provider: 'anthropic' | 'openai', model: string | null = null) =>
  memorySettings({ frontier: { enabled: true, provider, model, approval: 'per_use' } });

interface Seen {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

function api(reply: (seen: Seen) => Response) {
  const seen: Seen[] = [];
  const fetch = handlerFetch(async (req) => {
    const s = { url: req.url, headers: req.headers, body: JSON.parse(await req.text()) as Record<string, unknown> };
    seen.push(s);
    return reply(s);
  });
  return { seen, fetch };
}

const anthropicMessage = (text: string, stop_reason = 'end_turn', model = 'claude-opus-5-6') =>
  Response.json({
    id: 'msg_01',
    type: 'message',
    role: 'assistant',
    model,
    content: [
      { type: 'thinking', thinking: 'hmm', signature: 'sig' },
      { type: 'text', text },
    ],
    stop_reason,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5 },
  });

const keys = (k: Record<string, string>) => async (key: string) => k[key];

describe('frontier client', () => {
  it('is disabled by default and blocked in air-gap mode', async () => {
    const off = createFrontierClient({ ...deps(), settings: memorySettings(), secret: keys({}) });
    expect(off.available()).toBe(false);
    expect(off.provider()).toBeNull();
    expect(off.unavailableReason()).toBe('disabled');
    await expect(off.ask('hi')).rejects.toMatchObject({ code: 'disabled' });

    const settings = enabled('anthropic');
    settings.set('airgap', true);
    const gapped = createFrontierClient({ ...deps(), settings, secret: keys({}) });
    expect(gapped.available()).toBe(false);
    expect(gapped.provider()).toBe('anthropic');
    await expect(gapped.ask('hi')).rejects.toMatchObject({ code: 'airgap' });
  });

  it('createFrontier satisfies the shared factory', () => {
    const c = createFrontier({ ...deps(), settings: memorySettings(), secret: keys({}) });
    expect(c.available()).toBe(false);
  });

  it('requires a key in the vault', async () => {
    const c = createFrontierClient({ ...deps(), settings: enabled('openai'), secret: keys({}) });
    expect(c.available()).toBe(true);
    const err = await c.ask('hi').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FrontierError);
    expect(err).toMatchObject({ code: 'no_key' });
    expect((err as Error).message).toContain(FRONTIER_SECRET_KEYS.openai);
  });

  it('asks Anthropic with server-side refusal fallbacks on supported models', async () => {
    const { seen, fetch } = api(() => anthropicMessage('  The answer is 42.  '));
    const c = createFrontierClient({
      ...deps({}, { fetch }),
      settings: enabled('anthropic'),
      secret: keys({ [FRONTIER_SECRET_KEYS.anthropic]: 'sk-ant-test' }),
      anthropicBaseUrl: 'https://anthropic.test',
    });
    expect(await c.ask('What is six times seven?')).toBe('The answer is 42.');
    const req = seen[0] as Seen;
    expect(new URL(req.url).pathname).toBe('/v1/messages');
    expect(req.headers.get('authorization') ?? req.headers.get('x-api-key')).toMatch(/sk-ant-test$/);
    expect(req.headers.get('anthropic-beta')).toContain('server-side-fallback-2026-07-01');
    expect(req.body).toMatchObject({
      model: 'claude-opus-5-6',
      max_tokens: 16000,
      fallbacks: 'default',
      messages: [{ role: 'user', content: 'What is six times seven?' }],
    });
    expect(req.body).not.toHaveProperty('betas');
  });

  it('uses the plain Messages API for other models and reports the model', async () => {
    const { seen, fetch } = api(() => anthropicMessage('ok', 'end_turn', 'claude-haiku-4-5'));
    const c = createFrontierClient({
      ...deps({}, { fetch }),
      settings: enabled('anthropic', 'claude-haiku-4-5'),
      secret: keys({ [FRONTIER_SECRET_KEYS.anthropic]: 'k' }),
      anthropicBaseUrl: 'https://anthropic.test',
      maxTokens: 1000,
    });
    expect(await c.askDetailed('q')).toEqual({ text: 'ok', provider: 'anthropic', model: 'claude-haiku-4-5' });
    expect(seen[0]?.headers.get('anthropic-beta')).toBeNull();
    expect(seen[0]?.body).toMatchObject({ model: 'claude-haiku-4-5', max_tokens: 1000 });
    expect(seen[0]?.body).not.toHaveProperty('fallbacks');
  });

  it('maps Anthropic refusals and API errors', async () => {
    const make = (reply: () => Response) =>
      createFrontierClient({
        ...deps({}, { fetch: api(reply).fetch }),
        settings: enabled('anthropic'),
        secret: keys({ [FRONTIER_SECRET_KEYS.anthropic]: 'k' }),
        anthropicBaseUrl: 'https://anthropic.test',
      });
    await expect(make(() => anthropicMessage('', 'refusal')).ask('q')).rejects.toMatchObject({ code: 'refusal' });
    const authErr = () =>
      Response.json(
        { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } },
        { status: 401 },
      );
    const e = await make(authErr)
      .ask('q')
      .catch((x: unknown) => x);
    expect(e).toMatchObject({ code: 'auth' });
    expect((e as Error).message).toContain('invalid x-api-key');

    let attempts = 0;
    const limited = () => {
      attempts++;
      return Response.json(
        { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } },
        { status: 429, headers: { 'retry-after-ms': '0' } },
      );
    };
    await expect(make(limited).ask('q')).rejects.toMatchObject({ code: 'rate_limited' });
    expect(attempts).toBe(3);

    const bad = () =>
      Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'bad model' } }, { status: 400 });
    await expect(make(bad).ask('q')).rejects.toMatchObject({ code: 'http' });
  });

  it('asks OpenAI chat completions', async () => {
    const { seen, fetch } = api(() =>
      Response.json({ choices: [{ message: { role: 'assistant', content: 'Paris.' }, finish_reason: 'stop' }] }),
    );
    const c = createFrontierClient({
      ...deps({}, { fetch }),
      settings: enabled('openai'),
      secret: keys({ [FRONTIER_SECRET_KEYS.openai]: 'sk-oai' }),
      openaiBaseUrl: 'https://openai.test/',
    });
    expect(await c.askDetailed('Capital of France?')).toEqual({
      text: 'Paris.',
      provider: 'openai',
      model: 'gpt-6.3-astra',
    });
    expect(seen[0]?.url).toBe('https://openai.test/v1/chat/completions');
    expect(seen[0]?.headers.get('authorization')).toBe('Bearer sk-oai');
    expect(seen[0]?.body).toEqual({
      model: 'gpt-6.3-astra',
      messages: [{ role: 'user', content: 'Capital of France?' }],
      max_completion_tokens: 16000,
    });
  });

  it('maps OpenAI errors and refusals', async () => {
    const make = (reply: () => Response) =>
      createFrontierClient({
        ...deps({}, { fetch: api(reply).fetch }),
        settings: enabled('openai', 'gpt-5-mini'),
        secret: keys({ [FRONTIER_SECRET_KEYS.openai]: 'k' }),
        openaiBaseUrl: 'https://openai.test',
      });
    const err = (status: number) => () => Response.json({ error: { message: `e${status}` } }, { status });
    await expect(make(err(401)).ask('q')).rejects.toMatchObject({
      code: 'auth',
      message: expect.stringContaining('e401'),
    });
    await expect(make(err(429)).ask('q')).rejects.toMatchObject({ code: 'rate_limited' });
    await expect(make(err(500)).ask('q')).rejects.toMatchObject({
      code: 'http',
      message: 'OpenAI API error 500: e500',
    });
    await expect(
      make(() => Response.json({ choices: [{ message: { content: null, refusal: 'I cannot help with that.' } }] })).ask(
        'q',
      ),
    ).rejects.toMatchObject({ code: 'refusal' });

    const down = createFrontierClient({
      ...deps(
        {},
        {
          fetch: (async () => {
            throw new TypeError('fetch failed');
          }) as unknown as typeof fetch,
        },
      ),
      settings: enabled('openai'),
      secret: keys({ [FRONTIER_SECRET_KEYS.openai]: 'k' }),
    });
    await expect(down.ask('q')).rejects.toMatchObject({ code: 'network' });
  });
});

describe('ask_frontier tool', () => {
  const tctx = { threadKind: 'main' as const };
  const nodes = [
    { id: 1, thread_id: 7, role: 'user', kind: 'message', content: 'Plan my trip to Lisbon.' },
    { id: 2, thread_id: 7, role: 'assistant', kind: 'message', content: 'Sure — when?' },
  ];
  /** A node of another (private) thread that must never leave the device through thread 7. */
  const foreign = { id: 3, thread_id: 8, role: 'user', kind: 'message', content: 'my bank PIN is 1234' };
  const db = {
    prepare: (sql: string) => ({
      all: (threadId: number, ...ids: number[]) => {
        expect(sql).toMatch(/FROM nodes WHERE thread_id = \? AND id IN \(\?(,\?)*\) ORDER BY id/);
        return [...nodes, foreign].filter((n) => n.thread_id === threadId && ids.includes(n.id));
      },
    }),
  } as unknown as SqlDb;
  const ctx = {
    runId: 'r',
    threadId: 7,
    trigger: 'user',
    signal: new AbortController().signal,
    progress() {},
  } as ToolCtx;

  it('is listed only when the frontier is available and marks per-use approval', async () => {
    const off = frontierTools({
      ...deps(),
      db,
      settings: memorySettings(),
      frontier: createFrontierClient({ ...deps(), settings: memorySettings(), secret: keys({}) }),
    });
    expect(off.id).toBe('inference');
    expect(await off.tools(tctx)).toEqual([]);

    const settings = enabled('openai');
    const client = createFrontierClient({ ...deps(), settings, secret: keys({}) });
    const on = await frontierTools({ ...deps(), db, settings, frontier: client }).tools(tctx);
    expect(on.map((t) => t.name)).toEqual([ASK_FRONTIER_TOOL]);
    expect(on[0]?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, payment: true });
    settings.set('frontier', { ...settings.get('frontier'), approval: 'policy' });
    const policy = await frontierTools({ ...deps(), db, settings, frontier: client }).tools(tctx);
    expect(policy[0]?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, payment: false });
    // The annotations follow the live setting, even on a tool built earlier.
    expect(on[0]?.annotations.payment).toBe(false);
  });

  it('sends the prompt with the included nodes and returns the answer', async () => {
    const { seen, fetch } = api(() => Response.json({ choices: [{ message: { content: 'Go in May.' } }] }));
    const settings = enabled('openai');
    const frontier = createFrontierClient({
      ...deps({}, { fetch }),
      settings,
      secret: keys({ [FRONTIER_SECRET_KEYS.openai]: 'k' }),
      openaiBaseUrl: 'https://openai.test',
    });
    const [tool] = await frontierTools({ ...deps(), db, settings, frontier }).tools(tctx);
    const r = await tool!.execute({ prompt: 'Best month to visit?', include_node_ids: [2, 1, 2] }, ctx);
    expect(r).toEqual({
      content: 'Go in May.',
      data: { provider: 'openai', model: 'gpt-6.3-astra', included_node_ids: [2, 1] },
    });
    const sent = ((seen[0] as Seen).body.messages as { content: string }[])[0]?.content;
    expect(sent).toBe(frontierPrompt('Best month to visit?', nodes, 60_000));
    expect(sent).toContain('<node id="1" role="user" kind="message">\nPlan my trip to Lisbon.\n</node>');

    expect(await tool!.execute({ prompt: 'x', include_node_ids: [99] }, ctx)).toMatchObject({
      isError: true,
      content: 'unknown node ids (not in this thread): 99',
    });
    // Nodes of other threads are refused and nothing is sent.
    const sends = seen.length;
    expect(await tool!.execute({ prompt: 'x', include_node_ids: [1, 3] }, ctx)).toMatchObject({
      isError: true,
      content: 'unknown node ids (not in this thread): 3',
    });
    expect(seen).toHaveLength(sends);
    expect((await tool!.execute({ nope: 1 }, ctx)).isError).toBe(true);
  });

  it('reports failures as tool errors', async () => {
    const settings = enabled('anthropic');
    const frontier = createFrontierClient({ ...deps(), settings, secret: keys({}) });
    const [tool] = await frontierTools({ ...deps(), db, settings, frontier }).tools(tctx);
    const r = await tool!.execute({ prompt: 'q' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/No anthropic API key/);
    // Disabled after listing (settings changed mid-run).
    settings.set('airgap', true);
    expect(await tool!.execute({ prompt: 'q' }, ctx)).toMatchObject({ isError: true });
  });

  it('cancels the in-flight frontier request when the run is interrupted', async () => {
    for (const provider of ['openai', 'anthropic'] as const) {
      let started!: () => void;
      const inFlight = new Promise<void>((r) => {
        started = r;
      });
      let sawAbort = false;
      const fetch = handlerFetch(
        (req) =>
          new Promise<Response>((_resolve, reject) => {
            started();
            req.signal.addEventListener('abort', () => {
              sawAbort = true;
              reject(new DOMException('This operation was aborted', 'AbortError'));
            });
          }),
      );
      const settings = enabled(provider);
      const frontier = createFrontierClient({
        ...deps({}, { fetch }),
        settings,
        secret: keys({ [FRONTIER_SECRET_KEYS[provider]]: 'k' }),
        anthropicBaseUrl: 'https://anthropic.test',
        openaiBaseUrl: 'https://openai.test',
      });
      const [tool] = await frontierTools({ ...deps(), db, settings, frontier }).tools(tctx);
      const ac = new AbortController();
      const pending = tool!.execute({ prompt: 'q' }, { ...ctx, signal: ac.signal });
      await inFlight;
      ac.abort();
      expect(await pending).toEqual({ content: 'Frontier request aborted (run interrupted).', isError: true });
      expect(sawAbort).toBe(true);
      // Already interrupted: nothing is sent.
      expect(await tool!.execute({ prompt: 'q' }, { ...ctx, signal: ac.signal })).toMatchObject({ isError: true });
    }
  });

  it('per-use approval holds under the §4.3 permission gate', async () => {
    type Permission = 'read_only' | 'read_write' | 'auto_review';
    type Ann = { readOnlyHint?: boolean; destructiveHint?: boolean; payment?: boolean };
    /** The §4.3 decision table for a built-in tool (no connection: the global permission applies). */
    const gate = (
      name: string,
      a: Ann,
      permission: Permission,
      trigger: 'user' | 'proactive' = 'user',
    ): 'allow' | 'deny' | 'approve' | 'reviewer' => {
      if (ALWAYS_APPROVE_TOOLS.includes(name as never)) return 'approve';
      const isWrite = !a.readOnlyHint || Boolean(a.destructiveHint) || ALWAYS_WRITE_PATTERNS.some((p) => p.test(name));
      if (!isWrite) return 'allow';
      if (permission === 'read_only') return 'deny';
      if (trigger === 'proactive') return 'approve';
      if (permission === 'read_write') return a.payment ? 'approve' : 'allow';
      return 'reviewer';
    };
    const settings = enabled('openai');
    const client = createFrontierClient({ ...deps(), settings, secret: keys({}) });
    const [tool] = await frontierTools({ ...deps(), db, settings, frontier: client }).tools(tctx);
    const decide = (p: Permission, t?: 'user' | 'proactive') => gate(tool!.name, tool!.annotations, p, t);

    // per_use: read_write asks every time (the case destructiveHint alone did not cover).
    expect(decide('read_write')).toBe('approve');
    expect(decide('read_write', 'proactive')).toBe('approve');
    expect(decide('auto_review')).toBe('reviewer');
    expect(decide('read_only')).toBe('deny');

    // policy: the user's permission level decides.
    settings.set('frontier', { ...settings.get('frontier'), approval: 'policy' });
    expect(decide('read_write')).toBe('allow');
    expect(decide('auto_review')).toBe('reviewer');
    expect(decide('read_only')).toBe('deny');
  });

  it('truncates context to the budget', () => {
    const p = frontierPrompt('Q', [{ ...nodes[0]!, content: 'x'.repeat(50) }, nodes[1]!], 20);
    expect(p).toContain(`${'x'.repeat(20)}…`);
    expect(p).not.toContain('Sure');
    expect(frontierPrompt('Q', [], 10)).toBe('Q');
  });
});
