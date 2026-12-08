import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname } from 'node:path';
import {
  APP_BUNDLE_UPLOAD_LIMIT,
  type ApiError,
  type App,
  type AppBundleUploaded,
  type CatalogEntry,
  type Connection,
  type ConnectionUpdate,
  type GlobalPermissionSetting,
  type InstallRequest,
  type InstallSession,
  type Logger,
  type OAuthCallbackQuery,
  routes,
} from '@opentruffle/shared';
import type { Context } from 'hono';
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { z } from 'zod';
import { appSettingsPath } from './background.js';
import { BundleError } from './bundle-upload.js';
import { InstallError } from './installer.js';
import { ManifestError } from './manifest.js';
import { type AppUpdateInfo, AppUpdateRequest, type AppUpdateResult } from './redeploy.js';

// ---------------------------------------------------------------------------
// Routes owned by apps (§3.4 Apps; schemas in shared/api.ts). Mounted by the server under
// `/api`; session auth is the server's job, except `POST /apps/context`, which this router
// authenticates itself with the connection's app token (Authorization: Bearer ot_app_…).
// ---------------------------------------------------------------------------

export interface AppsHttpDeps {
  catalog(q?: string): Promise<CatalogEntry[]>;
  apps(): App[];
  install(req: InstallRequest): Promise<InstallSession>;
  /** `POST /apps/bundles`: unpack an uploaded app directory (absent: 501). */
  uploadBundle?(archive: Buffer): Promise<AppBundleUploaded>;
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
  /** `GET /apps/data` (absent: 501). */
  dataSources?(): DataSource[];
  /** `DELETE /connections/:id/data`, `DELETE /apps/:id/data` (absent: 501). */
  purgeData?(target: { connectionId: string } | { appId: string }): { deleted: number; found: boolean };
  oauthCallback(q: OAuthCallbackQuery): Promise<{ ok: boolean; message: string; session: InstallSession | null }>;
  submitContext(
    token: string,
    body: z.infer<(typeof routes)['POST /apps/context']['body']>,
  ): Promise<{ id: string; deduped: boolean } | 'unauthorized' | 'forbidden'>;
  getGlobalPermission(): GlobalPermissionSetting;
  setGlobalPermission(p: z.infer<(typeof routes)['PUT /permissions/global']['body']>): GlobalPermissionSetting;
  /** OAuth client ID metadata document (served when the box is publicly reachable). */
  clientMetadata(): Record<string, unknown> | null;
  /** `POST /apps/update`: redeploy an installed app in place (absent: 501). */
  update?(req: AppUpdateRequest): Promise<AppUpdateResult>;
  /** `GET /apps/:id/update`: whether it can be redeployed, and from where by default. */
  updateInfo?(appId: string): AppUpdateInfo | undefined;
  /** How long install routes wait for quick steps before answering (default 1500 ms). */
  waitMs?: number;
}

/**
 * Package routes outside the shared route table (contract gap; see redeploy.ts). Paths are
 * relative to `/api`, like the table's.
 */
export const APP_UPDATE_ROUTES = {
  update: { method: 'POST', path: '/apps/update' },
  info: { method: 'GET', path: '/apps/:id/update' },
} as const;

/**
 * One source of context items (O10, "Delete data from this connection"): an app connection, or
 * an app's items without one, with what it contributed. `removed` sources are what is left of
 * an app or connection removed without deleting its data. Contract gap: no shared schema or
 * route covers this, so the routes are apps extras (session auth, like every `/api` extra).
 */
export interface DataSource {
  app_id: string;
  /** Null when the app is no longer installed. */
  app_name: string | null;
  connection_id: string | null;
  /** The connection's label; null when removed or for app-level items. */
  label: string | null;
  items: number;
  first_at: number | null;
  last_at: number | null;
  status: 'connected' | 'removed';
}

/** Apps extras beside the contract's routes (see DataSource). */
export const APPS_EXTRA_ROUTES = {
  dataSources: { method: 'GET', path: '/apps/data' },
  connectionData: { method: 'DELETE', path: '/connections/:id/data' },
  appData: { method: 'DELETE', path: '/apps/:id/data' },
} as const;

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
  const back = appId ? appSettingsPath(appId) : '/settings/apps';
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

export const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
/** Step answers may carry base64-encoded file uploads up to 50 MiB. */
export const MAX_STEP_BODY_BYTES = 72 * 1024 * 1024;

/** The raw request body, capped at `maxBytes` (413 past it, without reading the rest). */
async function readRaw(
  c: Context,
  maxBytes: number,
): Promise<{ ok: true; value: Buffer } | { ok: false; res: Response }> {
  const cl = c.req.header('content-length');
  if (cl !== undefined) {
    const n = Number(cl);
    if (Number.isFinite(n) && n > maxBytes) {
      return { ok: false, res: fail(413, 'payload_too_large', 'request body too large') };
    }
  }
  const body = c.req.raw.body;
  if (!body) return { ok: true, value: Buffer.alloc(0) };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, res: fail(413, 'payload_too_large', 'request body too large') };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return { ok: true, value: Buffer.concat(chunks, total) };
}

async function readJson(
  c: Context,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<{ ok: true; value: unknown } | { ok: false; res: Response }> {
  const cl = c.req.header('content-length');
  if (cl !== undefined) {
    const n = Number(cl);
    if (Number.isFinite(n) && n > maxBytes) {
      return { ok: false, res: fail(413, 'payload_too_large', 'request body too large') };
    }
  }
  let text: string;
  const body = c.req.raw.body;
  if (body) {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return { ok: false, res: fail(413, 'payload_too_large', 'request body too large') };
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    text = Buffer.concat(chunks, total).toString('utf8');
  } else {
    text = await c.req.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      return { ok: false, res: fail(413, 'payload_too_large', 'request body too large') };
    }
  }
  if (!text.trim()) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, res: fail(400, 'invalid_json', 'request body must be JSON') };
  }
}

export interface ContextSocketServer {
  readonly path: string;
  readonly ready: Promise<void>;
  close(): Promise<void>;
}

function sendNodeJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(data.length),
    ...headers,
  });
  res.end(data);
}

function readNodeBody(req: IncomingMessage, maxBytes: number): Promise<Buffer | 'too_large'> {
  return new Promise((resolve, reject) => {
    const cl = req.headers['content-length'];
    if (cl !== undefined) {
      const n = Number(cl);
      if (Number.isFinite(n) && n > maxBytes) {
        resolve('too_large');
        return;
      }
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    req.on('data', (chunk: Buffer) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        done = true;
        chunks.length = 0;
        resolve('too_large');
        req.pause();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks, total));
    });
    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

/**
 * Dedicated Unix domain socket HTTP listener for Podman containers, exposing ONLY
 * `POST /api/apps/context` with the same bearer-token authentication and body limit as `http.ts`.
 * Containers never need access to host loopback or `host.containers.internal`.
 */
export function createContextSocketServer(o: {
  path: string;
  submitContext: AppsHttpDeps['submitContext'];
  log?: Logger;
  maxBodyBytes?: number;
}): ContextSocketServer {
  const maxBytes = o.maxBodyBytes ?? MAX_JSON_BODY_BYTES;
  const schema = routes['POST /apps/context'].body;
  mkdirSync(dirname(o.path), { recursive: true, mode: 0o700 });
  rmSync(o.path, { force: true });

  const server = createServer((req, res) => {
    void (async () => {
      const pathname = (req.url ?? '').split('?')[0];
      if (pathname !== '/api/apps/context') {
        sendNodeJson(res, 404, apiError('not_found', 'not found'), { connection: 'close' });
        return;
      }
      if (req.method !== 'POST') {
        sendNodeJson(res, 405, apiError('method_not_allowed', 'method not allowed'), {
          allow: 'POST',
          connection: 'close',
        });
        return;
      }
      const auth = req.headers.authorization ?? '';
      const m = /^Bearer\s+(\S+)$/i.exec(auth);
      if (!m) {
        sendNodeJson(res, 401, apiError('unauthorized', 'app token required'), { connection: 'close' });
        return;
      }
      const rawBuf = await readNodeBody(req, maxBytes);
      if (rawBuf === 'too_large') {
        sendNodeJson(res, 413, apiError('payload_too_large', 'request body too large'), { connection: 'close' });
        req.destroy();
        return;
      }
      const text = rawBuf.toString('utf8');
      let parsed: unknown = {};
      if (text.trim()) {
        try {
          parsed = JSON.parse(text);
        } catch {
          sendNodeJson(res, 400, apiError('invalid_json', 'request body must be JSON'), { connection: 'close' });
          return;
        }
      }
      const body = schema.safeParse(parsed);
      if (!body.success) {
        sendNodeJson(res, 400, apiError('validation_error', 'invalid context item', body.error.issues), {
          connection: 'close',
        });
        return;
      }
      const r = await o.submitContext(m[1]!, body.data);
      if (r === 'unauthorized') {
        sendNodeJson(res, 401, apiError('unauthorized', 'unknown app token'), { connection: 'close' });
        return;
      }
      if (r === 'forbidden') {
        sendNodeJson(res, 403, apiError('forbidden', 'this connection is disabled or needs sign-in'), {
          connection: 'close',
        });
        return;
      }
      sendNodeJson(res, 202, r);
    })().catch((err: unknown) => {
      o.log?.warn('context socket request failed', { err: String(err) });
      if (!res.headersSent) {
        sendNodeJson(res, 500, apiError('internal_error', 'internal server error'), { connection: 'close' });
      }
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;

  let closed = false;
  const ready = new Promise<void>((resolve, reject) => {
    server.once('listening', () => {
      try {
        chmodSync(o.path, 0o600);
      } catch {
        // ignore chmod failures on unusual filesystems
      }
      resolve();
    });
    server.once('error', (err) => {
      o.log?.warn('context socket server error', { path: o.path, err: String(err) });
      reject(err);
    });
  });
  // Avoid unhandled rejections when callers do not explicitly await `ready`.
  ready.catch(() => undefined);
  server.listen(o.path);
  server.unref();

  return {
    path: o.path,
    ready,
    async close() {
      if (closed) return;
      closed = true;
      await ready.catch(() => undefined);
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      });
      rmSync(o.path, { force: true });
    },
  };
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
      if (err instanceof InstallError) return fail(installErrorStatus[err.code], err.code, err.message, err.details);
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

  app.post(R['POST /apps/bundles'].path, async (c) => {
    if (!d.uploadBundle) return fail(501, 'not_supported', 'bundle uploads are not available here');
    const type = (c.req.header('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    const accepts: readonly string[] = R['POST /apps/bundles'].accepts ?? [];
    if (!accepts.includes(type)) {
      return fail(415, 'unsupported_media_type', `send the bundle as ${accepts.join(' or ')}`);
    }
    const raw = await readRaw(c, APP_BUNDLE_UPLOAD_LIMIT);
    if (!raw.ok) return raw.res;
    if (!raw.value.length) return fail(400, 'validation_error', 'empty bundle');
    try {
      return c.json(await d.uploadBundle(raw.value), 201);
    } catch (err) {
      if (err instanceof BundleError)
        return fail(err.status, err.status === 413 ? 'payload_too_large' : 'invalid_bundle', err.message);
      throw err;
    }
  });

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
      const raw = await readJson(c, MAX_STEP_BODY_BYTES);
      if (!raw.ok) return raw.res;
      const body = R['POST /apps/install/:session/step'].body.safeParse(raw.value);
      if (!body.success) return fail(400, 'validation_error', 'invalid answers', body.error.issues);
      const s = await d.answer(c.req.param('session'), body.data.answers);
      // The answer is processed asynchronously: wait for it like any running step.
      return c.json(await briefly({ ...s, status: 'running' }), 200);
    }),
  );

  // Registered before `/apps/:id/…` patterns, like the table's literal paths.
  app.post(APP_UPDATE_ROUTES.update.path, (c) =>
    guard(async () => {
      if (!d.update) return fail(501, 'not_supported', 'redeploying apps is not available here');
      const raw = await readJson(c);
      if (!raw.ok) return raw.res;
      const body = AppUpdateRequest.safeParse(raw.value);
      if (!body.success) return fail(400, 'validation_error', 'invalid update request', body.error.issues);
      try {
        return c.json(await d.update(body.data), 200);
      } catch (err) {
        if (err instanceof ManifestError) return fail(400, 'invalid_manifest', err.message, err.issues);
        throw err;
      }
    }),
  );

  app.get(APP_UPDATE_ROUTES.info.path, (c) => {
    if (!d.updateInfo) return fail(501, 'not_supported', 'redeploying apps is not available here');
    const info = d.updateInfo(c.req.param('id'));
    return info ? c.json(info, 200) : fail(404, 'not_found', 'app not installed');
  });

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

  // ---- "Delete data from this connection" (O10): separate from removing it -------------------
  app.get(APPS_EXTRA_ROUTES.dataSources.path, (c) =>
    d.dataSources
      ? c.json({ sources: d.dataSources() }, 200)
      : fail(501, 'not_supported', 'data sources are not available here'),
  );

  const purge = (target: { connectionId: string } | { appId: string }, what: string) => {
    if (!d.purgeData) return fail(501, 'not_supported', 'deleting data is not available here');
    try {
      const r = d.purgeData(target);
      return r.found
        ? new Response(JSON.stringify({ ok: true, deleted: r.deleted }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        : fail(404, 'not_found', `no ${what} with data on this box`);
    } catch (err) {
      return fail(500, 'purge_failed', `could not delete the data: ${(err as Error).message}`);
    }
  };
  app.delete(APPS_EXTRA_ROUTES.connectionData.path, (c) => purge({ connectionId: c.req.param('id') }, 'connection'));
  app.delete(APPS_EXTRA_ROUTES.appData.path, (c) => purge({ appId: c.req.param('id') }, 'app'));

  const oauthHeaders = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
  app.get(R['GET /oauth/callback'].path, async (c) => {
    const q = R['GET /oauth/callback'].query.safeParse(c.req.query());
    if (!q.success) return c.html(oauthResultPage(false, 'The sign-in response was malformed.'), 400, oauthHeaders);
    const r = await d.oauthCallback(q.data);
    return c.html(
      oauthResultPage(r.ok, r.message, r.session?.app_id || undefined),
      r.session ? 200 : 400,
      oauthHeaders,
    );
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
