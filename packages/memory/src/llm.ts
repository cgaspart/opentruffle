import type { ChatRequest, ContentPart } from '@opentruffle/shared';
import { z } from 'zod';
import type { MemoryContext } from './context.js';

/** Worker slot for memory jobs (§2.4: slot 3 = workers). */
export const WORKER_SLOT = 3 as const;

export class LlmOutputError extends Error {
  override name = 'LlmOutputError';
}

/** Extract a JSON value from a completion (strips `<think>`, tolerates code fences and prose). */
export function extractJson(text: string): unknown {
  const t = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  // Try raw JSON first so valid JSON containing Markdown fences inside string values is never mangled.
  try {
    return JSON.parse(t);
  } catch {
    // Fall through to fence/brace extraction.
  }
  const outerFence = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(t);
  const body = outerFence ? outerFence[1]!.trim() : t;
  if (outerFence) {
    try {
      return JSON.parse(body);
    } catch {
      // Fall through to brace extraction.
    }
  } else {
    const innerFence = /```(?:json)?\s*\n?([\s\S]*?)\n?```/i.exec(t);
    if (innerFence) {
      try {
        return JSON.parse(innerFence[1]!.trim());
      } catch {
        // Fall through to brace extraction.
      }
    }
  }
  const start = body.search(/[[{]/);
  const end = Math.max(body.lastIndexOf('}'), body.lastIndexOf(']'));
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(body.slice(start, end + 1));
    } catch (err) {
      throw new LlmOutputError(`completion is not valid JSON: ${(err as Error).message}`);
    }
  }
  throw new LlmOutputError('completion is not JSON');
}

/**
 * One JSON-schema completion on the worker slot with reasoning off (§4.6 reflector job), parsed
 * and validated with `schema`. Throws LlmOutputError on unparseable or invalid output.
 */
export async function completeJson<S extends z.ZodType>(
  ctx: Pick<MemoryContext, 'chat'>,
  schema: S,
  o: { name: string; system: string; user: string | ContentPart[]; signal?: AbortSignal; maxTokens?: number },
): Promise<z.infer<S>> {
  const req: ChatRequest = {
    messages: [
      { role: 'system', content: o.system },
      { role: 'user', content: o.user },
    ],
    temperature: 0,
    reasoning: { effort: 'off' },
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: o.name,
        schema: z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>,
        strict: true,
      },
    },
    ...(o.maxTokens ? { max_tokens: o.maxTokens } : {}),
  };
  const res = await ctx.chat.complete(req, { slot: WORKER_SLOT, ...(o.signal ? { signal: o.signal } : {}) });
  let raw: unknown = res.json;
  if (raw === undefined || raw === null) raw = extractJson(res.text);
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new LlmOutputError(`${o.name}: invalid output: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
