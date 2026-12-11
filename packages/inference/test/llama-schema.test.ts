import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { llamaCppFlavor, llamaCppSchema } from '../src/index.js';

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
});
