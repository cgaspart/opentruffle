/**
 * Engine contract suite (§7.2): the same assertions run against mock-llm in CI
 * (contract.mock.test.ts) and against a real llama-server on hardware (contract.real.test.ts with
 * OT_ENGINE_URL / OT_EMBED_URL), so the mock cannot drift from reality. Prompts are chosen so a
 * real tool-calling model satisfies them too.
 */
import type { ChatChunk, ChatEngine, ChatRequest, EmbedEngine, ToolSpec } from '@opentruffle/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

export interface ContractTarget {
  chat: ChatEngine;
  embed?: EmbedEngine;
  /** The engine was started with --slot-save-path. */
  slots: boolean;
  teardown?: () => Promise<void>;
}

const WEATHER_TOOL: ToolSpec = {
  type: 'function',
  function: {
    name: 'get_weather',
    description: 'Get the current weather for a city.',
    parameters: {
      type: 'object',
      properties: { city: { type: 'string', description: 'City name' } },
      required: ['city'],
    },
  },
};

async function drain(stream: AsyncIterable<ChatChunk>, onChunk?: (c: ChatChunk) => void): Promise<ChatChunk[]> {
  const out: ChatChunk[] = [];
  for await (const c of stream) {
    out.push(c);
    onChunk?.(c);
  }
  return out;
}

function assertWellFormed(chunks: ChatChunk[]): void {
  const dones = chunks.filter((c) => c.type === 'done');
  expect(dones).toHaveLength(1);
  expect(chunks.at(-1)?.type).toBe('done');
}

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += (a[i] ?? 0) * (b[i] ?? 0);
  return dot;
}

export function engineContract(name: string, setup: () => Promise<ContractTarget>, timeoutMs = 120_000): void {
  describe(`engine contract: ${name}`, () => {
    let t: ContractTarget;
    beforeAll(async () => {
      t = await setup();
    }, timeoutMs);
    afterAll(async () => {
      await t?.teardown?.();
    });

    it('reports health ok', async () => {
      const h = await t.chat.health();
      expect(h.status).toBe('ok');
      expect(typeof h.checked_at).toBe('number');
    });

    it(
      'streams text and ends with exactly one done(stop), with usage',
      async () => {
        const chunks = await drain(
          t.chat.chat(
            { messages: [{ role: 'user', content: 'Reply with one short friendly sentence.' }], max_tokens: 256 },
            { slot: 3 },
          ),
        );
        assertWellFormed(chunks);
        const text = chunks.map((c) => (c.type === 'text' ? c.delta : '')).join('');
        expect(text.trim().length).toBeGreaterThan(0);
        expect(chunks.at(-1)).toEqual({ type: 'done', finish_reason: 'stop' });
        const usage = chunks.find((c) => c.type === 'usage');
        expect(usage?.type === 'usage' && usage.usage.prompt_tokens).toBeGreaterThan(0);
        expect(usage?.type === 'usage' && usage.usage.completion_tokens).toBeGreaterThan(0);
      },
      timeoutMs,
    );

    it(
      'streams a complete tool call whose deltas reassemble to JSON arguments',
      async () => {
        const chunks = await drain(
          t.chat.chat(
            {
              messages: [{ role: 'user', content: 'What is the weather in Paris right now?' }],
              tools: [WEATHER_TOOL],
              tool_choice: 'required',
              reasoning: { effort: 'off' },
            },
            { slot: 3 },
          ),
        );
        assertWellFormed(chunks);
        const call = chunks.find((c) => c.type === 'tool_call');
        expect(call?.type).toBe('tool_call');
        if (call?.type !== 'tool_call') return;
        expect(call.call.function.name).toBe('get_weather');
        expect(call.call.id.length).toBeGreaterThan(0);
        const args = JSON.parse(call.call.function.arguments) as { city?: unknown };
        expect(typeof args.city).toBe('string');
        const deltas = chunks
          .filter((c) => c.type === 'tool_call_delta' && c.index === call.index)
          .map((c) => (c.type === 'tool_call_delta' ? c.args_delta : ''))
          .join('');
        expect(deltas).toBe(call.call.function.arguments);
        expect(chunks.at(-1)).toEqual({ type: 'done', finish_reason: 'tool_calls' });
      },
      timeoutMs,
    );

    it(
      'answers after a tool result',
      async () => {
        const req: ChatRequest = {
          messages: [
            { role: 'user', content: 'What is the weather in Paris right now?' },
            {
              role: 'assistant',
              content: null,
              tool_calls: [
                { id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } },
              ],
            },
            { role: 'tool', tool_call_id: 'call_1', name: 'get_weather', content: 'Sunny, 21°C' },
          ],
          tools: [WEATHER_TOOL],
          reasoning: { effort: 'off' },
          max_tokens: 256,
        };
        const r = await t.chat.complete(req, { slot: 3 });
        expect(r.finish_reason).toBe('stop');
        expect(r.tool_calls).toEqual([]);
        expect(r.text.trim().length).toBeGreaterThan(0);
      },
      timeoutMs,
    );

    it(
      'complete() honours json_schema and returns parsed JSON',
      async () => {
        const r = await t.chat.complete(
          {
            messages: [
              { role: 'system', content: 'Answer in JSON.' },
              { role: 'user', content: 'Name one primary colour.' },
            ],
            response_format: {
              type: 'json_schema',
              json_schema: {
                name: 'colour',
                schema: {
                  type: 'object',
                  properties: { colour: { type: 'string' } },
                  required: ['colour'],
                  additionalProperties: false,
                },
              },
            },
            reasoning: { effort: 'off' },
            max_tokens: 128,
          },
          { slot: 3 },
        );
        expect(r.json).toBeTypeOf('object');
        expect(typeof (r.json as { colour?: unknown }).colour).toBe('string');
        expect(JSON.parse(r.text)).toEqual(r.json);
      },
      timeoutMs,
    );

    it(
      'reasoning off produces no thinking chunks',
      async () => {
        const chunks = await drain(
          t.chat.chat(
            { messages: [{ role: 'user', content: 'Say hello.' }], reasoning: { effort: 'off' }, max_tokens: 64 },
            { slot: 3 },
          ),
        );
        assertWellFormed(chunks);
        expect(chunks.some((c) => c.type === 'thinking')).toBe(false);
      },
      timeoutMs,
    );

    it(
      'aborting mid-stream ends with done(abort)',
      async () => {
        const ac = new AbortController();
        const chunks = await drain(
          t.chat.chat(
            {
              messages: [{ role: 'user', content: 'Count slowly from one to two hundred, one number per line.' }],
              max_tokens: 2048,
            },
            { signal: ac.signal, slot: 3 },
          ),
          (c) => {
            if (c.type === 'text' || c.type === 'thinking') ac.abort();
          },
        );
        expect(chunks.at(-1)).toEqual({ type: 'done', finish_reason: 'abort' });
        expect(chunks.filter((c) => c.type === 'done')).toHaveLength(1);
      },
      timeoutMs,
    );

    it(
      'saves and restores a slot; restoring an unknown save reports false',
      async (ctx) => {
        if (!t.slots) ctx.skip();
        await t.chat.complete(
          { messages: [{ role: 'user', content: 'Remember the word apricot.' }], max_tokens: 32 },
          { slot: 2 },
        );
        await t.chat.saveSlot(2, 'contract-test');
        expect(await t.chat.restoreSlot(2, 'contract-test')).toBe(true);
        expect(await t.chat.restoreSlot(2, `contract-missing-${Date.now()}`)).toBe(false);
      },
      timeoutMs,
    );

    it('accepts an empty LoRA scale update', async () => {
      await expect(t.chat.setAdapterScales([])).resolves.toBeUndefined();
    });

    it(
      'embeds deterministically into unit vectors that rank related text higher',
      async (ctx) => {
        if (!t.embed) ctx.skip();
        const embed = t.embed as EmbedEngine;
        const [q] = await embed.embed(['Where is the Eiffel Tower?'], 'query');
        const [near, far, nearAgain] = await embed.embed(
          [
            'The Eiffel Tower is in Paris, France.',
            'Bananas are rich in potassium.',
            'The Eiffel Tower is in Paris, France.',
          ],
          'doc',
        );
        for (const v of [q, near, far]) {
          expect(v).toHaveLength(embed.dim);
          const norm = Math.sqrt((v as Float32Array).reduce((s, x) => s + x * x, 0));
          expect(norm).toBeCloseTo(1, 3);
        }
        expect(Array.from(nearAgain as Float32Array)).toEqual(Array.from(near as Float32Array));
        expect(cosine(q as Float32Array, near as Float32Array)).toBeGreaterThan(
          cosine(q as Float32Array, far as Float32Array),
        );
      },
      timeoutMs,
    );
  });
}
