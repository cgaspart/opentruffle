import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { cosine, createMockLlm, type MockLlm, type MockLlmServerHandle } from '../src/index.js';

// biome-ignore lint/suspicious/noExplicitAny: loosely typed JSON from wire responses in assertions
type Json = Record<string, any>;

async function sse(res: Response): Promise<Json[]> {
  const text = await res.text();
  return text
    .split('\n\n')
    .map((f) => f.trim())
    .filter((f) => f.startsWith('data:'))
    .map((f) => f.slice(5).trim())
    .filter((d) => d !== '[DONE]')
    .map((d) => JSON.parse(d) as Json);
}

describe('mock-llm server over HTTP', () => {
  let mock: MockLlm;
  let srv: MockLlmServerHandle;
  let slotDir: string;
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${srv.url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    slotDir = mkdtempSync(join(tmpdir(), 'mock-slots-'));
    mock = createMockLlm({
      loraAdapters: [{ path: '/adapters/a/adapter.gguf' }, { path: '/adapters/b/adapter.gguf' }],
      slotSavePath: slotDir,
      scenarios: [
        {
          name: 'long-answer',
          match: { last_user_regex: '^long$' },
          steps: [{ text: 'one two three four five six seven eight' }],
        },
      ],
    });
    srv = await mock.listen();
  });
  afterEach(() => mock.reset());
  afterAll(async () => {
    await srv.close();
    rmSync(slotDir, { recursive: true, force: true });
  });

  it('serves health, models and loading state', async () => {
    expect(await (await fetch(`${srv.url}/health`)).json()).toEqual({ status: 'ok' });
    const models = (await (await fetch(`${srv.url}/v1/models`)).json()) as Json;
    expect(models.data[0]).toMatchObject({ id: 'core', object: 'model' });
    mock.setLoading(true);
    const res = await fetch(`${srv.url}/health`);
    expect(res.status).toBe(503);
    expect(((await res.json()) as Json).error).toMatchObject({ code: 503, type: 'unavailable_error' });
    const chat = await post('/v1/chat/completions', { messages: [{ role: 'user', content: 'x' }] });
    expect(chat.status).toBe(503);
    mock.setLoading(false);
  });

  it('answers non-streaming chat with reasoning, usage and timings', async () => {
    const res = await post('/v1/chat/completions', { messages: [{ role: 'user', content: 'hello mock' }] });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-mock-scenario')).toBe('fallback-echo');
    const body = (await res.json()) as Json;
    expect(body.object).toBe('chat.completion');
    expect(body.choices[0].finish_reason).toBe('stop');
    expect(body.choices[0].message).toMatchObject({
      role: 'assistant',
      content: 'Echo: hello mock',
      reasoning_content: 'The user said: hello mock',
    });
    expect(body.usage.prompt_tokens).toBeGreaterThan(0);
    expect(body.usage.completion_tokens).toBeGreaterThan(0);
    expect(body.timings).toMatchObject({ cache_n: 0 });
    expect(mock.requests).toHaveLength(1);
  });

  it('streams text and reasoning deltas, then usage and [DONE]', async () => {
    const res = await post('/v1/chat/completions', {
      messages: [{ role: 'user', content: 'stream me' }],
      stream: true,
      stream_options: { include_usage: true },
    });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const chunks = await sse(res);
    const deltas = chunks.flatMap((c) => c.choices.map((ch: Json) => ch.delta));
    expect(deltas[0]).toEqual({ role: 'assistant', content: null });
    const content = deltas.map((d) => d.content ?? '').join('');
    const reasoning = deltas.map((d) => d.reasoning_content ?? '').join('');
    expect(content).toBe('Echo: stream me');
    expect(reasoning).toBe('The user said: stream me');
    const final = chunks.find((c) => c.choices[0]?.finish_reason);
    expect(final?.choices[0].finish_reason).toBe('stop');
    expect(final?.timings.predicted_n).toBeGreaterThan(0);
    const usage = chunks.at(-1);
    expect(usage?.choices).toEqual([]);
    expect(usage?.usage.total_tokens).toBe(usage?.usage.prompt_tokens + usage?.usage.completion_tokens);
  });

  it('streams tool_call deltas whose arguments reassemble to JSON', async () => {
    const res = await post('/v1/chat/completions', {
      stream: true,
      messages: [{ role: 'user', content: 'What is the weather in Paris?' }],
      tools: [
        { type: 'function', function: { name: 'get_weather', description: 'w', parameters: { type: 'object' } } },
      ],
    });
    const chunks = await sse(res);
    const calls = chunks.flatMap((c) => c.choices.flatMap((ch: Json) => ch.delta?.tool_calls ?? []));
    expect(calls[0]).toMatchObject({ index: 0, type: 'function', function: { name: 'get_weather', arguments: '' } });
    expect(calls[0].id).toMatch(/^call_/);
    const args = calls.map((c: Json) => c.function.arguments ?? '').join('');
    expect(JSON.parse(args)).toEqual({ city: 'Paris' });
    expect(chunks.find((c) => c.choices[0]?.finish_reason)?.choices[0].finish_reason).toBe('tool_calls');
  });

  it('honours json_schema, reasoning off, max_tokens and stop', async () => {
    const schemaRes = await post('/v1/chat/completions', {
      messages: [
        { role: 'system', content: 'You are the reviewer.' },
        { role: 'user', content: 'review this' },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'verdict', schema: { type: 'object', properties: { verdict: { type: 'string' } } } },
      },
      chat_template_kwargs: { enable_thinking: false },
    });
    const sbody = (await schemaRes.json()) as Json;
    expect(JSON.parse(sbody.choices[0].message.content)).toMatchObject({ verdict: 'allow' });
    expect(sbody.choices[0].message.reasoning_content).toBeUndefined();

    const synth = (await (
      await post('/v1/chat/completions', {
        messages: [{ role: 'user', content: 'anything' }],
        response_format: {
          type: 'json_schema',
          json_schema: { name: 'x', schema: { type: 'object', properties: { n: { type: 'integer', minimum: 2 } } } },
        },
      })
    ).json()) as Json;
    expect(JSON.parse(synth.choices[0].message.content)).toEqual({ n: 2 });

    const limited = (await (
      await post('/v1/chat/completions', {
        messages: [{ role: 'user', content: 'long' }],
        max_tokens: 3,
      })
    ).json()) as Json;
    expect(limited.choices[0].finish_reason).toBe('length');
    expect(limited.choices[0].message.content).toBe('one two three');

    const stopped = (await (
      await post('/v1/chat/completions', { messages: [{ role: 'user', content: 'long' }], stop: [' four'] })
    ).json()) as Json;
    expect(stopped.choices[0].message.content).toBe('one two three');
    expect(stopped.choices[0].finish_reason).toBe('stop');
  });

  it('simulates the prompt cache per slot and saves/restores slots', async () => {
    const msgs = [
      { role: 'system', content: 'You are a helpful assistant with a long stable prefix.' },
      { role: 'user', content: 'first question' },
    ];
    const r1 = (await (await post('/v1/chat/completions', { messages: msgs, id_slot: 2 })).json()) as Json;
    expect(r1.timings.cache_n).toBe(0);
    const r2 = (await (
      await post('/v1/chat/completions', {
        messages: [
          ...msgs,
          { role: 'assistant', content: r1.choices[0].message.content },
          { role: 'user', content: 'more' },
        ],
        id_slot: 2,
      })
    ).json()) as Json;
    expect(r2.timings.cache_n).toBeGreaterThan(5);
    expect(r2.usage.prompt_tokens_details.cached_tokens).toBe(r2.timings.cache_n);

    const slotsBefore = (await (await fetch(`${srv.url}/slots`)).json()) as Json[];
    expect(slotsBefore).toHaveLength(4);
    expect(slotsBefore[2]).toMatchObject({ id: 2, is_processing: false, n_ctx: 131072 });
    const nPast = slotsBefore[2]!.n_past as number;
    expect(nPast).toBeGreaterThan(0);

    const save = await post('/slots/2?action=save', { filename: 'thread-7.bin' });
    expect(((await save.json()) as Json).n_saved).toBe(nPast);
    expect(readdirSync(slotDir)).toContain('thread-7.bin');
    await post('/slots/2?action=erase', {});
    expect(((await (await fetch(`${srv.url}/slots`)).json()) as Json[])[2]!.n_past).toBe(0);
    const restore = await post('/slots/2?action=restore', { filename: 'thread-7.bin' });
    expect(((await restore.json()) as Json).n_restored).toBe(nPast);
    const missing = await post('/slots/2?action=restore', { filename: 'nope.bin' });
    expect(missing.status).toBe(400);
    expect((await post('/slots/2?action=save', { filename: '../evil' })).status).toBe(400);
    expect((await post('/slots/9?action=save', { filename: 'x' })).status).toBe(400);
  });

  it('lists and sets LoRA adapter scales (unmentioned adapters reset to 0)', async () => {
    expect(await (await fetch(`${srv.url}/lora-adapters`)).json()).toEqual([
      { id: 0, path: '/adapters/a/adapter.gguf', scale: 0 },
      { id: 1, path: '/adapters/b/adapter.gguf', scale: 0 },
    ]);
    expect(await (await post('/lora-adapters', [{ id: 0, scale: 1 }])).json()).toEqual({ success: true });
    expect(mock.adapters().map((a) => a.scale)).toEqual([1, 0]);
    await post('/lora-adapters', [{ id: 1, scale: 0.5 }]);
    expect(mock.adapters().map((a) => a.scale)).toEqual([0, 0.5]);
    expect((await post('/lora-adapters', [{ id: 7, scale: 1 }])).status).toBe(400);
    expect((await post('/lora-adapters', { id: 0 })).status).toBe(400);
  });

  it('reloads the LoRA table as a restart with new --lora flags would', async () => {
    const before = mock.adapters();
    try {
      mock.loadAdapters([{ path: '/adapters/c/adapter.gguf', scale: 1 }, { path: '/adapters/a/adapter.gguf' }]);
      expect(await (await fetch(`${srv.url}/lora-adapters`)).json()).toEqual([
        { id: 0, path: '/adapters/c/adapter.gguf', scale: 1 },
        { id: 1, path: '/adapters/a/adapter.gguf', scale: 0 },
      ]);
      expect((await post('/lora-adapters', [{ id: 1, scale: 1 }])).status).toBe(200);
      expect(mock.adapters().map((a) => a.scale)).toEqual([0, 1]);
      expect((await post('/lora-adapters', [{ id: 2, scale: 1 }])).status).toBe(400);
    } finally {
      mock.loadAdapters(before);
    }
  });

  it('serves deterministic embeddings (float and base64)', async () => {
    const res = (await (
      await post('/v1/embeddings', {
        input: ['the pergola italian restaurant', 'italian restaurant the pergola', 'tax'],
      })
    ).json()) as Json;
    expect(res.object).toBe('list');
    expect(res.data).toHaveLength(3);
    const [a, b, c] = res.data.map((d: Json) => d.embedding as number[]);
    expect(a).toHaveLength(1024);
    expect(cosine(a, b)).toBeGreaterThan(cosine(a, c));
    expect(res.usage.prompt_tokens).toBeGreaterThan(0);
    const b64 = (await (await post('/v1/embeddings', { input: 'tax', encoding_format: 'base64' })).json()) as Json;
    const buf = Buffer.from(b64.data[0].embedding, 'base64');
    expect(buf.length).toBe(1024 * 4);
    expect(buf.readFloatLE(0)).toBeCloseTo(c[0], 6);
    expect((await post('/v1/embeddings', { input: [] })).status).toBe(400);
  });

  it('reports metrics in Prometheus format', async () => {
    await post('/v1/chat/completions', { messages: [{ role: 'user', content: 'count me' }] });
    const text = await (await fetch(`${srv.url}/metrics`)).text();
    expect(text).toMatch(/^llamacpp:prompt_tokens_total \d+/m);
    expect(text).toMatch(/^llamacpp:tokens_predicted_total [1-9]\d*/m);
    expect(text).toMatch(/^llamacpp:predicted_tokens_seconds [\d.e+-]+/m);
  });

  it('injects faults from the header and the queue', async () => {
    const r500 = await post(
      '/v1/chat/completions',
      { messages: [{ role: 'user', content: 'x' }] },
      { 'X-Mock-Fault': '500' },
    );
    expect(r500.status).toBe(500);
    const loading = await post(
      '/v1/chat/completions',
      { messages: [{ role: 'user', content: 'x' }] },
      { 'X-Mock-Fault': 'loading' },
    );
    expect(loading.status).toBe(503);
    const bad = await post(
      '/v1/chat/completions',
      { messages: [{ role: 'user', content: 'x' }] },
      { 'X-Mock-Fault': 'boom' },
    );
    expect(bad.status).toBe(400);

    const dropped = await post(
      '/v1/chat/completions',
      { messages: [{ role: 'user', content: 'long' }], stream: true },
      { 'X-Mock-Fault': 'disconnect@3' },
    );
    expect(dropped.status).toBe(200);
    await expect(dropped.text()).rejects.toThrow();

    mock.injectFault('500', 1, '/v1/chat');
    expect((await post('/v1/chat/completions', { messages: [{ role: 'user', content: 'x' }] })).status).toBe(500);
    expect((await post('/v1/chat/completions', { messages: [{ role: 'user', content: 'x' }] })).status).toBe(200);

    const started = Date.now();
    await post('/v1/chat/completions', { messages: [{ role: 'user', content: 'x' }] }, { 'X-Mock-Fault': 'slow@60' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(55);
  });

  it('stops generating when the client aborts', async () => {
    const paced = createMockLlm({ tokensPerSecond: 50, builtins: true });
    const h = await paced.listen();
    try {
      const ac = new AbortController();
      const res = await fetch(`${h.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          stream: true,
          messages: [{ role: 'user', content: 'a b c d e f g h i j k l m n o p' }],
        }),
        signal: ac.signal,
      });
      const reader = res.body!.getReader();
      await reader.read();
      ac.abort();
      await expect(reader.read()).rejects.toThrow();
      await new Promise((r) => setTimeout(r, 100));
      const slots = (await (await fetch(`${h.url}/slots`)).json()) as Json[];
      expect(slots.every((s) => !s.is_processing)).toBe(true);
    } finally {
      await h.close();
    }
  });

  it('validates requests and exposes test-control routes', async () => {
    expect((await post('/v1/chat/completions', { messages: [] })).status).toBe(400);
    expect(
      (await post('/v1/chat/completions', { messages: [{ role: 'user', content: 'x' }], id_slot: 9 })).status,
    ).toBe(400);
    expect((await fetch(`${srv.url}/nope`)).status).toBe(404);
    const add = await fetch(`${srv.url}/__mock/scenarios`, {
      method: 'POST',
      body: '- name: added\n  match: { last_user_regex: "^ping$" }\n  steps: [{ text: pong }]',
    });
    expect(add.status).toBe(200);
    const pong = (await (
      await post('/v1/chat/completions', { messages: [{ role: 'user', content: 'ping' }] })
    ).json()) as Json;
    expect(pong.choices[0].message.content).toBe('pong');
    const reqs = (await (await fetch(`${srv.url}/__mock/requests`)).json()) as Json[];
    expect(reqs.at(-1)?.scenario).toBe('added');
  });

  it('can run in-process without a socket and with slots disabled', async () => {
    const m = createMockLlm({ slotSavePath: false, metrics: false });
    const res = await m.fetch(
      new Request('http://mock/slots/0?action=save', { method: 'POST', body: JSON.stringify({ filename: 'a' }) }),
    );
    expect(res.status).toBe(501);
    expect((await m.fetch(new Request('http://mock/metrics'))).status).toBe(501);
  });
});
