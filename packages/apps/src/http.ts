import {
  type ApiError,
  type App,
  type CatalogEntry,
  type Connection,
  type ConnectionUpdate,
  type GlobalPermissionSetting,
  type InstallRequest,
  type InstallSession,
  type OAuthCallbackQuery,
  routes,
} from '@opentruffle/shared';
import type { Context } from 'hono';
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { z } from 'zod';
import { InstallError } from './installer.js';

// ---------------------------------------------------------------------------
// Routes owned by apps (§3.4 Apps; schemas in shared/api.ts). Mounted by the server under
// `/api`; session auth is the server's job, except `POST /apps/context`, which this router
// authenticates itself with the connection's app token (Authorization: Bearer ot_app_…).
// ---------------------------------------------------------------------------

export interface AppsHttpDeps {
  catalog(q?: string): Promise<CatalogEntry[]>;
  apps(): App[];
  install(req: InstallRequest): Promise<InstallSession>;
  session(id: string): InstallSession | undefined;
  answer(id: string, answers: Record<string, unknown>): Promise<InstallSession>;
  cancel(id: string): Promise<InstallSession | undefined>;
  settled(id: string): Promise<InstallSession | undefined>;
  uninstall(appId: string, o: { purgeData: boolean }): Promise<boolean>;
  connections(appId: string): Connection[] | undefined;
  addConnection(appId: string, label?: string): Promise<InstallSession>;
  updateConnection(id: string, u: ConnectionUpdate): Promise<Connection | undefined>;
  reconnect(id: string): Promise<InstallSession>;
  removeConnection(id: string, o: { purgeData: boolean }): Promise<boolean>;
  oauthCallback(q: OAuthCallbackQuery): Promise<{ ok: boolean; message: string; session: InstallSession | null }>;
  submitContext(
    token: string,
    body: z.infer<(typeof routes)['POST /apps/context']['body']>,
  ): Promise<{ id: string; deduped: boolean } | 'unauthorized' | 'forbidden'>;
  getGlobalPermission(): GlobalPermissionSetting;
  setGlobalPermission(p: z.infer<(typeof routes)['PUT /permissions/global']['body']>): GlobalPermissionSetting;
  /** OAuth client ID metadata document (served when the box is publicly reachable). */
  clientMetadata(): Record<string, unknown> | null;
  /** How long install routes wait for quick steps before answering (default 1500 ms). */
  waitMs?: number;
}

const apiError = (code: string, message: string, details?: unknown): ApiError => ({
  error: { code, message, ...(details !== undefined ? { details } : {}) },
});

const fail = (status: ContentfulStatusCode, code: string, message: string, details?: unknown) =>
  new Response(JSON.stringify(apiError(code, message, details)), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const installErrorStatus: Record<InstallError['code'], ContentfulStatusCode> = {
  not_found: 404,
  conflict: 409,
  invalid: 400,
  unavailable: 503,
};

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function oauthResultPage(ok: boolean, message: string, appId?: string): string {
  const back = appId ? `/settings/apps/${encodeURIComponent(appId)}` : '/settings/apps';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${ok ? 'Signed in' : 'Sign-in failed'}</title>
<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;padding:16px;background:Canvas;color:CanvasText}
main{max-width:28rem;text-align:center}a{color:LinkText}</style></head>
<body><main><h1>${ok ? 'Signed in' : 'Sign-in failed'}</h1><p>${escapeHtml(message)}</p>
<p><a href="${escapeHtml(back)}">Back to opentruffle</a></p></main>
<script>try{window.opener&&window.opener.postMessage({type:'opentruffle.oauth',ok:${ok}},location.origin)}catch(e){}${ok ? 'setTimeout(function(){try{window.close()}catch(e){}},1200)' : ''}</script>
</body></html>`;
}

async function readJson(c: Context): Promise<{ ok: true; value: unknown } | { ok: false; res: Response }> {
  const text = await c.req.text();
  if (!text.trim()) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, res: fail(400, 'invalid_json', 'request body must be JSON') };
  }
}

export function createAppsHttp(d: AppsHttpDeps): Hono {
  const app = new Hono();
  const waitMs = d.waitMs ?? 1500;

  /** Let quick steps (a form, the OAuth redirect) finish before answering. */
  const briefly = async (s: InstallSession): Promise<InstallSession> => {
    if (s.status !== 'running') return s;
    let timer: NodeJS.Timeout | undefined;
    const r = await Promise.race([
      d.settled(s.id),
      new Promise<undefined>((res) => {
        timer = setTimeout(() => res(undefined), waitMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    return r ?? d.session(s.id) ?? s;
  };

  const guard = async (fn: () => Promise<Response>): Promise<Response> => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof InstallError) return fail(installErrorStatus[err.code], err.code, err.message);
      throw err;
    }
  };

  const R = routes;

  app.get(R['GET /apps/catalog'].path, async (c) => {
    const q = R['GET /apps/catalog'].query.safeParse(c.req.query());
    if (!q.success) return fail(400, 'validation_error', 'invalid query', q.error.issues);
    return c.json({ apps: await d.catalog(q.data.q) }, 200);
  });

  app.get(R['GET /apps'].path, (c) => c.json({ apps: d.apps() }, 200));

  app.post(R['POST /apps/install'].path, (c) =>
    guard(async () => {
      const raw = await readJson(c);
      if (!raw.ok) return raw.res;
      const body = R['POST /apps/install'].body.safeParse(raw.value);
      if (!body.success) return fail(400, 'validation_error', 'invalid install request', body.error.issues);
      return c.json(await briefly(await d.install(body.data)), 201);
    }),
  );

  app.get(R['GET /apps/install/:session'].path, (c) => {
    const s = d.session(c.req.param('session'));
    return s ? c.json(s, 200) : fail(404, 'not_found', 'unknown install session');
  });

  app.delete(R['DELETE /apps/install/:session'].path, async (c) => {
    const s = await d.cancel(c.req.param('session'));
    return s ? c.json({ ok: true as const }, 200) : fail(404, 'not_found', 'unknown install session');
  });

  app.post(R['POST /apps/install/:session/step'].path, (c) =>
    guard(async () => {
      const raw = await readJson(c);
      if (!raw.ok) return raw.res;
      const body = R['POST /apps/install/:session/step'].body.safeParse(raw.value);
      if (!body.success) return fail(400, 'validation_error', 'invalid answers', body.error.issues);
      const s = await d.answer(c.req.param('session'), body.data.answers);
      // The answer is processed asynchronously: wait for it like any running step.
      return c.json(await briefly({ ...s, status: 'running' }), 200);
    }),
  );

  app.delete(R['DELETE /apps/:id'].path, async (c) => {
    const q = R['DELETE /apps/:id'].query.safeParse(c.req.query());
    if (!q.success) return fail(400, 'validation_error', 'invalid query', q.error.issues);
    const ok = await d.uninstall(c.req.param('id'), { purgeData: q.data.purge_data ?? false });
    return ok ? c.json({ ok: true as const }, 200) : fail(404, 'not_found', 'app not installed');
  });

  app.get(R['GET /apps/:id/connections'].path, (c) => {
    const conns = d.connections(c.req.param('id'));
    return conns ? c.json({ connections: conns }, 200) : fail(404, 'not_found', 'app not installed');
  });

  app.post(R['POST /apps/:id/connections'].path, (c) =>
    guard(async () => {
      const raw = await readJson(c);
      if (!raw.ok) return raw.res;
      const body = R['POST /apps/:id/connections'].body.safeParse(raw.value);
      if (!body.success) return fail(400, 'validation_error', 'invalid connection', body.error.issues);
      return c.json(await briefly(await d.addConnection(c.req.param('id'), body.data.label)), 201);
    }),
  );

  app.patch(R['PATCH /connections/:id'].path, (c) =>
    guard(async () => {
      const raw = await readJson(c);
      if (!raw.ok) return raw.res;
      const body = R['PATCH /connections/:id'].body.safeParse(raw.value);
      if (!body.success) return fail(400, 'validation_error', 'invalid connection update', body.error.issues);
      const conn = await d.updateConnection(c.req.param('id'), body.data);
      return conn ? c.json(conn, 200) : fail(404, 'not_found', 'unknown connection');
    }),
  );

  app.post(R['POST /connections/:id/reconnect'].path, (c) =>
    guard(async () => c.json(await briefly(await d.reconnect(c.req.param('id'))), 200)),
  );

  app.delete(R['DELETE /connections/:id'].path, async (c) => {
    const q = R['DELETE /connections/:id'].query.safeParse(c.req.query());
    if (!q.success) return fail(400, 'validation_error', 'invalid query', q.error.issues);
    const ok = await d.removeConnection(c.req.param('id'), { purgeData: q.data.purge_data ?? false });
    return ok ? c.json({ ok: true as const }, 200) : fail(404, 'not_found', 'unknown connection');
  });

  app.get(R['GET /oauth/callback'].path, async (c) => {
    const q = R['GET /oauth/callback'].query.safeParse(c.req.query());
    if (!q.success) return c.html(oauthResultPage(false, 'The sign-in response was malformed.'), 400);
    const r = await d.oauthCallback(q.data);
    return c.html(oauthResultPage(r.ok, r.message, r.session?.app_id || undefined), r.session ? 200 : 400);
  });

  app.get('/oauth/client-metadata.json', (c) => {
    const doc = d.clientMetadata();
    return doc ? c.json(doc, 200) : fail(404, 'not_found', 'client metadata is not published on this box');
  });

  app.post(R['POST /apps/context'].path, async (c) => {
    const auth = c.req.header('authorization') ?? '';
    const m = /^Bearer\s+(\S+)$/i.exec(auth);
    if (!m) return fail(401, 'unauthorized', 'app token required');
    const raw = await readJson(c);
    if (!raw.ok) return raw.res;
    const body = R['POST /apps/context'].body.safeParse(raw.value);
    if (!body.success) return fail(400, 'validation_error', 'invalid context item', body.error.issues);
    const r = await d.submitContext(m[1]!, body.data);
    if (r === 'unauthorized') return fail(401, 'unauthorized', 'unknown app token');
    if (r === 'forbidden') return fail(403, 'forbidden', 'this connection is disabled or needs sign-in');
    return c.json(r, 202);
  });

  app.get(R['GET /permissions/global'].path, (c) => c.json(d.getGlobalPermission(), 200));

  app.put(R['PUT /permissions/global'].path, async (c) => {
    const raw = await readJson(c);
    if (!raw.ok) return raw.res;
    const body = R['PUT /permissions/global'].body.safeParse(raw.value);
    if (!body.success) return fail(400, 'validation_error', 'invalid permission setting', body.error.issues);
    return c.json(d.setGlobalPermission(body.data), 200);
  });

  return app;
}
