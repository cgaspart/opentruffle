import { BUILTIN_TOOL_ARGS, type Tool, type ToolCtx, type ToolProvider, type ToolResult } from '@opentruffle/shared';
import { z } from 'zod';
import type { Insights } from './insights.js';
import type { Repo } from './repo.js';
import type { Retrieval } from './retrieve.js';
import { triggerTrust } from './trust.js';
import { isoDay, truncate } from './util.js';
import type { Writer } from './writer.js';

/**
 * Memory tools (§4.2): memory_search, memory_write, memory_update, memory_retire, profile_set,
 * insight_write, insight_revise. Writes go through the structured writer (dedupe, ADD-only,
 * trust gate). Trust follows the run trigger: only conversational runs write as `agent`;
 * proactive, scheduled, card, worker and API runs act on ingested data, so their writes are
 * external-trust and cannot overwrite the user's own memories (see `triggerTrust`).
 */

export interface MemoryToolDeps {
  repo: Repo;
  insights: Insights;
  retrieval: Retrieval;
  writer: Writer;
}

const schema = (s: z.ZodType) => z.toJSONSchema(s, { io: 'input' }) as Record<string, unknown>;

function parse<S extends z.ZodType>(
  s: S,
  args: unknown,
): { ok: true; data: z.infer<S> } | { ok: false; res: ToolResult } {
  const r = s.safeParse(args);
  if (r.success) return { ok: true, data: r.data };
  return { ok: false, res: { content: `invalid arguments: ${z.prettifyError(r.error)}`, isError: true } };
}

const createdBy = (ctx: ToolCtx) => (triggerTrust(ctx.trigger) === 'external' ? ('app' as const) : ('agent' as const));

export function memoryTools(d: MemoryToolDeps): Tool[] {
  const { repo, insights, retrieval, writer } = d;
  const A = BUILTIN_TOOL_ARGS;

  const search: Tool = {
    name: 'memory_search',
    description:
      'Search long-term memory (facts, preferences, decisions, episodes, profile, past conversations and ' +
      'ingested items). Understands time phrases ("last week", "in October", "as of 2026-03-01", "used to"). ' +
      'Returns ids you can pass to memory_update / memory_retire.',
    inputSchema: schema(A.memory_search),
    annotations: { readOnlyHint: true },
    async execute(args, ctx) {
      const p = parse(A.memory_search, args);
      if (!p.ok) return p.res;
      const limit = Math.min(Math.max(p.data.limit ?? 10, 1), 100);
      const { items } = await retrieval.searchDetailed(
        p.data.query,
        {
          limit,
          ...(p.data.tags?.length ? { tags: p.data.tags, types: ['memory'] } : {}),
        },
        { signal: ctx.signal },
      );
      if (ctx.signal.aborted) return { content: 'aborted', isError: true };
      if (items.length === 0) return { content: 'No matching memories.', data: { items: [] } };
      const lines = items.map((it) => {
        const id = `${it.owner.type === 'memory' ? 'm' : it.owner.type === 'node' ? 'n' : it.owner.type}:${it.owner.id}`;
        const meta = [it.kind, it.trust ? `trust ${it.trust}` : null, it.occurred_at ? isoDay(it.occurred_at) : null]
          .filter(Boolean)
          .join(', ');
        return `- [${id}]${meta ? ` (${meta})` : ''} ${truncate(it.text, 500)}`;
      });
      return { content: lines.join('\n'), data: { items }, citations: items.map((i) => i.citation) };
    },
  };

  const write: Tool = {
    name: 'memory_write',
    description:
      'Save a durable memory: one self-contained statement with names instead of pronouns and absolute dates ' +
      '(e.g. "Sarah Chen prefers oat milk"). Near-duplicates are merged; changed facts supersede the old one.',
    inputSchema: schema(A.memory_write),
    annotations: { readOnlyHint: false, destructiveHint: false },
    async execute(args, ctx) {
      const p = parse(A.memory_write, args);
      if (!p.ok) return p.res;
      if (!p.data.text.trim()) return { content: 'invalid arguments: text must be non-empty', isError: true };
      const r = await writer.write({
        text: p.data.text,
        tags: p.data.tags ?? [],
        entities: p.data.entities ?? [],
        created_by: createdBy(ctx),
        trust: triggerTrust(ctx.trigger),
      });
      const id = r.memory?.id;
      const msg: Record<string, string> = {
        create: `Saved memory m:${id}.`,
        reinforce: `Already known (m:${id}); reinforced.`,
        supersede: `Updated: m:${r.previous?.id} superseded by m:${id}.`,
        historical: `Saved m:${id} as history: m:${r.previous?.id} is newer and stays current.`,
        candidate: `Saved as unverified m:${id} (conflicts with a memory from a more trusted source).`,
        noop: `Nothing saved (${r.reason ?? 'no change'}).`,
      };
      return {
        content: msg[r.op] ?? `Done (${r.op}).`,
        data: { op: r.op, id: id ?? null, previous_id: r.previous?.id ?? null },
      };
    },
  };

  const update: Tool = {
    name: 'memory_update',
    description:
      'Change a memory whose facts changed. The old version is kept as history (valid until now) and a new ' +
      'version is added; use the id from memory_search.',
    inputSchema: schema(A.memory_update),
    annotations: { readOnlyHint: false, destructiveHint: false },
    async execute(args, ctx) {
      const p = parse(A.memory_update, args);
      if (!p.ok) return p.res;
      if (!p.data.text.trim()) return { content: 'invalid arguments: text must be non-empty', isError: true };
      const id = p.data.id.replace(/^m:/, '');
      if (!repo.getMemory(id)) return { content: `memory ${id} not found`, isError: true };
      const r = await writer.update(id, {
        text: p.data.text,
        ...(p.data.tags ? { tags: p.data.tags } : {}),
        created_by: createdBy(ctx),
        trust: triggerTrust(ctx.trigger),
      });
      if (r.op === 'candidate' || r.op === 'blocked') {
        return {
          content: `Not allowed to overwrite m:${id} from this context; saved as unverified m:${r.memory?.id ?? '?'} for review.`,
          data: { op: r.op, id: r.memory?.id ?? null },
        };
      }
      const content =
        r.op === 'reinforce'
          ? `No change needed (m:${r.memory?.id}).`
          : r.op === 'noop'
            ? `No change (${r.reason ?? 'nothing updated'}).`
            : r.op === 'create'
              ? `Target was retired; saved new memory m:${r.memory?.id}.`
              : r.op === 'historical'
                ? `Saved m:${r.memory?.id} as history: m:${r.previous?.id} is newer and stays current.`
                : `Updated: m:${r.previous?.id} → m:${r.memory?.id}.`;
      return {
        content,
        ...(r.op === 'noop' && !r.memory ? { isError: true } : {}),
        data: { op: r.op, id: r.memory?.id ?? null, previous_id: r.previous?.id ?? null },
      };
    },
  };

  const retire: Tool = {
    name: 'memory_retire',
    description: 'Retire a memory that is no longer true or relevant (kept as history, no longer recalled as current).',
    inputSchema: schema(A.memory_retire),
    annotations: { readOnlyHint: false, destructiveHint: false },
    async execute(args, ctx) {
      const p = parse(A.memory_retire, args);
      if (!p.ok) return p.res;
      if (!p.data.reason.trim()) return { content: 'invalid arguments: reason must be non-empty', isError: true };
      const id = p.data.id.replace(/^m:/, '');
      const r = writer.retire(id, p.data.reason, { trust: triggerTrust(ctx.trigger), cause: 'tool' });
      if (r.op === 'noop') return { content: r.reason ?? 'nothing to retire', isError: !r.memory };
      if (r.op === 'blocked') return { content: `Not allowed to retire m:${id} from this context.`, isError: true };
      return { content: `Retired m:${r.memory?.id}.`, data: { id: r.memory?.id } };
    },
  };

  const profileSet: Tool = {
    name: 'profile_set',
    description:
      'Set a user profile entry (short snake_case key such as home_city, employer, partner_name). The previous ' +
      'value is kept as history.',
    inputSchema: schema(A.profile_set),
    annotations: { readOnlyHint: false, destructiveHint: false },
    async execute(args, ctx) {
      const p = parse(A.profile_set, args);
      if (!p.ok) return p.res;
      if (!p.data.key.trim() || !p.data.value.trim()) {
        return { content: 'invalid arguments: key and value must be non-empty', isError: true };
      }
      const r = await writer.setProfile(p.data.key, p.data.value, { trust: triggerTrust(ctx.trigger), cause: 'tool' });
      if (r.op === 'candidate' || r.op === 'blocked') {
        return { content: 'Profile not changed from this context; saved as an unverified note for review.', data: r };
      }
      return {
        content: `Profile ${p.data.key} ${r.op === 'reinforce' ? 'unchanged' : 'set'}.`,
        data: { op: r.op, id: r.entry?.id },
      };
    },
  };

  const insightWrite: Tool = {
    name: 'insight_write',
    description:
      'Record a behavioural insight about how to help this user (scope global, thread or situational). ' +
      'Each change is logged with its cause.',
    inputSchema: schema(A.insight_write),
    annotations: { readOnlyHint: false, destructiveHint: false },
    async execute(args, ctx) {
      const p = parse(A.insight_write, args);
      if (!p.ok) return p.res;
      if (!p.data.text.trim()) return { content: 'invalid arguments: text must be non-empty', isError: true };
      if (triggerTrust(ctx.trigger) === 'external') {
        return { content: 'Insights cannot be written from background runs on ingested data.', isError: true };
      }
      const scopeRef =
        p.data.scope === 'thread' ? (p.data.scope_ref ?? String(ctx.threadId)) : (p.data.scope_ref ?? null);
      const i = insights.create(
        { text: p.data.text, scope: p.data.scope, scope_ref: scopeRef },
        { kind: p.data.cause_kind ?? 'observation' },
      );
      return { content: `Insight i:${i.id} recorded.`, data: { id: i.id } };
    },
  };

  const insightRevise: Tool = {
    name: 'insight_revise',
    description: 'Revise an existing insight after feedback or a correction.',
    inputSchema: schema(A.insight_revise),
    annotations: { readOnlyHint: false, destructiveHint: false },
    async execute(args, ctx) {
      const p = parse(A.insight_revise, args);
      if (!p.ok) return p.res;
      if (!p.data.text.trim()) return { content: 'invalid arguments: text must be non-empty', isError: true };
      if (triggerTrust(ctx.trigger) === 'external') {
        return { content: 'Insights cannot be revised from background runs on ingested data.', isError: true };
      }
      const id = p.data.id.replace(/^i:/, '');
      const cur = insights.get(id);
      if (!cur || cur.retired_at !== null) return { content: `insight ${id} not found`, isError: true };
      const i = insights.update(id, { text: p.data.text }, { kind: p.data.cause_kind ?? 'feedback' });
      return { content: `Insight i:${i.id} revised.`, data: { id: i.id } };
    },
  };

  return [search, write, update, retire, profileSet, insightWrite, insightRevise];
}

export function memoryToolProvider(d: MemoryToolDeps): ToolProvider {
  const list = memoryTools(d);
  return { id: 'memory', tools: () => list };
}
