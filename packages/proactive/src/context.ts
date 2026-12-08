import {
  type AgentApi,
  type ChatEngine,
  type ChatRequest,
  type Clock,
  type EventBus,
  type JobQueue,
  type Logger,
  type MemoryApi,
  type Notifier,
  type OtConfig,
  type Retriever,
  type SettingsRepo,
  SLOTS,
  type SqlDb,
  type ThreadKind,
} from '@opentruffle/shared';
import { z } from 'zod';
import type { Prompts } from './prompts.js';
import { parseJson, safeTimeZone } from './util.js';

/** Everything the proactive modules share (built once by createProactive). */
export interface ProactiveContext {
  db: SqlDb;
  bus: EventBus;
  jobs: JobQueue;
  clock: Clock;
  log: Logger;
  settings: SettingsRepo;
  config: OtConfig;
  agent: AgentApi;
  retriever: Retriever;
  memory: MemoryApi;
  notifier: Notifier;
  chat: ChatEngine;
  newId: () => string;
  prompts: Prompts;
}

/** The user's timezone (validated; UTC when unset or unknown). */
export const userTimeZone = (ctx: Pick<ProactiveContext, 'settings'>): string =>
  safeTimeZone(ctx.settings.get('timezone'));

// ---------------------------------------------------------------------------
// proactive_state key/value store
// ---------------------------------------------------------------------------

export function stateGet<T>(ctx: Pick<ProactiveContext, 'db'>, key: string): T | undefined {
  const r = ctx.db.prepare<{ value: string }>('SELECT value FROM proactive_state WHERE key = ?').get(key);
  return r ? parseJson<T | undefined>(r.value, undefined) : undefined;
}

export function stateSet(ctx: Pick<ProactiveContext, 'db' | 'clock'>, key: string, value: unknown): void {
  ctx.db
    .prepare(
      `INSERT INTO proactive_state(key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(key, JSON.stringify(value), ctx.clock.now());
}

export function stateDelete(ctx: Pick<ProactiveContext, 'db'>, key: string): void {
  ctx.db.prepare('DELETE FROM proactive_state WHERE key = ?').run(key);
}

// ---------------------------------------------------------------------------
// Read-only views of other packages' tables (only the agent writes `threads`, §3.1)
// ---------------------------------------------------------------------------

export interface ThreadInfo {
  id: number;
  kind: ThreadKind;
  hidden: boolean;
  card_id: string | null;
}

export function threadInfo(ctx: Pick<ProactiveContext, 'db'>, id: number): ThreadInfo | undefined {
  const r = ctx.db
    .prepare<{ id: number; kind: ThreadKind; hidden: number; card_id: string | null }>(
      'SELECT id, kind, hidden, card_id FROM threads WHERE id = ?',
    )
    .get(id);
  return r ? { id: r.id, kind: r.kind, hidden: r.hidden === 1, card_id: r.card_id } : undefined;
}

/** Display name of an installed app (falls back to the bundle id). */
export function appName(ctx: Pick<ProactiveContext, 'db'>, appId: string): string {
  try {
    const r = ctx.db.prepare<{ name: string }>('SELECT name FROM apps WHERE id = ?').get(appId);
    return r?.name ?? appId;
  } catch {
    return appId;
  }
}

// ---------------------------------------------------------------------------
// LLM helpers (worker slot, reasoning off, JSON schema)
// ---------------------------------------------------------------------------

export class LlmOutputError extends Error {
  override name = 'LlmOutputError';
}

/** Extract a JSON value from a completion (tolerates code fences and leading prose). */
export function extractJson(text: string): unknown {
  const t = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(t);
  const body = fenced ? fenced[1]!.trim() : t;
  try {
    return JSON.parse(body);
  } catch {
    const start = body.search(/[[{]/);
    const end = Math.max(body.lastIndexOf('}'), body.lastIndexOf(']'));
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(body.slice(start, end + 1));
      } catch {
        // fall through
      }
    }
    throw new LlmOutputError('completion is not JSON');
  }
}

/** One JSON-schema completion on the worker slot (§2.4 slot 3) with reasoning off. */
export async function completeJson<S extends z.ZodType>(
  ctx: Pick<ProactiveContext, 'chat'>,
  schema: S,
  o: { name: string; system: string; user: string; signal?: AbortSignal; maxTokens?: number },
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
  const res = await ctx.chat.complete(req, { slot: SLOTS.worker, ...(o.signal ? { signal: o.signal } : {}) });
  let raw: unknown = res.json;
  if (raw === undefined || raw === null) raw = extractJson(res.text);
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new LlmOutputError(`${o.name}: invalid output: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/** The user's profile as prompt lines. */
export function profileText(ctx: Pick<ProactiveContext, 'memory' | 'settings' | 'log'>, max = 40): string {
  const lines: string[] = [];
  const name = ctx.settings.get('user_name');
  if (name) lines.push(`- name: ${name}`);
  try {
    for (const p of ctx.memory.profile().slice(0, max)) lines.push(`- ${p.key}: ${p.value}`);
  } catch (err) {
    ctx.log.warn('profile unavailable', { err: String(err) });
  }
  const ci = ctx.settings.get('custom_instructions');
  if (ci.trim()) lines.push(`- custom instructions: ${ci.trim()}`);
  return lines.length ? lines.join('\n') : '(nothing known yet)';
}

/** Current global insights as prompt lines. */
export function insightsText(
  ctx: Pick<ProactiveContext, 'memory' | 'clock' | 'log'>,
  max = 30,
): { text: string; list: string[] } {
  let list: string[] = [];
  try {
    list = ctx.memory
      .insightsAsOf(ctx.clock.now(), 'global')
      .slice(0, max)
      .map((i) => i.text);
  } catch (err) {
    ctx.log.warn('insights unavailable', { err: String(err) });
  }
  return { text: list.length ? list.map((t) => `- ${t}`).join('\n') : '(none yet)', list };
}
