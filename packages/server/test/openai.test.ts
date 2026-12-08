import { GUFO_MODELS } from '@opentruffle/inference';
import { createMemoryLogger } from '@opentruffle/kernel';
import { createMockLlm, type MockLlm, type MockLlmServerHandle } from '@opentruffle/mock-llm';
import { type DreamStatus, type EngineProfile, OtConfig, SLOTS } from '@opentruffle/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { HttpError } from '../src/http-util.js';
import { engineChatBody, openaiRoutesApp } from '../src/openai.js';

describe('engineChatBody', () => {
  it('pins llama-server callers to the worker slot and maps reasoning to the chat template', () => {
    const out = engineChatBody(
      {
        model: 'whatever',
        id_slot: 0,
        messages: [],
        reasoning: { enabled: false },
        chat_template_kwargs: { foo: 1 },
      },
      { engine: 'llamacpp', model: 'core' },
    );
    expect(out).toEqual({
      model: 'core',
      messages: [],
      id_slot: SLOTS.worker,
      chat_template_kwargs: { foo: 1, enable_thinking: false },
    });
  });

  it('maps reasoning to reasoning_effort for Gufo and never sends a slot', () => {
    expect(
      engineChatBody({ messages: [], reasoning: { enabled: false }, id_slot: 1 }, { engine: 'gufo', model: 'g' }),
    ).toEqual({ messages: [], model: 'g', reasoning_effort: 'none' });
    expect(engineChatBody({ messages: [], reasoning: { enabled: true } }, { engine: 'gufo', model: 'g' })).toEqual({
      messages: [],
      model: 'g',
      reasoning_effort: 'medium',
    });
    expect(engineChatBody({ messages: [] }, { engine: 'gufo', model: 'g' })).toEqual({ messages: [], model: 'g' });
  });
});

describe('/v1 and /if2/v1 proxy against mock-llm', () => {
  let mock: MockLlm;
  let handle: MockLlmServerHandle;
  let profile: EngineProfile;
  let dreamStatus: Partial<DreamStatus>;
  let activity: string[];
  let app: ReturnType<typeof openaiRoutesApp>;
  const NOW = 1_800_000_000_000;

  beforeAll(async () => {
    mock = createMockLlm({
      tokensPerSecond: 0,
      scenarios: [
        {
          name: 'v1-hello',
          priority: 50,
          match: { last_user_regex: 'hello proxy' },
          steps: [{ text: 'Hello from the engine.' }],
        },
      ],
    });
    handle = await mock.listen({ port: 0 });
  });

  afterAll(async () => {
    await handle.close();
  });

  beforeEach(() => {
    mock.reset();
    profile = 'standard';
    dreamStatus = { current: null, back_by: null };
    activity = [];
    const config = OtConfig.parse({
      engines: { core_url: handle.url, gufo_url: `${handle.url}/`, embed_url: handle.url },
    });
    app = openaiRoutesApp({
      config,
      profile: () => profile,
      dream: () => ({
        status: () => dreamStatus as DreamStatus,
        noteActivity: (source) => {
          activity.push(source);
        },
      }),
      log: createMemoryLogger('error').log,
      now: () => NOW,
    });
    // createApp's error handler: HttpError (validation) → its own status.
    app.onError((err) => {
      if (err instanceof HttpError) return err.toResponse();
      throw err;
    });
  });

  const chat = (path: string, body: Record<string, unknown>) =>
    app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  it('lists the models', async () => {
    const res = await app.request('/v1/models');
    const body = (await res.json()) as { data: { id: string; created: number }[] };
    expect(body.data.map((m) => m.id)).toEqual(['core', 'embed']);
    expect(body.data[0]?.created).toBe(NOW / 1000);
    expect((await app.request('/if2/v1/models')).status).toBe(200);
  });

  it('proxies a chat completion to llama-server on the worker slot', async () => {
    const res = await chat('/v1/chat/completions', {
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hello proxy' }],
      reasoning: { enabled: false },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { choices: { message: { content: string } }[] };
    expect(body.choices[0]?.message.content).toBe('Hello from the engine.');
    const sent = mock.requests.at(-1)!;
    expect(sent.body).toMatchObject({
      model: 'core',
      id_slot: SLOTS.worker,
      chat_template_kwargs: { enable_thinking: false },
    });
    expect(sent.body).not.toHaveProperty('reasoning');
    expect(activity).toEqual(['v1']);
  });

  it('streams through the /if2/v1 alias', async () => {
    const res = await chat('/if2/v1/chat/completions', {
      model: 'core',
      stream: true,
      messages: [{ role: 'user', content: 'hello proxy' }],
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('cache-control')).toBe('no-store, no-transform');
    const text = await res.text();
    expect(text).toContain('data: [DONE]');
    const content = text
      .split('\n')
      .filter((l) => l.startsWith('data: {'))
      .map((l) => JSON.parse(l.slice(6)) as { choices: { delta: { content?: string } }[] })
      .map((c) => c.choices[0]?.delta.content ?? '')
      .join('');
    expect(content).toBe('Hello from the engine.');
  });

  it('uses Gufo and its model on the turbo profile', async () => {
    profile = 'turbo';
    const res = await chat('/v1/chat/completions', {
      model: 'core',
      messages: [{ role: 'user', content: 'hello proxy' }],
      reasoning: { enabled: false },
    });
    expect(res.status).toBe(200);
    const sent = mock.requests.at(-1)!;
    expect(sent.body).toMatchObject({ model: GUFO_MODELS.turbo, reasoning_effort: 'none' });
    expect(sent.body).not.toHaveProperty('id_slot');
  });

  it('proxies embeddings to the embed engine', async () => {
    const res = await app.request('/v1/embeddings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'text-embedding-3-small', input: ['a cat', 'a dog'] }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { embedding: number[] }[] };
    expect(body.data).toHaveLength(2);
    expect(body.data[0]?.embedding.length).toBeGreaterThan(0);
  });

  it('answers 503 dreaming with Retry-After while Dream trains', async () => {
    dreamStatus = { current: { status: 'training' } as DreamStatus['current'], back_by: NOW + 30 * 60_000 };
    const res = await chat('/v1/chat/completions', { model: 'core', messages: [{ role: 'user', content: 'hi' }] });
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('1800');
    expect(await res.json()).toMatchObject({ error: { code: 'dreaming' } });
    expect(mock.requests).toHaveLength(0);
  });

  it('rejects malformed bodies and reports an unreachable engine', async () => {
    expect((await chat('/v1/chat/completions', { model: 'core' })).status).toBe(400);
    const offline = openaiRoutesApp({
      config: OtConfig.parse({ engines: { core_url: 'http://127.0.0.1:9' } }),
      profile: () => 'standard',
      dream: () => undefined,
      log: createMemoryLogger('error').log,
      now: () => NOW,
    });
    const res = await offline.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'core', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: 'engine_unavailable' } });
  });
});
