import * as agentPkg from '@opentruffle/agent';
import * as ambientPkg from '@opentruffle/ambient';
import * as appsPkg from '@opentruffle/apps';
import * as browserPkg from '@opentruffle/browser';
import * as notifyPkg from '@opentruffle/notify';
import * as sandboxPkg from '@opentruffle/sandbox';
import { API_PREFIX, APP_BUNDLE_UPLOAD_LIMIT, isOwnerOrigin, type SenderOrigin } from '@opentruffle/shared';
import * as speechPkg from '@opentruffle/speech';
import { Hono, type MiddlewareHandler } from 'hono';
import { type AuthEnv, authMiddleware, type Principal } from './auth/index.js';
import type { Core } from './core.js';
import {
  apiError,
  DEFAULT_JSON_MAX_BYTES,
  errorResponse,
  HttpError,
  hstsHeader,
  OPENAI_CHAT_MAX_BYTES,
  readBodyBytes,
} from './http-util.js';
import { mcpRoutes } from './mcp.js';
import { openaiRoutesApp } from './openai.js';
import { clientAddress, DEFAULT_RATE_RULES, RateLimiter, type RateRule } from './ratelimit.js';
import { authRoutes } from './routes/auth.js';
import { deviceRoutes } from './routes/devices.js';
import { settingsRoutes } from './routes/settings.js';
import { systemRoutes } from './routes/system.js';
import { shortcutsRoutes } from './shortcuts.js';
import { sseRoutes } from './sse.js';
import { serveStatic } from './static.js';

export interface AppOptions {
  /** The PWA build to serve (null: API only). */
  webDir?: string | null;
  rateRules?: RateRule[];
  sseHeartbeatMs?: number;
  /** Origins trusted for cookie-authenticated writes besides the request's own (e.g. the Vite dev server). */
  trustedOrigins?: string[];
}

export interface ServerApp {
  app: Hono<AuthEnv>;
  close(): Promise<void>;
}

/** Route-aware maximum request body size in bytes. */
function maxBodyBytesFor(method: string, path: string): number {
  if (method === 'POST' && path === `${API_PREFIX}/attachments`) return 260 * 1024 * 1024;
  if (method === 'POST' && path === `${API_PREFIX}/speech/transcribe`) return 100 * 1024 * 1024;
  if (method === 'POST' && /^\/api\/apps\/install\/[^/]+\/step\/?$/.test(path)) return 72 * 1024 * 1024;
  if (method === 'POST' && path === `${API_PREFIX}/apps/bundles`) return APP_BUNDLE_UPLOAD_LIMIT;
  if (method === 'POST' && (path === '/v1/chat/completions' || path === '/if2/v1/chat/completions')) {
    return OPENAI_CHAT_MAX_BYTES;
  }
  if (method === 'POST' && /^\/api\/meetings\/[^/]+\/audio\/?$/.test(path)) return 16 * 1024 * 1024;
  if (method === 'POST' && /^\/api\/threads\/[^/]+\/messages\/?$/.test(path)) return 4 * 1024 * 1024;
  if (method === 'POST' && path === `${API_PREFIX}/apps/context`) return 2 * 1024 * 1024;
  return DEFAULT_JSON_MAX_BYTES;
}

/** Reject oversized request bodies across every API/v1/MCP route before handlers buffer them. */
function bodyLimitMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    const m = c.req.method;
    if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return next();
    const limit = maxBodyBytesFor(m, c.req.path);
    const clHeader = c.req.header('content-length');
    const hasTe = c.req.header('transfer-encoding') !== undefined;
    if (clHeader !== undefined && !hasTe) {
      const cl = Number(clHeader);
      if (!Number.isFinite(cl) || cl < 0) {
        return errorResponse(400, 'invalid_content_length', 'invalid Content-Length');
      }
      if (cl > limit) {
        return errorResponse(413, 'payload_too_large', `request body exceeds ${limit} bytes`);
      }
    }
    // For chunked/unknown-length requests (or small JSON routes up to 4 MiB), stream-bound the body
    // upfront so downstream package handlers using `c.req.json()` cannot be OOM'd.
    if (c.req.raw.body && (hasTe || clHeader === undefined || limit <= 4 * 1024 * 1024)) {
      const bytes = await readBodyBytes(c.req.raw, limit);
      const headers = new Headers(c.req.raw.headers);
      headers.delete('transfer-encoding');
      headers.set('content-length', String(bytes.byteLength));
      c.req.raw = new Request(c.req.raw.url, {
        method: m,
        headers,
        body: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
        signal: c.req.raw.signal,
      });
    }
    return next();
  };
}

/** Security headers on API / v1 / MCP responses (preserving explicit cache-control like immutable blobs). */
function apiSecurityHeaders(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    const p = c.req.path;
    const isApi = p.startsWith(`${API_PREFIX}/`) || p.startsWith('/v1/') || p.startsWith('/if2/') || p === '/mcp';
    if (!isApi) return;
    if (!c.res.headers.has('x-content-type-options')) c.res.headers.set('x-content-type-options', 'nosniff');
    if (!c.res.headers.has('cache-control')) c.res.headers.set('cache-control', 'no-store');
    const hsts = hstsHeader(c);
    if (hsts && !c.res.headers.has('strict-transport-security')) c.res.headers.set('strict-transport-security', hsts);
  };
}

function principalToSenderOrigin(p: Principal): SenderOrigin {
  if (p.kind === 'session') return { kind: 'owner_session', actor_id: `device:${p.deviceId}` };
  if (p.kind === 'api_key') {
    return p.scopes.includes('admin')
      ? { kind: 'owner_admin_key', actor_id: `key:${p.keyId}` }
      : { kind: 'api_key', actor_id: `key:${p.keyId}` };
  }
  return { kind: 'internal', actor_id: 'anonymous' };
}

/**
 * The HTTP surface (§3.4): auth and rate limiting in front, then every package's routes under
 * `/api`, SSE, `/v1` (+ `/if2/v1`), `/mcp`, and the PWA.
 */
export function createApp(core: Core, o: AppOptions = {}): ServerApp {
  const app = new Hono<AuthEnv>();
  const now = () => core.clock.now();
  const limiter = new RateLimiter(o.rateRules ?? DEFAULT_RATE_RULES, now);
  const log = core.log.child({ mod: 'http' });
  const trusted = () => [
    ...(o.trustedOrigins ?? []),
    ...(core.config.server.public_url ? [core.config.server.public_url] : []),
    ...(core.config.lan.enabled ? [`https://${core.config.lan.hostname}:${core.config.lan.port}`] : []),
  ];

  app.onError((err, c) => {
    if (err instanceof HttpError) return err.toResponse();
    log.error('request failed', { method: c.req.method, path: c.req.path, err });
    return c.json(apiError('internal', 'internal server error'), 500);
  });
  app.notFound((c) => c.json(apiError('not_found', `no route for ${c.req.method} ${c.req.path}`), 404));

  app.use('*', apiSecurityHeaders());
  app.use('*', limiter.middleware(clientAddress));
  app.use('*', bodyLimitMiddleware());
  app.use(
    '*',
    authMiddleware({
      sessions: core.auth.sessions,
      apiKeys: core.auth.apiKeys,
      trustedOrigins: trusted,
      now,
      onApiKey: (path) => {
        if (!path.startsWith('/v1/') && !path.startsWith('/if2/')) core.dream.noteActivity('api', now());
      },
    }),
  );

  // ---- /api: server-owned routes ----------------------------------------------------------------
  const api = new Hono<AuthEnv>();
  api.route('/', authRoutes({ db: core.db, auth: core.auth, settings: core.settings, now }));
  api.route('/', deviceRoutes({ db: core.db, auth: core.auth, agent: core.agent, dream: () => core.dream, now }));
  api.route(
    '/',
    systemRoutes({
      db: core.db,
      settings: core.settings,
      system: core.system,
      updates: core.updates,
      backup: () => core.backup(),
      exportData: () => core.exportData(),
      downloads: core.downloads,
      listBackups: () => core.listBackups(),
      lastRestore: () => core.lastRestore(),
      restore: (req) => core.restore(req),
      now,
    }),
  );
  api.route(
    '/',
    settingsRoutes({ db: core.db, settings: core.settings, system: core.system, secrets: core.secrets, now }),
  );
  api.route(
    '/',
    sseRoutes({
      bus: core.bus,
      ...(o.sseHeartbeatMs !== undefined ? { heartbeatMs: o.sseHeartbeatMs } : {}),
      // Signing out, removing a device, changing the passphrase or revoking a key ends its streams.
      stillValid: (p) =>
        p.kind === 'session'
          ? core.auth.sessions.isLive(p.sessionId)
          : p.kind === 'api_key' && core.auth.apiKeys.isActive(p.keyId),
      // Keep owner-only server task updates out of plain API key streams.
      allowEvent: (p, e) => e.type !== 'server_task.updated' || isOwnerOrigin(principalToSenderOrigin(p)),
    }),
  );
  api.route('/', shortcutsRoutes({ agent: core.agent, cards: () => core.proactive.cards }));

  // ---- /api: package routes (each package's http(deps)) -------------------------------------------
  const packages: [string, () => Hono][] = [
    [
      'agent',
      () =>
        agentPkg.http(core.agentDeps, {
          senderOrigin: (c) =>
            principalToSenderOrigin((c as unknown as { get(k: 'principal'): Principal }).get('principal')),
        }),
    ],
    ['memory', () => core.memory.routes()],
    ['proactive', () => core.proactive.routes()],
    ['apps', () => appsPkg.http({ ...core.appsDeps, apps: core.apps })],
    ['map', () => core.map.routes()],
    ['dream', () => core.dream.routes()],
    ['speech', () => speechPkg.http({ ...core.speechDeps, speech: core.speech })],
    ['notify', () => notifyPkg.http(core.notifyDeps)],
    ['ambient', () => ambientPkg.http({ ...core.ambientDeps, ambient: core.ambient })],
    ['browser', () => browserPkg.http(core.browserDeps)],
    ['sandbox', () => sandboxPkg.http(core.sandboxDeps)],
  ];
  for (const [name, build] of packages) {
    try {
      api.route('/', build() as unknown as Hono<AuthEnv>);
    } catch (err) {
      throw new Error(`mounting the ${name} routes failed: ${(err as Error).message}`);
    }
  }
  // Unknown /api paths answer JSON, never the PWA shell.
  api.all('*', (c) => c.json(apiError('not_found', `no route for ${c.req.method} ${c.req.path}`), 404));
  app.route(API_PREFIX, api);

  // ---- OpenAI-compatible, MCP ----------------------------------------------------------------------
  app.route(
    '/',
    openaiRoutesApp({
      config: core.config,
      profile: () => core.supervisor.profile(),
      dream: () => core.dream,
      log,
      now,
    }),
  );
  const mcp = mcpRoutes({
    agent: core.agent,
    history: (threadId, q) => core.agent.nodes.page(threadId, q),
    cards: () => core.proactive.cards,
    version: core.version,
    log,
    trustedOrigins: trusted,
    allowedHosts: () => [core.config.server.host, ...(core.config.lan.enabled ? [core.config.lan.hostname] : [])],
  });
  app.route('/', mcp.app);

  // ---- PWA --------------------------------------------------------------------------------------
  if (o.webDir) app.use('*', serveStatic(o.webDir));

  return { app, close: () => mcp.close() };
}
