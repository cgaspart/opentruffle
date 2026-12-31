import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createMockLlm, type MockLlm, type MockLlmServerHandle } from '@opentruffle/mock-llm';
import type { ChatChunk, EngineProfile } from '@opentruffle/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  chatTemplateKwargs,
  collectChat,
  createChatEngine,
  createEmbedEngine,
  createGufoEngine,
  createLlamaCppEngine,
  createOpenAIChatEngine,
  EngineError,
  engineFetch,
  errorCode,
  extractThroughput,
  isConnectFailure,
  mapUsage,
  parseJsonAnswer,
  parsePrometheus,
  readSse,
  slotFilename,
} from '../src/index.js';
import { deps, handlerFetch } from './helpers.js';

async function all(stream: AsyncIterable<ChatChunk>): Promise<ChatChunk[]> {
  const out: ChatChunk[] = [];
  for await (const c of stream) out.push(c);
  return out;
}

describe('llama.cpp engine against mock-llm', () => {
  let mock: MockLlm;
  let srv: MockLlmServerHandle;
  const d = deps();
  beforeAll(async () => {
    mock = createMockLlm({
      loraAdapters: [{ path: '/adapters/a/adapter.gguf' }, { path: '/adapters/b/adapter.gguf' }],
    });
    srv = await mock.listen();
  });
  afterEach(() => mock.reset());
  afterAll(() => srv.close());

  it('maps slot, cache_prompt, LoRA and reasoning onto the llama-server request', async () => {
    const engine = createLlamaCppEngine({ ...d, baseUrl: srv.url, model: 'core' });
    await engine.complete(
      {
        messages: [{ role: 'user', content: 'hi' }],
        reasoning: { effort: 'low' },
        lora: [{ id: 0, scale: 0.5 }],
        temperature: 0.2,
      },
      { slot: 1 },
    );
    const body = mock.requests.at(-1)!.body;
    expect(body).toMatchObject({
      id_slot: 1,
      cache_prompt: true,
      lora: [{ id: 0, scale: 0.5 }],
      chat_template_kwargs: { enable_thinking: true, reasoning_effort: 'low' },
      temperature: 0.2,
      model: 'core',
      stream: false,
    });
    await collectChat(engine.chat({ messages: [{ role: 'user', content: 'x' }], cache_prompt: false }));
    expect(mock.requests.at(-1)!.body).toMatchObject({
      stream: true,
      stream_options: { include_usage: true },
      cache_prompt: false,
    });
    expect(mock.requests.at(-1)!.body.id_slot).toBeUndefined();
  });

  it('streams thinking then text, with usage mapped from timings', async () => {
    const engine = createLlamaCppEngine({ ...d, baseUrl: srv.url });
    const chunks = await all(engine.chat({ messages: [{ role: 'user', content: 'ping' }] }, { slot: 0 }));
    const firstText = chunks.findIndex((c) => c.type === 'text');
    const lastThinking = chunks.findLastIndex((c) => c.type === 'thinking');
    expect(lastThinking).toBeGreaterThanOrEqual(0);
    expect(lastThinking).toBeLessThan(firstText);
    const res = await collectChat(engine.chat({ messages: [{ role: 'user', content: 'ping' }] }, { slot: 0 }));
    expect(res.text).toBe('Echo: ping');
    expect(res.thinking).toBe('The user said: ping');
    expect(res.usage?.cached_tokens).toBeGreaterThan(0); // same slot, same prefix
    expect(res.usage?.prefill_ms).toBeTypeOf('number');
    expect(res.usage?.decode_ms).toBeTypeOf('number');
  });

  it('raises EngineError(disconnected) when the stream drops', async () => {
    const engine = createLlamaCppEngine({ ...d, baseUrl: srv.url });
    mock.injectFault('disconnect@2', 1, '/v1/chat');
    const seen: ChatChunk[] = [];
    const err = await (async () => {
      try {
        for await (const c of engine.chat({ messages: [{ role: 'user', content: 'long story please' }] })) seen.push(c);
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(EngineError);
    expect((err as EngineError).code).toBe('disconnected');
    expect((err as EngineError).retryable).toBe(true);
    expect(seen.some((c) => c.type === 'done')).toBe(false);
  });

  it('retries while the engine is loading, then succeeds', async () => {
    const engine = createLlamaCppEngine({ ...d, baseUrl: srv.url, retries: 2, retryDelayMs: 5 });
    mock.injectFault('loading', 2, '/v1/chat');
    const r = await engine.complete({ messages: [{ role: 'user', content: 'after load' }] });
    expect(r.text).toBe('Echo: after load');
    mock.injectFault('loading', 3, '/v1/chat');
    await expect(engine.complete({ messages: [{ role: 'user', content: 'x' }] })).rejects.toMatchObject({
      code: 'loading',
      status: 503,
    });
  });

  it('reports HTTP errors without retrying them', async () => {
    const engine = createLlamaCppEngine({ ...d, baseUrl: srv.url, retryDelayMs: 1 });
    mock.injectFault('500', 1, '/v1/chat');
    await expect(engine.complete({ messages: [{ role: 'user', content: 'x' }] })).rejects.toMatchObject({
      code: 'http',
      status: 500,
      retryable: true,
    });
    expect(mock.requests).toHaveLength(0);
  });

  it('reports unavailable engines and health states', async () => {
    const down = createLlamaCppEngine({ ...d, baseUrl: 'http://127.0.0.1:1', retries: 0 });
    await expect(down.complete({ messages: [{ role: 'user', content: 'x' }] })).rejects.toMatchObject({
      code: 'unavailable',
    });
    expect((await down.health()).status).toBe('down');
    const engine = createLlamaCppEngine({ ...d, baseUrl: srv.url });
    expect((await engine.health()).status).toBe('ok');
    mock.setLoading(true);
    const h = await engine.health();
    expect(h).toMatchObject({ status: 'loading', detail: 'Loading model' });
    mock.setLoading(false);
  });

  it('parses structured output and throws bad_response when it is not JSON', async () => {
    const engine = createLlamaCppEngine({ ...d, baseUrl: srv.url });
    const ok = await engine.complete({
      messages: [{ role: 'user', content: 'give json' }],
      response_format: { type: 'json_object' },
    });
    expect(ok.json).toEqual({});
    const reply = (content: string, finish = 'stop') =>
      handlerFetch(async () =>
        Response.json({ choices: [{ index: 0, finish_reason: finish, message: { role: 'assistant', content } }] }),
      );
    const broken = createLlamaCppEngine({ ...deps({}, { fetch: reply('not { json') }), baseUrl: 'http://x' });
    const err = await broken
      .complete({ messages: [{ role: 'user', content: 'x' }], response_format: { type: 'json_object' } })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'bad_response', text: 'not { json' });
    const truncated = createLlamaCppEngine({ ...deps({}, { fetch: reply('{"a":', 'length') }), baseUrl: 'http://x' });
    await expect(
      truncated.complete({ messages: [{ role: 'user', content: 'x' }], response_format: { type: 'json_object' } }),
    ).rejects.toMatchObject({ code: 'bad_response' });
    // Without a structured response_format the text is returned as-is.
    expect((await broken.complete({ messages: [{ role: 'user', content: 'x' }] })).text).toBe('not { json');
  });

  it('saves, restores and erases slots', async () => {
    const engine = createLlamaCppEngine({ ...d, baseUrl: srv.url });
    await engine.complete({ messages: [{ role: 'user', content: 'remember this' }] }, { slot: 2 });
    await engine.saveSlot(2, 'thread 42/side');
    await engine.eraseSlot(2);
    expect((await engine.slots()).find((s) => s.id === 2)?.n_past).toBe(0);
    expect(await engine.restoreSlot(2, 'thread 42/side')).toBe(true);
    expect((await engine.slots()).find((s) => s.id === 2)?.n_past).toBeGreaterThan(0);
    expect(await engine.restoreSlot(2, 'never-saved')).toBe(false);
  });

  it('sets adapter scales and reads adapters and metrics', async () => {
    const engine = createLlamaCppEngine({ ...d, baseUrl: srv.url });
    await engine.setAdapterScales([
      { id: 0, scale: 1 },
      { id: 1, scale: 0 },
    ]);
    expect(await engine.adapters()).toEqual([
      { id: 0, path: '/adapters/a/adapter.gguf', scale: 1 },
      { id: 1, path: '/adapters/b/adapter.gguf', scale: 0 },
    ]);
    await expect(engine.setAdapterScales([{ id: 5, scale: 1 }])).rejects.toBeInstanceOf(EngineError);
    await engine.complete({ messages: [{ role: 'user', content: 'tokens' }] });
    const m = await engine.metrics();
    expect(m.decode).toBeGreaterThan(0);
    expect(m.raw['llamacpp:tokens_predicted_total']).toBeGreaterThan(0);
    const slots = await engine.slots();
    expect(slots.map((s) => s.id)).toEqual([0, 1, 2, 3]);
    expect(slots.every((s) => s.busy === false && s.n_ctx === 131072)).toBe(true);
  });

  it('stops the server-side generation when the consumer breaks early', async () => {
    const paced = createMockLlm({ tokensPerSecond: 100 });
    const h = await paced.listen();
    try {
      const engine = createLlamaCppEngine({ ...d, baseUrl: h.url });
      for await (const c of engine.chat(
        { messages: [{ role: 'user', content: 'a b c d e f g h i j' }] },
        { slot: 0 },
      )) {
        if (c.type === 'thinking') break;
      }
      await new Promise((r) => setTimeout(r, 100));
      const slots = await engine.slots();
      expect(slots.every((s) => !s.busy)).toBe(true);
    } finally {
      await h.close();
    }
  });

  it('works in-process through an injected fetch', async () => {
    const m = createMockLlm();
    const engine = createLlamaCppEngine({ ...deps({}, { fetch: handlerFetch(m.fetch) }), baseUrl: 'http://mock' });
    expect((await engine.complete({ messages: [{ role: 'user', content: 'in process' }] })).text).toBe(
      'Echo: in process',
    );
  });
});

describe('Gufo engine', () => {
  it('sends OpenAI reasoning controls, forwards per-request LoRA, and updates adapter scales', async () => {
    const m = createMockLlm({
      slotSavePath: false,
      loraAdapters: [{ path: '/adapters/a/adapter.gguf' }],
    });
    const engine = createGufoEngine({
      ...deps({ profile: 'turbo' }, { fetch: handlerFetch(m.fetch) }),
      baseUrl: 'http://gufo',
    });
    await engine.complete(
      {
        messages: [{ role: 'user', content: 'x' }],
        reasoning: { effort: 'off' },
        lora: [{ id: 0, scale: 1 }],
      },
      { slot: 1 },
    );
    expect(m.requests.at(-1)!.body).toMatchObject({
      // Gufo answers 400 without the id of the model it serves.
      model: 'qwen4-35b-a3b',
      reasoning_effort: 'none',
      chat_template_kwargs: { enable_thinking: false },
      // Its preset without thinking penalises repeated tokens, which breaks JSON and ids.
      presence_penalty: 0,
      id_slot: 1,
      lora: [{ id: 0, scale: 1 }],
    });
    await engine.complete({ messages: [{ role: 'user', content: 'x' }], reasoning: { effort: 'low' } });
    expect(m.requests.at(-1)!.body).not.toHaveProperty('presence_penalty');
    await expect(engine.setAdapterScales([{ id: 0, scale: 1 }])).resolves.toBeUndefined();
    expect(await engine.adapters()).toEqual([{ id: 0, path: '/adapters/a/adapter.gguf', scale: 1 }]);
    await expect(engine.setAdapterScales([{ id: 0, scale: 0 }])).resolves.toBeUndefined();
    // Build without slot routes: saves are no-ops and restores miss.
    await expect(engine.saveSlot(2, 'a')).resolves.toBeUndefined();
    expect(await engine.restoreSlot(2, 'a')).toBe(false);
  });

  it('uses slot routes when the build has them', async () => {
    const m = createMockLlm();
    const engine = createGufoEngine({
      ...deps({ profile: 'max' }, { fetch: handlerFetch(m.fetch) }),
      baseUrl: 'http://gufo',
    });
    await engine.complete({ messages: [{ role: 'user', content: 'x' }] }, { slot: 2 });
    await engine.saveSlot(2, 'side');
    expect(await engine.restoreSlot(2, 'side')).toBe(true);
  });

  it('derives throughput from cumulative counters when idle gauges report zero (llama.cpp & Gufo)', async () => {
    const idlePrometheus = [
      'llamacpp:prompt_tokens_total 81200',
      'llamacpp:prompt_seconds_total 89.4634',
      'llamacpp:tokens_predicted_total 4897',
      'llamacpp:tokens_predicted_seconds_total 85.5914',
      'llamacpp:prompt_tokens_seconds 0',
      'llamacpp:predicted_tokens_seconds 0',
    ].join('\n');
    const freshPrometheus = [
      'llamacpp:prompt_tokens_total 0',
      'llamacpp:prompt_seconds_total 0',
      'llamacpp:tokens_predicted_total 0',
      'llamacpp:tokens_predicted_seconds_total 0',
      'llamacpp:prompt_tokens_seconds 0',
      'llamacpp:predicted_tokens_seconds 0',
    ].join('\n');
    const gaugeOnlyPrometheus = ['llamacpp:prompt_tokens_seconds 450.5', 'llamacpp:predicted_tokens_seconds 42.2'].join(
      '\n',
    );

    // Direct helper cases
    const avg = extractThroughput(parsePrometheus(idlePrometheus));
    expect(avg.prefill).toBeCloseTo(81200 / 89.4634, 4);
    expect(avg.decode).toBeCloseTo(4897 / 85.5914, 4);
    expect(extractThroughput(parsePrometheus(freshPrometheus))).toEqual({});
    expect(extractThroughput(parsePrometheus(gaugeOnlyPrometheus))).toEqual({ prefill: 450.5, decode: 42.2 });

    // Both llama.cpp and Gufo engines expose the same counter-backed averages.
    const serve = (body: string) => handlerFetch(async () => new Response(`${body}\n`, { status: 200 }));
    const llama = createLlamaCppEngine({ ...deps({}, { fetch: serve(idlePrometheus) }), baseUrl: 'http://llama' });
    const gufo = createGufoEngine({
      ...deps({ profile: 'turbo' }, { fetch: serve(idlePrometheus) }),
      baseUrl: 'http://gufo',
    });
    for (const eng of [llama, gufo]) {
      const m = await eng.metrics();
      expect(m.prefill).toBeCloseTo(907.6337, 3);
      expect(m.decode).toBeCloseTo(57.2137, 3);
    }

    const freshLlama = createLlamaCppEngine({
      ...deps({}, { fetch: serve(freshPrometheus) }),
      baseUrl: 'http://llama-fresh',
    });
    const freshMetrics = await freshLlama.metrics();
    expect(freshMetrics.prefill).toBeUndefined();
    expect(freshMetrics.decode).toBeUndefined();
  });
});

describe('profile-based engine selection', () => {
  it('picks llama.cpp for standard/lean and Gufo for turbo/max', async () => {
    const m = createMockLlm();
    for (const [profile, gufo] of [
      ['standard', false],
      ['lean', false],
      ['turbo', true],
      ['max', true],
    ] as const) {
      const engine = createChatEngine({ ...deps({ profile }, { fetch: handlerFetch(m.fetch) }), baseUrl: 'http://e' });
      await engine.complete({ messages: [{ role: 'user', content: 'x' }], reasoning: { effort: 'high' } });
      const body = m.requests.at(-1)!.body;
      expect(body.reasoning_effort !== undefined).toBe(gufo);
      expect(body.cache_prompt).toBe(gufo ? undefined : true);
    }
  });

  it('plain OpenAI engines treat slots and adapters as unsupported', async () => {
    const m = createMockLlm();
    const engine = createOpenAIChatEngine({ ...deps({}, { fetch: handlerFetch(m.fetch) }), baseUrl: 'http://o' });
    await engine.saveSlot(0, 'x');
    expect(await engine.restoreSlot(0, 'x')).toBe(false);
    await expect(engine.setAdapterScales([{ id: 0, scale: 1 }])).rejects.toMatchObject({ code: 'unsupported' });
    await engine.complete({ messages: [{ role: 'user', content: 'x' }], reasoning: { effort: 'medium' } });
    expect(m.requests.at(-1)!.body.reasoning_effort).toBe('medium');
  });
});

describe('profile-following chat engine', () => {
  it('resolves flavour and URL from the live profile on every call', async () => {
    const m = createMockLlm();
    const urls: string[] = [];
    const fetch = handlerFetch(async (req) => {
      urls.push(new URL(req.url).origin);
      return m.fetch(req);
    });
    let profile: EngineProfile = 'standard';
    const engine = createChatEngine({
      ...deps({ profile: 'standard' }, { fetch }),
      baseUrl: 'http://ignored',
      profile: () => profile,
      engineUrls: { core: 'http://core', gufo: 'http://gufo' },
    });
    const ask = () => engine.complete({ messages: [{ role: 'user', content: 'x' }], reasoning: { effort: 'high' } });
    await ask();
    expect(urls.at(-1)).toBe('http://core');
    expect(m.requests.at(-1)!.body.cache_prompt).toBe(true);
    // PUT /system/profile → turbo: the same engine object now talks to Gufo.
    profile = 'turbo';
    await ask();
    expect(urls.at(-1)).toBe('http://gufo');
    expect(m.requests.at(-1)!.body).toMatchObject({ reasoning_effort: 'high', model: 'qwen4-35b-a3b' });
    await expect(engine.setAdapterScales([{ id: 0, scale: 1 }])).rejects.toMatchObject({ code: 'http' });
    profile = 'max';
    await ask();
    expect(m.requests.at(-1)!.body.model).toBe('qwen3.8-flash-next');
    profile = 'lean';
    expect((await engine.health()).status).toBe('ok');
    expect(urls.at(-1)).toBe('http://core');
    // Without a profile source the default config URLs are not used: baseUrl is.
    const fixed = createChatEngine({ ...deps({ profile: 'max' }, { fetch }), baseUrl: 'http://fixed' });
    await fixed.complete({ messages: [{ role: 'user', content: 'x' }] });
    expect(urls.at(-1)).toBe('http://fixed');
  });
});

describe('truncated turns', () => {
  const sse = (events: unknown[]) =>
    new Response(`${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')}data: [DONE]\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    });

  it('never reports a tool call cut off by finish_reason=length as complete', async () => {
    const fetch = handlerFetch(async () =>
      sse([
        {
          choices: [
            {
              delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'get_weather', arguments: '{"ci' } }] },
              finish_reason: null,
            },
          ],
        },
        { choices: [{ delta: {}, finish_reason: 'length' }] },
      ]),
    );
    const engine = createLlamaCppEngine({ ...deps({}, { fetch }), baseUrl: 'http://e' });
    const chunks = await all(engine.chat({ messages: [{ role: 'user', content: 'weather?' }] }));
    expect(chunks.filter((c) => c.type === 'tool_call')).toEqual([]);
    expect(chunks.filter((c) => c.type === 'tool_call_delta')).toHaveLength(1);
    expect(chunks.at(-1)).toEqual({ type: 'done', finish_reason: 'length' });
  });

  it('complete() drops tool calls of a length-truncated turn', async () => {
    const fetch = handlerFetch(async () =>
      Response.json({
        choices: [
          {
            finish_reason: 'length',
            message: {
              content: '',
              tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"ci' } }],
            },
          },
        ],
      }),
    );
    const engine = createLlamaCppEngine({ ...deps({}, { fetch }), baseUrl: 'http://e' });
    const r = await engine.complete({ messages: [{ role: 'user', content: 'weather?' }] });
    expect(r).toMatchObject({ tool_calls: [], finish_reason: 'length' });
  });
});

describe('transport and retries', () => {
  const failing = (code: string) => {
    let calls = 0;
    const fetch = (async () => {
      calls++;
      throw new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });
    }) as unknown as typeof globalThis.fetch;
    return { fetch, calls: () => calls };
  };

  it('retries a chat POST only when the connection was never made', async () => {
    const refused = failing('ECONNREFUSED');
    const a = createLlamaCppEngine({ ...deps({}, { fetch: refused.fetch }), baseUrl: 'http://e', retryDelayMs: 1 });
    await expect(a.complete({ messages: [{ role: 'user', content: 'x' }] })).rejects.toMatchObject({
      code: 'unavailable',
    });
    expect(refused.calls()).toBe(3);

    for (const code of ['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'ECONNRESET', 'UND_ERR_SOCKET']) {
      const f = failing(code);
      const b = createLlamaCppEngine({ ...deps({}, { fetch: f.fetch }), baseUrl: 'http://e', retryDelayMs: 1 });
      await expect(b.complete({ messages: [{ role: 'user', content: 'x' }] })).rejects.toMatchObject({
        code: 'disconnected',
      });
      expect(f.calls()).toBe(1);
      // Idempotent reads are still retried.
      await expect(b.slots()).rejects.toMatchObject({ code: 'unavailable' });
    }
    expect(errorCode(new TypeError('x', { cause: { code: 'ECONNREFUSED' } }))).toBe('ECONNREFUSED');
    expect(isConnectFailure(new TypeError('fetch failed'))).toBe(true);
  });

  it('the default transport has no 300 s header timeout (configurable)', { timeout: 15_000 }, async () => {
    let hits = 0;
    const server = createServer((_req, res) => {
      hits++;
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'slow answer' } }] }));
      }, 1500);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      // A tight header timeout (undici's timers have ~1 s resolution) fails and is not retried:
      // the engine may already be generating.
      const tight = createLlamaCppEngine({ ...deps(), baseUrl: url, requestTimeoutMs: 50, retryDelayMs: 1 });
      await expect(tight.complete({ messages: [{ role: 'user', content: 'x' }] })).rejects.toMatchObject({
        code: 'disconnected',
      });
      expect(hits).toBe(1);
      // The default (no timeout) waits for the slow completion.
      const engine = createLlamaCppEngine({ ...deps(), baseUrl: url });
      expect((await engine.complete({ messages: [{ role: 'user', content: 'x' }] })).text).toBe('slow answer');
      expect(await (await engineFetch(0)(url)).json()).toMatchObject({ choices: [{ finish_reason: 'stop' }] });
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });
});

describe('embed engine', () => {
  it('batches by 64, prefixes queries and preserves order', async () => {
    const m = createMockLlm();
    const bodies: { input: string[] }[] = [];
    const spy = handlerFetch(async (req) => {
      bodies.push((await req.clone().json()) as { input: string[] });
      return m.fetch(req);
    });
    const embed = createEmbedEngine({ ...deps({}, { fetch: spy }), baseUrl: 'http://embed' });
    expect(embed.dim).toBe(1024);
    const texts = Array.from({ length: 130 }, (_, i) => `document number ${i}`);
    const vecs = await embed.embed(texts, 'doc');
    expect(vecs).toHaveLength(130);
    expect(bodies.map((b) => b.input.length)).toEqual([64, 64, 2]);
    const [again] = await embed.embed(['document number 129'], 'doc');
    expect(Array.from(again!)).toEqual(Array.from(vecs[129]!));
    await embed.embed(['where is it'], 'query');
    expect(bodies.at(-1)!.input[0]).toBe(
      'Instruct: Given a personal-assistant query, retrieve relevant memories and messages\nQuery: where is it',
    );
    expect(await embed.embed([], 'doc')).toEqual([]);
  });

  it('rejects vectors of the wrong dimension', async () => {
    const m = createMockLlm({ embedDim: 384 });
    const embed = createEmbedEngine({ ...deps({}, { fetch: handlerFetch(m.fetch) }), baseUrl: 'http://embed' });
    await expect(embed.embed(['x'], 'doc')).rejects.toMatchObject({ code: 'bad_response' });
    const small = createEmbedEngine({
      ...deps({}, { fetch: handlerFetch(m.fetch) }),
      baseUrl: 'http://embed',
      dim: 384,
    });
    expect((await small.embed(['x'], 'doc'))[0]).toHaveLength(384);
  });
});

describe('wire helpers', () => {
  it('parses SSE with CRLF, comments and multi-line data', async () => {
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(': keep-alive\r\n\r\ndata: {"a":'));
        c.enqueue(enc.encode('1}\r\n\r\ndata: line1\ndata: line2\n\ndata: [DONE]'));
        c.close();
      },
    });
    const out: string[] = [];
    for await (const d of readSse(body)) out.push(d);
    expect(out).toEqual(['{"a":1}', 'line1\nline2', '[DONE]']);
  });

  it('keeps text held back as a possible <think> tag when structured reasoning starts', async () => {
    const events = [
      { choices: [{ delta: { content: 'a <' } }] },
      { choices: [{ delta: { reasoning_content: 'hm' } }] },
      { choices: [{ delta: { content: ' b' }, finish_reason: 'stop' }] },
    ];
    const engine = createLlamaCppEngine({
      ...deps(),
      baseUrl: 'http://core.local',
      fetch: async () =>
        new Response(`${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')}data: [DONE]\n\n`, {
          headers: { 'content-type': 'text/event-stream' },
        }),
    });
    const res = await collectChat(engine.chat({ messages: [{ role: 'user', content: 'hi' }] }));
    expect(res.text).toBe('a < b');
    expect(res.thinking).toBe('hm');
  });

  it('maps usage, kwargs, slot names, JSON answers and metrics', () => {
    expect(mapUsage(undefined, { prompt_n: 10, cache_n: 90, predicted_n: 5, prompt_ms: 12, predicted_ms: 40 })).toEqual(
      {
        prompt_tokens: 100,
        completion_tokens: 5,
        cached_tokens: 90,
        prefill_ms: 12,
        decode_ms: 40,
      },
    );
    expect(mapUsage()).toBeUndefined();
    expect(chatTemplateKwargs({})).toEqual({});
    expect(chatTemplateKwargs({ reasoning: { effort: 'off' } })).toEqual({ enable_thinking: false });
    expect(slotFilename('thread 4/../x')).toBe('thread_4_.._x.bin');
    expect(slotFilename('..hidden')).toBe('_hidden.bin');
    expect(() => slotFilename('')).toThrow();
    expect(parseJsonAnswer('<think>hmm</think>\n```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parsePrometheus('# HELP x\nllamacpp:a 1.5\nfoo{l="1"} 2\nbad line')).toEqual({ 'llamacpp:a': 1.5, foo: 2 });
  });
});
