import { existsSync } from 'node:fs';
import { type ApiError, type DreamDoctorResult, type DreamSettings, routes } from '@opentruffle/shared';
import { type Context, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { z } from 'zod';
import { adapterGguf, DreamConflictError, DreamNotFoundError } from './adapters.js';
import { type DreamContext, WEIGHT_PROFILES } from './context.js';
import type { DoctorOutcome } from './doctor.js';
import type { Orchestrator } from './orchestrator.js';
import { publicDream, publicLesson } from './store.js';
import { errorMessage } from './util.js';

/** Dream routes (§3.4 Dream), mounted under /api by the server. */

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

export interface DreamHttpDeps {
  ctx: DreamContext;
  orchestrator: Orchestrator;
  /** The smoke test (DreamModule.doctor); absent: `POST /dreams/doctor` answers 501. */
  doctor?: (o: { steps?: number; maxSeqLen?: number }) => Promise<DoctorOutcome>;
}

export function createDreamHttp(d: DreamHttpDeps): Hono {
  const { ctx, orchestrator } = d;
  const { store } = ctx;
  const app = new Hono();

  app.onError((err) => {
    if (err instanceof DreamNotFoundError) return fail(404, 'not_found', err.message);
    if (err instanceof DreamConflictError) return fail(409, 'conflict', err.message);
    ctx.log.error('dream http error', { err: errorMessage(err) });
    return fail(500, 'internal', 'internal error');
  });

  /** Run a slow operation in the background (202); failures are logged and pushed as a notification. */
  const background = (what: string, p: Promise<unknown>) => {
    p.catch((e: unknown) => {
      ctx.log.error(`dream: ${what} failed`, { err: errorMessage(e) });
      ctx.bus.emit('notification', {
        title: `Dream: ${what} failed`,
        body: errorMessage(e),
        urgency: 'normal',
        tag: `dream:${what}`,
      });
    });
  };

  const settingsOf = (): DreamSettings => {
    const s = ctx.settings.get('dream');
    return { window: s.window, duration: s.duration, review_before: s.review_before, enabled: s.enabled };
  };

  app.get(routes['GET /dreams'].path, (c) =>
    c.json({ status: orchestrator.status(), dreams: store.dreams().map(publicDream), adapters: store.adapters() }, 200),
  );

  app.get(routes['GET /dreams/pending-lessons'].path, (c) =>
    c.json({ lessons: store.pendingLessons({ includeRejected: true, limit: 500 }).map(publicLesson) }, 200),
  );

  for (const [key, rejected] of [
    ['POST /lessons/:id/reject', true],
    ['POST /lessons/:id/restore', false],
  ] as const) {
    app.post(routes[key].path, (c) => {
      const id = c.req.param('id');
      if (!store.lesson(id)) return fail(404, 'not_found', 'lesson not found');
      const l = store.setRejected(id, rejected, ctx.clock.now());
      return c.json(publicLesson(l as NonNullable<typeof l>), 200);
    });
  }

  app.post(routes['POST /adapters/reset'].path, async (c) => {
    const profile = ctx.profile();
    if (!WEIGHT_PROFILES.has(profile)) {
      return fail(
        409,
        'conflict',
        `adapter changes require the standard, lean, or turbo profile (current: ${profile})`,
      );
    }
    const busy = orchestrator.busyReason();
    if (busy) return fail(409, 'conflict', `cannot change adapters now: ${busy}`);
    background('reset to the base model', orchestrator.activate(null));
    return c.json(orchestrator.status(), 202);
  });

  app.post(routes['POST /adapters/:id/activate'].path, async (c) => {
    const profile = ctx.profile();
    if (!WEIGHT_PROFILES.has(profile)) {
      return fail(
        409,
        'conflict',
        `adapter changes require the standard, lean, or turbo profile (current: ${profile})`,
      );
    }
    const id = c.req.param('id');
    const a = store.adapter(id);
    if (!a) return fail(404, 'not_found', 'adapter not found');
    if (a.promoted_at === null || a.status === 'rejected' || a.status === 'candidate') {
      return fail(409, 'conflict', 'this adapter was never promoted and cannot be activated');
    }
    if (!existsSync(adapterGguf(ctx, a.id))) {
      return fail(409, 'conflict', `adapter ${id} has no GGUF on disk`);
    }
    const busy = orchestrator.busyReason();
    if (busy) return fail(409, 'conflict', `cannot change adapters now: ${busy}`);
    background('rollback', orchestrator.activate(id));
    return c.json(orchestrator.status(), 202);
  });

  app.post(routes['POST /dreams/run-now'].path, async (c) => {
    await orchestrator.runNow();
    return c.json(orchestrator.status(), 202);
  });

  app.post(routes['POST /dreams/wake'].path, (c) => {
    background('wake', orchestrator.wake());
    return c.json(orchestrator.status(), 202);
  });

  // `ot dream doctor` through core (§4.7.3): core already owns the database, the supervisor and
  // the trainer, so the smoke test runs here and its mode change needs no core restart. It runs
  // for minutes and is not cancelled when the client goes away (it restores the engines itself).
  const doctorRoute = routes['POST /dreams/doctor'];
  app.post(doctorRoute.path, async (c) => {
    const b = await readBody(c, doctorRoute.body);
    if (!b.ok) return b.res;
    if (!d.doctor) return fail(501, 'not_supported', 'the smoke test is not available here');
    const previous = ctx.settings.get('dream').mode;
    const profile = ctx.profile();
    if (!WEIGHT_PROFILES.has(profile)) {
      const skipped: DreamDoctorResult = {
        ok: true,
        mode: previous === 'weights' ? 'weights' : 'insights_only',
        reason: `Dream weight updates need the standard, lean, or turbo profile (active: ${profile}); nothing to test`,
        previous_mode: previous,
        report: null,
        serve_check: null,
        skipped: true,
      };
      return c.json(skipped, 200);
    }
    const busy = orchestrator.busyReason();
    if (busy) return fail(409, 'conflict', `cannot run the smoke test now: ${busy}`);
    const out = await d.doctor({
      ...(b.data.steps ? { steps: b.data.steps } : {}),
      ...(b.data.max_seq_len ? { maxSeqLen: b.data.max_seq_len } : {}),
    });
    const result: DreamDoctorResult = {
      ok: out.ok,
      mode: out.mode,
      reason: out.reason,
      previous_mode: previous,
      report: out.report,
      serve_check: out.serveCheck,
    };
    return c.json(result, 200);
  });

  app.get(routes['GET /dreams/settings'].path, (c) => c.json(settingsOf(), 200));

  const put = routes['PUT /dreams/settings'];
  app.put(put.path, async (c) => {
    const b = await readBody(c, put.body);
    if (!b.ok) return b.res;
    const cur = ctx.settings.get('dream');
    ctx.settings.set('dream', { ...cur, ...b.data });
    return c.json(settingsOf(), 200);
  });

  app.get(routes['GET /dreams/:id'].path, (c) => {
    const dream = store.dream(c.req.param('id'));
    if (!dream) return fail(404, 'not_found', 'dream not found');
    const adapter = dream.adapter_id ? (store.adapter(dream.adapter_id) ?? null) : null;
    const parent = adapter?.parent_id ? (store.adapter(adapter.parent_id) ?? null) : null;
    return c.json(
      {
        dream: publicDream(dream),
        lessons: store.lessonsOfDream(dream.id).map(publicLesson),
        adapter,
        parent_adapter: parent,
      },
      200,
    );
  });

  return app;
}
