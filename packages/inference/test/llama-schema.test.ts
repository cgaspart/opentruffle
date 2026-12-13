import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { gufoFlavor, llamaCppFlavor, llamaCppSchema } from '../src/index.js';

describe('llamaCppSchema', () => {
  const tuple = z.toJSONSchema(z.object({ window: z.tuple([z.string(), z.string()]).optional() }), { io: 'input' });

  it('drops the `items: false` Zod adds to tuples, keeping the tuple itself', () => {
    expect(JSON.stringify(tuple)).toContain('"items":false');
    const out = JSON.stringify(llamaCppSchema(tuple));
    expect(out).not.toContain('"items":false');
    expect(out).toContain('"prefixItems":[{"type":"string"},{"type":"string"}]');
  });

  it('leaves other schemas alone and does not mutate its input', () => {
    const other = { type: 'object', properties: { xs: { type: 'array', items: { type: 'string' } } } };
    expect(llamaCppSchema(other)).toEqual(other);
    const before = JSON.stringify(tuple);
    llamaCppSchema(tuple);
    expect(JSON.stringify(tuple)).toBe(before);
  });

  it('applies to tools and response_format in a request', () => {
    const body = llamaCppFlavor.body(
      {
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: 't', description: 'd', parameters: tuple } }],
        response_format: { type: 'json_schema', json_schema: { name: 'r', schema: tuple, strict: true } },
      } as Parameters<typeof llamaCppFlavor.body>[0],
      { stream: false },
    );
    expect(JSON.stringify(body)).not.toContain('"items":false');
    expect(JSON.stringify(body)).toContain('prefixItems');
  });

  it('gives Gufo a schema it accepts: not strict, and no tuples', () => {
    const schema = z.toJSONSchema(
      z.object({
        window: z.tuple([z.string(), z.string()]).optional(),
        pair: z.tuple([z.string(), z.number()]),
      }),
      { io: 'input' },
    );
    const format = (response_format: unknown) =>
      gufoFlavor.body({ messages: [], response_format } as unknown as Parameters<typeof gufoFlavor.body>[0], {
        stream: false,
      }).response_format;

    const str = { type: 'string' };
    expect(format({ type: 'json_schema', json_schema: { name: 'r', schema, strict: true } })).toMatchObject({
      json_schema: {
        name: 'r',
        strict: false,
        schema: {
          properties: {
            window: { type: 'array', items: str, minItems: 2, maxItems: 2 },
            pair: { type: 'array', items: { anyOf: [str, { type: 'number' }] }, minItems: 2, maxItems: 2 },
          },
          required: ['pair'],
        },
      },
    });
    expect(format({ type: 'json_object' })).toEqual({ type: 'json_object' });
  });
});
