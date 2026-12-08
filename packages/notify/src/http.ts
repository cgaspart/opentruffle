import { type ApiError, routes, type SqlDb } from '@opentruffle/shared';
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { SubscriptionError, savePushSubscription, toDevice } from './webpush.js';

/**
 * Routes owned by notify (`shared/api.ts`): `POST /devices/:id/push` stores a device's
 * PushSubscription, `GET /push/vapid` returns the VAPID public key the PWA subscribes with.
 * Mounted by the server under `/api` behind session auth.
 */
export interface NotifyHttpDeps {
  db: SqlDb;
  vapidPublicKey(): Promise<string>;
  allowLocalHttp?: boolean;
}

const apiError = (code: string, message: string, details?: unknown): ApiError => ({
  error: { code, message, ...(details !== undefined ? { details } : {}) },
});

export function createNotifyHttp(deps: NotifyHttpDeps): Hono {
  const app = new Hono();
  const fail = (status: ContentfulStatusCode, code: string, message: string, details?: unknown) =>
    new Response(JSON.stringify(apiError(code, message, details)), {
      status,
      headers: { 'content-type': 'application/json' },
    });

  const subscribe = routes['POST /devices/:id/push'];
  app.post(subscribe.path, async (c) => {
    const params = subscribe.params.safeParse(c.req.param());
    if (!params.success) return fail(400, 'invalid_params', 'invalid device id', params.error.issues);
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return fail(400, 'invalid_json', 'request body must be JSON');
    }
    const body = subscribe.body.safeParse(raw);
    if (!body.success) return fail(400, 'validation_error', 'invalid push subscription', body.error.issues);
    try {
      const row = savePushSubscription(deps.db, params.data.id, body.data, {
        allowLocalHttp: deps.allowLocalHttp === true,
      });
      if (!row) return fail(404, 'not_found', `device ${params.data.id} not found`);
      return c.json(toDevice(row), 200);
    } catch (err) {
      if (err instanceof SubscriptionError) return fail(400, 'invalid_subscription', err.message);
      throw err;
    }
  });

  const vapid = routes['GET /push/vapid'];
  app.get(vapid.path, async (c) => c.json({ public_key: await deps.vapidPublicKey() }, 200));

  return app;
}
