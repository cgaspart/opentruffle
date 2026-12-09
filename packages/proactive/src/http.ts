import { type ApiError, routes } from '@opentruffle/shared';
import { type Context, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { z } from 'zod';
import { CardActionError, type CardInteractions } from './cards/interact.js';
import { CardNotFoundError, type CardRepo, CardValidationError } from './cards/repo.js';
import type { ProactiveContext } from './context.js';
import {
  type ProactiveScheduler,
  ScheduleBusyError,
  ScheduleManagedError,
  ScheduleNotFoundError,
  ScheduleValidationError,
} from './scheduler.js';

/**
 * Home and schedule routes (§3.4 Home), mounted under `/api` by the server:
 * `GET /home/cards`, `POST /home/cards/:id/{dismiss,engage,action,ask}`,
 * `GET|POST|PATCH|DELETE /schedules[/:id]`, `POST /schedules/:id/run`.
 */

export interface ProactiveHttpDeps {
  ctx: ProactiveContext;
  cards: CardRepo;
  interactions: CardInteractions;
  scheduler: ProactiveScheduler;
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

export function createProactiveHttp(d: ProactiveHttpDeps): Hono {
  const { ctx, cards, interactions, scheduler } = d;
  const app = new Hono();

  app.onError((err) => {
    if (err instanceof CardNotFoundError || err instanceof ScheduleNotFoundError) {
      return fail(404, 'not_found', err.message);
    }
    if (err instanceof CardValidationError) return fail(400, 'validation_error', err.message, err.issues);
    if (err instanceof ScheduleValidationError || err instanceof CardActionError) {
      return fail(400, 'validation_error', err.message);
    }
    if (err instanceof ScheduleBusyError) return fail(409, 'busy', err.message);
    if (err instanceof ScheduleManagedError) return fail(409, 'managed_schedule', err.message);
    ctx.log.error('proactive http error', { err: String(err) });
    return fail(500, 'internal', 'internal error');
  });

  // ---- Home --------------------------------------------------------------------------------
  app.get(routes['GET /home/cards'].path, (c) => c.json({ cards: cards.active() }, 200));

  app.post(routes['POST /home/cards/:id/dismiss'].path, (c) => {
    cards.dismiss(c.req.param('id'));
    return c.json({ ok: true as const }, 200);
  });

  app.post(routes['POST /home/cards/:id/engage'].path, (c) => {
    cards.engage(c.req.param('id'));
    return c.json({ ok: true as const }, 200);
  });

  const action = routes['POST /home/cards/:id/action'];
  app.post(action.path, async (c) => {
    const b = await readBody(c, action.body);
    if (!b.ok) return b.res;
    const r = await interactions.action(c.req.param('id'), b.data.action_id);
    return c.json(r, 200);
  });

  const ask = routes['POST /home/cards/:id/ask'];
  app.post(ask.path, async (c) => {
    const b = await readBody(c, ask.body);
    if (!b.ok) return b.res;
    const r = await interactions.ask(c.req.param('id'), b.data.text);
    return c.json(r, 202);
  });

  // ---- Schedules -----------------------------------------------------------------------------
  const listRoute = routes['GET /schedules'];
  app.get(listRoute.path, (c) => {
    const q = listRoute.query.safeParse(c.req.query());
    if (!q.success) return fail(400, 'validation_error', 'invalid query', q.error.issues);
    return c.json({ schedules: scheduler.list(q.data.owner ? { owner: q.data.owner } : {}) }, 200);
  });

  app.get(routes['GET /schedules/:id'].path, (c) => c.json(scheduler.require(c.req.param('id')), 200));

  const create = routes['POST /schedules'];
  app.post(create.path, async (c) => {
    const b = await readBody(c, create.body);
    if (!b.ok) return b.res;
    if (b.data.action.type !== 'prompt' && b.data.action.type !== 'tool') {
      return fail(400, 'validation_error', 'user schedules only support prompt and tool actions');
    }
    if (b.data.spec.kind === 'always') {
      return fail(400, 'validation_error', 'user schedules cannot use spec kind "always"');
    }
    return c.json(scheduler.create({ ...b.data, owner: 'user' }), 201);
  });

  const patch = routes['PATCH /schedules/:id'];
  app.patch(patch.path, async (c) => {
    const b = await readBody(c, patch.body);
    if (!b.ok) return b.res;
    const id = c.req.param('id');
    const cur = scheduler.require(id);
    if (cur.owner !== 'user' && Object.entries(b.data).some(([k, v]) => k !== 'enabled' && v !== undefined)) {
      return fail(409, 'managed_schedule', `${cur.owner} schedules can only be enabled or disabled`);
    }
    if (cur.owner === 'user' && b.data.action && b.data.action.type !== 'prompt' && b.data.action.type !== 'tool') {
      return fail(400, 'validation_error', 'user schedules only support prompt and tool actions');
    }
    if (cur.owner === 'user' && b.data.spec?.kind === 'always') {
      return fail(400, 'validation_error', 'user schedules cannot use spec kind "always"');
    }
    return c.json(scheduler.update(id, b.data), 200);
  });

  app.delete(routes['DELETE /schedules/:id'].path, (c) => {
    scheduler.removeUser(c.req.param('id'));
    return c.json({ ok: true as const }, 200);
  });

  app.post(routes['POST /schedules/:id/run'].path, async (c) => {
    const r = await scheduler.runNow(c.req.param('id'));
    return c.json({ run_id: r.runId, job_id: r.jobId }, 202);
  });

  return app;
}
