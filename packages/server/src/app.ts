import * as agentPkg from '@opentruffle/agent';
import * as ambientPkg from '@opentruffle/ambient';
import * as appsPkg from '@opentruffle/apps';
import * as browserPkg from '@opentruffle/browser';
import * as notifyPkg from '@opentruffle/notify';
import * as sandboxPkg from '@opentruffle/sandbox';
import { API_PREFIX } from '@opentruffle/shared';
import * as speechPkg from '@opentruffle/speech';
import { Hono } from 'hono';
import { type AuthEnv, authMiddleware } from './auth/index.js';
import type { Core } from './core.js';
import { apiError, HttpError } from './http-util.js';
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

  app.use('*', limiter.middleware(clientAddress));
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
    sseRoutes({ bus: core.bus, ...(o.sseHeartbeatMs !== undefined ? { heartbeatMs: o.sseHeartbeatMs } : {}) }),
  );
  api.route('/', shortcutsRoutes({ agent: core.agent, cards: () => core.proactive.cards }));

  // ---- /api: package routes (each package's http(deps)) -------------------------------------------
  const packages: [string, () => Hono][] = [
    ['agent', () => agentPkg.http(core.agentDeps)],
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
  });
  app.route('/', mcp.app);

  // ---- PWA --------------------------------------------------------------------------------------
  if (o.webDir) app.use('*', serveStatic(o.webDir));

  return { app, close: () => mcp.close() };
}
