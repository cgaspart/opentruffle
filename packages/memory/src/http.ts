import { type ApiError, routes } from '@opentruffle/shared';
import { type Context, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { z } from 'zod';
import { emitChanged, type MemoryContext } from './context.js';
import type { Entities } from './entities.js';
import type { Insights } from './insights.js';
import {
  MemoryNotFoundError,
  MemoryRetiredError,
  normText,
  ProfileKeyConflictError,
  type Repo,
  TrustBlockedError,
} from './repo.js';
import type { Writer } from './writer.js';

/**
 * Memory routes (§3.4 Memory, Settings → Memory): profile, memory items with tag search and
 * autocomplete, insights, custom instructions and entities. Every edit here is a direct user
 * edit: `trust='user'`, insight changes with `cause_kind='user_edit'`. Statement edits are
 * ADD-only (the previous version is kept as retracted history); DELETE of a memory or profile
 * entry is a hard delete of its whole version chain (the user asked for it to be forgotten).
 */

export interface MemoryHttpDeps {
  ctx: MemoryContext;
  repo: Repo;
  insights: Insights;
  entities: Entities;
  writer: Writer;
}

const apiError = (code: string, message: string, details?: unknown): ApiError => ({
  error: { code, message, ...(details !== undefined ? { details } : {}) },
});

const fail = (status: ContentfulStatusCode, code: string, message: string, details?: unknown) =>
  new Response(JSON.stringify(apiError(code, message, details)), {
    status,
    headers: { 'content-type': 'application/json' },
  });

async function readBody<S extends z.ZodType>(
  c: Context,
  schema: S,
): Promise<{ ok: true; data: z.infer<S> } | { ok: false; res: Response }> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return { ok: false, res: fail(400, 'invalid_json', 'request body must be JSON') };
  }
  const r = schema.safeParse(raw);
  if (!r.success) return { ok: false, res: fail(400, 'validation_error', 'invalid request body', r.error.issues) };
  return { ok: true, data: r.data };
}

function readQuery<S extends z.ZodType>(
  c: Context,
  schema: S,
): { ok: true; data: z.infer<S> } | { ok: false; res: Response } {
  const r = schema.safeParse(c.req.query());
  if (!r.success) return { ok: false, res: fail(400, 'validation_error', 'invalid query', r.error.issues) };
  return { ok: true, data: r.data };
}

export function createMemoryHttp(d: MemoryHttpDeps): Hono {
  const { ctx, repo, insights, entities, writer } = d;
  const app = new Hono();

  app.onError((err) => {
    if (err instanceof MemoryNotFoundError) return fail(404, 'not_found', err.message);
    if (err instanceof TrustBlockedError) return fail(409, 'trust_blocked', err.message);
    if (err instanceof MemoryRetiredError) return fail(409, 'not_current', err.message);
    if (err instanceof ProfileKeyConflictError) return fail(409, 'conflict', err.message);
    ctx.log.error('memory http error', { err: String(err) });
    return fail(500, 'internal', 'internal error');
  });

  // ---- profile ---------------------------------------------------------------------------
  app.get(routes['GET /memory/profile'].path, (c) => c.json({ entries: repo.activeProfile() }, 200));

  app.get(routes['GET /memory/profile/:id'].path, (c) => {
    const e = repo.getProfile(c.req.param('id'));
    return e ? c.json(e, 200) : fail(404, 'not_found', 'profile entry not found');
  });

  const createProfile = routes['POST /memory/profile'];
  app.post(createProfile.path, async (c) => {
    const b = await readBody(c, createProfile.body);
    if (!b.ok) return b.res;
    if (!b.data.key.trim() || !b.data.value.trim()) {
      return fail(400, 'validation_error', 'key and value must be non-empty');
    }
    const r = await writer.setProfile(b.data.key, b.data.value, { trust: 'user', cause: 'user_edit' });
    if (!r.entry) return fail(409, 'trust_blocked', 'profile entry not written');
    return c.json(r.entry, 201);
  });

  const patchProfile = routes['PATCH /memory/profile/:id'];
  app.patch(patchProfile.path, async (c) => {
    const b = await readBody(c, patchProfile.body);
    if (!b.ok) return b.res;
    if (b.data.key !== undefined && !b.data.key.trim()) {
      return fail(400, 'validation_error', 'key must be non-empty');
    }
    if (b.data.value !== undefined && !b.data.value.trim()) {
      return fail(400, 'validation_error', 'value must be non-empty');
    }
    const cur = repo.getProfile(c.req.param('id'));
    if (!cur) return fail(404, 'not_found', 'profile entry not found');
    const key = b.data.key?.trim() ?? cur.key;
    const value = b.data.value?.trim() ?? cur.value;
    if (cur.superseded_by !== null || cur.retired_at !== null) {
      // Correcting a historical version would retract the current truth: edit the head instead.
      let head = cur;
      const seen = new Set<string>();
      while (head.superseded_by && !seen.has(head.id)) {
        seen.add(head.id);
        const next = repo.getProfile(head.superseded_by);
        if (!next) break;
        head = next;
      }
      return fail(409, 'not_current', 'profile entry is not the current version; edit the current one', {
        current_id: head.id !== cur.id && head.retired_at === null ? head.id : null,
      });
    }
    if (key === cur.key && normText(value) === normText(cur.value) && value === cur.value) return c.json(cur, 200);
    // A Settings edit corrects the entry: the old row is retracted, the new one keeps its validity.
    const next = repo.supersedeProfile(cur.id, { key, value }, { trust: 'user', reason: 'corrected' });
    return c.json(next, 200);
  });

  app.delete(routes['DELETE /memory/profile/:id'].path, (c) =>
    repo.deleteProfile(c.req.param('id'))
      ? c.json({ ok: true as const }, 200)
      : fail(404, 'not_found', 'profile entry not found'),
  );

  // ---- memory items ----------------------------------------------------------------------
  const listItems = routes['GET /memory/items'];
  app.get(listItems.path, (c) => {
    const q = readQuery(c, listItems.query);
    if (!q.ok) return q.res;
    return c.json(
      repo.listMemories({
        q: q.data.q,
        tag: q.data.tag,
        includeRetired: q.data.include_retired,
        cursor: q.data.cursor,
        limit: q.data.limit,
      }),
      200,
    );
  });

  app.get(routes['GET /memory/items/:id'].path, (c) => {
    const m = repo.getMemory(c.req.param('id'));
    return m ? c.json(m, 200) : fail(404, 'not_found', 'memory not found');
  });

  const createItem = routes['POST /memory/items'];
  app.post(createItem.path, async (c) => {
    const b = await readBody(c, createItem.body);
    if (!b.ok) return b.res;
    if (!b.data.text.trim()) return fail(400, 'validation_error', 'text must be non-empty');
    if (b.data.valid_from !== undefined && b.data.valid_to !== undefined && b.data.valid_from > b.data.valid_to) {
      return fail(400, 'validation_error', 'valid_from must be <= valid_to');
    }
    const unknown = b.data.entity_ids.filter((id) => !entities.get(id));
    if (unknown.length) return fail(400, 'validation_error', `unknown entity ids: ${unknown.join(', ')}`);
    const r = await writer.write(
      {
        text: b.data.text,
        ...(b.data.kind ? { kind: b.data.kind } : {}),
        tags: b.data.tags,
        entity_ids: b.data.entity_ids,
        ...(b.data.importance !== undefined ? { importance: b.data.importance } : {}),
        ...(b.data.confidence !== undefined ? { confidence: b.data.confidence } : {}),
        valid_from: b.data.valid_from ?? null,
        valid_to: b.data.valid_to ?? null,
        created_by: 'user',
        trust: 'user',
      },
      { cause: 'user_edit' },
    );
    if (!r.memory) return fail(400, 'not_saved', r.reason ?? 'memory not saved');
    return c.json(r.memory, 201);
  });

  const patchItem = routes['PATCH /memory/items/:id'];
  app.patch(patchItem.path, async (c) => {
    const b = await readBody(c, patchItem.body);
    if (!b.ok) return b.res;
    const p = b.data;
    if (p.text !== undefined && !p.text.trim()) return fail(400, 'validation_error', 'text must be non-empty');
    const cur = repo.getMemory(c.req.param('id'));
    if (!cur) return fail(404, 'not_found', 'memory not found');
    if (p.entity_ids) {
      const unknown = p.entity_ids.filter((id) => !entities.get(id));
      if (unknown.length) return fail(400, 'validation_error', `unknown entity ids: ${unknown.join(', ')}`);
    }
    const nextValidFrom = p.valid_from !== undefined ? p.valid_from : (cur.valid_from ?? null);
    const nextValidTo = p.valid_to !== undefined ? p.valid_to : (cur.valid_to ?? null);
    if (nextValidTo !== null && (nextValidFrom ?? cur.created_at) > nextValidTo) {
      return fail(400, 'validation_error', 'valid_from must be <= valid_to');
    }
    if (cur.superseded_by !== null || cur.retired_at !== null) {
      // Editing a historical or retired version (statement, validity, or metadata) would corrupt history.
      const head = repo.headMemory(cur.id);
      return fail(409, 'not_current', 'memory is not the current version; edit the current one', {
        current_id: head && head.id !== cur.id && head.retired_at === null ? head.id : null,
      });
    }
    let result = cur;
    const textChanged = p.text !== undefined && p.text.trim() !== cur.text;
    const kindChanged = p.kind !== undefined && p.kind !== cur.kind;
    if (textChanged || kindChanged) {
      // ADD-only: the user's edit corrects the statement; the old version is retracted history.
      result = repo.supersedeMemory(
        cur.id,
        {
          text: p.text?.trim() ?? cur.text,
          kind: p.kind ?? cur.kind,
          tags: p.tags ?? cur.tags,
          entity_ids: p.entity_ids ?? cur.entity_ids,
          importance: p.importance ?? cur.importance,
          confidence: p.confidence ?? cur.confidence,
          valid_from: nextValidFrom,
          valid_to: nextValidTo,
          source_node_ids: cur.source_node_ids,
          created_by: 'user',
          trust: 'user',
        },
        { reason: 'corrected', cause: 'user_edit' },
      );
    } else {
      const validityChanged = p.valid_from !== undefined || p.valid_to !== undefined;
      if (validityChanged) {
        // The user is authoritative about when their own fact held: edit validity, chunks, and links atomically.
        ctx.db.transaction(() => {
          ctx.db
            .prepare('UPDATE memories SET valid_from = ?, valid_to = ?, trust = ?, updated_at = ? WHERE id = ?')
            .run(nextValidFrom, nextValidTo, 'user', ctx.clock.now(), cur.id);
          ctx.db
            .prepare("UPDATE chunks SET occurred_at = ? WHERE owner_type = 'memory' AND owner_id = ?")
            .run(nextValidFrom ?? cur.created_at, cur.id);
          ctx.db
            .prepare(
              "UPDATE entity_links SET valid_from = ?, valid_to = ? WHERE target_type = 'memory' AND target_id = ?",
            )
            .run(nextValidFrom ?? cur.created_at, nextValidTo, cur.id);
        })();
        emitChanged(ctx, { entity: 'memory', op: 'update', id: cur.id, cause: 'user_edit' });
      }
      if (p.tags || p.importance !== undefined || p.entity_ids || p.confidence !== undefined) {
        repo.updateMemoryMeta(cur.id, {
          ...(p.tags ? { tags: p.tags } : {}),
          ...(p.importance !== undefined ? { importance: p.importance } : {}),
          ...(p.entity_ids ? { entity_ids: p.entity_ids } : {}),
          ...(p.confidence !== undefined ? { confidence: p.confidence } : {}),
        });
      }
      result = repo.getMemory(cur.id)!;
    }
    return c.json(result, 200);
  });

  app.delete(routes['DELETE /memory/items/:id'].path, (c) =>
    repo.deleteMemory(c.req.param('id'))
      ? c.json({ ok: true as const }, 200)
      : fail(404, 'not_found', 'memory not found'),
  );

  const tags = routes['GET /memory/tags'];
  app.get(tags.path, (c) => {
    const q = readQuery(c, tags.query);
    if (!q.ok) return q.res;
    return c.json({ tags: repo.tags(q.data.prefix ?? '') }, 200);
  });

  // ---- insights --------------------------------------------------------------------------
  const listInsights = routes['GET /memory/insights'];
  app.get(listInsights.path, (c) => {
    const q = readQuery(c, listInsights.query);
    if (!q.ok) return q.res;
    return c.json(
      {
        insights: insights.list({
          ...(q.data.scope ? { scope: q.data.scope } : {}),
          includeRetired: !!q.data.include_retired,
        }),
      },
      200,
    );
  });

  app.get(routes['GET /memory/insights/:id'].path, (c) => {
    const i = insights.get(c.req.param('id'));
    return i ? c.json(i, 200) : fail(404, 'not_found', 'insight not found');
  });

  const patchInsight = routes['PATCH /memory/insights/:id'];
  app.patch(patchInsight.path, async (c) => {
    const b = await readBody(c, patchInsight.body);
    if (!b.ok) return b.res;
    if (b.data.text !== undefined && !b.data.text.trim()) {
      return fail(400, 'validation_error', 'text must be non-empty');
    }
    const cur = insights.get(c.req.param('id'));
    if (!cur) return fail(404, 'not_found', 'insight not found');
    if (cur.retired_at !== null) return fail(409, 'retired', 'insight is retired');
    const next = insights.update(
      cur.id,
      {
        ...(b.data.text !== undefined ? { text: b.data.text } : {}),
        ...(b.data.scope !== undefined ? { scope: b.data.scope } : {}),
        ...(b.data.scope_ref !== undefined ? { scope_ref: b.data.scope_ref } : {}),
      },
      { kind: 'user_edit' },
    );
    return c.json(next, 200);
  });

  app.delete(routes['DELETE /memory/insights/:id'].path, (c) => {
    const cur = insights.get(c.req.param('id'));
    if (!cur) return fail(404, 'not_found', 'insight not found');
    insights.retire(cur.id, { kind: 'user_edit' });
    return c.json({ ok: true as const }, 200);
  });

  // ---- custom instructions ---------------------------------------------------------------
  app.get(routes['GET /memory/custom-instructions'].path, (c) =>
    c.json({ text: ctx.settings.get('custom_instructions') }, 200),
  );

  const putCi = routes['PUT /memory/custom-instructions'];
  app.put(putCi.path, async (c) => {
    const b = await readBody(c, putCi.body);
    if (!b.ok) return b.res;
    if (b.data.text !== ctx.settings.get('custom_instructions')) {
      ctx.settings.set('custom_instructions', b.data.text);
      emitChanged(ctx, { entity: 'custom_instructions', op: 'update', id: null, cause: 'user_edit' });
    }
    return c.json({ text: ctx.settings.get('custom_instructions') }, 200);
  });

  // ---- entities --------------------------------------------------------------------------
  const listEntities = routes['GET /memory/entities'];
  app.get(listEntities.path, (c) => {
    const q = readQuery(c, listEntities.query);
    if (!q.ok) return q.res;
    return c.json(
      {
        entities: entities.list({
          ...(q.data.q ? { q: q.data.q } : {}),
          ...(q.data.kind ? { kind: q.data.kind } : {}),
        }),
      },
      200,
    );
  });

  app.get(routes['GET /memory/entities/:id'].path, (c) => {
    const e = entities.withLinks(c.req.param('id'), (ids) => repo.memoriesByIds(ids));
    return e ? c.json(e, 200) : fail(404, 'not_found', 'entity not found');
  });

  return app;
}
