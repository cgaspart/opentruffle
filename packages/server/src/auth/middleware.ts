import {
  API_PREFIX,
  type ApiKeyScope,
  CREDENTIAL_ROUTE_KEYS,
  OPENAI_ALIAS_PREFIX,
  openaiRoutes,
  type RouteDef,
  routes,
} from '@opentruffle/shared';
import type { Context, MiddlewareHandler } from 'hono';
import { errorResponse, HttpError, isSecureRequest, parseRequestOrigin } from '../http-util.js';
import type { ApiKeyStore } from './apikeys.js';
import { RECENT_SIGN_IN_MS, readSessionCookie, SESSION_COOKIE, type SessionStore, sessionCookie } from './sessions.js';

/** Who is calling. Set on every request as the `principal` context variable. */
export type Principal =
  | { kind: 'anonymous' }
  | {
      kind: 'session';
      sessionId: string;
      deviceId: string;
      token: string;
      expiresAt: number;
      /** When this session signed in (for actions that need a recent sign-in). */
      createdAt: number;
      /** The session slid forward on this request: the cookie is re-issued. */
      refreshed: boolean;
    }
  | { kind: 'api_key'; keyId: string; scopes: ApiKeyScope[] };

export type AuthEnv = { Variables: { principal: Principal } };

/** The auth requirement of a request: the contract's `auth` field (or a default for extra routes). */
export type AuthRequirement = RouteDef['auth'];

interface CompiledRoute {
  method: string;
  re: RegExp;
  auth: AuthRequirement;
  /** Static segments: more specific routes win over `:param` siblings. */
  score: number;
}

const compile = (method: string, path: string, auth: AuthRequirement): CompiledRoute => {
  const parts = path.split('/').filter(Boolean);
  const re = new RegExp(
    `^/${parts.map((p) => (p.startsWith(':') ? '[^/]+' : p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('/')}/?$`,
  );
  return { method, re, auth, score: parts.filter((p) => !p.startsWith(':')).length };
};

const TABLE: CompiledRoute[] = [
  ...Object.values(routes).map((r) => compile(r.method, `${API_PREFIX}${r.path}`, r.auth)),
  ...Object.values(openaiRoutes).flatMap((r) => [
    compile(r.method, r.path, r.auth),
    compile(r.method, `${OPENAI_ALIAS_PREFIX}${r.path}`, r.auth),
  ]),
].sort((a, b) => b.score - a.score);

/**
 * Routes that manage credentials, security posture, apps, engines, or box data: a browser session
 * or an `admin` API key only, never a plain `api` key. Matched by exact `(method, path)` pairs
 * derived from the contract's `CREDENTIAL_ROUTE_KEYS` (`HEAD` is treated as `GET`).
 */
const CREDENTIAL_ROUTES = CREDENTIAL_ROUTE_KEYS.map((k) => {
  const r = routes[k];
  return compile(r.method, `${API_PREFIX}${r.path}`, 'session');
});

/**
 * The requirement for a method and path. Contract routes use their `auth` (the OAuth client
 * metadata document and the other public routes say `none` there); any other `/api` route needs a
 * session; `/v1` and `/if2/v1` need `infer`; `/mcp` needs `mcp`; everything else (the PWA's static
 * files) is public.
 */
export function authRequirement(method: string, path: string): AuthRequirement {
  const m = method === 'HEAD' ? 'GET' : method;
  for (const r of TABLE) if (r.method === m && r.re.test(path)) return r.auth;
  if (path === '/mcp' || path.startsWith('/mcp/')) return 'scope:mcp';
  if (path.startsWith('/v1/') || path.startsWith(`${OPENAI_ALIAS_PREFIX}/v1/`)) return 'scope:infer';
  if (path === API_PREFIX || path.startsWith(`${API_PREFIX}/`)) return 'session';
  return 'none';
}

/**
 * Whether a route requires a browser session or `admin` API key. When `method` is provided,
 * matches the exact `(method, path)` pair (`HEAD` treated as `GET`); when omitted, matches any
 * method on that path for backwards compatibility.
 */
export function isCredentialRoute(path: string, method?: string): boolean {
  if (!method) return CREDENTIAL_ROUTES.some((r) => r.re.test(path));
  const m = method.toUpperCase() === 'HEAD' ? 'GET' : method.toUpperCase();
  return CREDENTIAL_ROUTES.some((r) => r.method === m && r.re.test(path));
}

/** Whether a principal satisfies a requirement. */
export function authorize(p: Principal, req: AuthRequirement, path: string, method?: string): boolean {
  if (req === 'none' || req === 'app_token') return true;
  if (p.kind === 'anonymous') return false;
  if (p.kind === 'session') return true;
  const has = (s: ApiKeyScope) => p.scopes.includes(s) || p.scopes.includes('admin');
  if (req === 'session') return isCredentialRoute(path, method) ? p.scopes.includes('admin') : has('api');
  return has(req.slice('scope:'.length) as ApiKeyScope);
}

/** Enforce a recent sign-in when the caller is using a cookie session (admin API keys pass). */
export function requireRecentIfSession(p: Principal, now: number): void {
  if (p.kind === 'session' && now - p.createdAt > RECENT_SIGN_IN_MS) {
    throw new HttpError(403, 'reauth_required', 'sign in again (passphrase or passkey) to do this');
  }
}

const BEARER = /^Bearer\s+(\S+)$/i;
const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export interface AuthMiddlewareOptions {
  sessions: SessionStore;
  apiKeys: ApiKeyStore;
  /** Origins allowed to make cookie-authenticated writes besides the request's own. */
  trustedOrigins?: () => string[];
  /** Called once per request authenticated with an API key (Dream idle tracking). */
  onApiKey?: (path: string, keyId: string) => void;
  now: () => number;
}

/** The credential presented by a request, without enforcing any requirement. */
export function identify(
  o: Pick<AuthMiddlewareOptions, 'sessions' | 'apiKeys'>,
  headers: { authorization?: string | undefined; cookie?: string | undefined },
): Principal | 'invalid_key' {
  const auth = headers.authorization;
  if (auth) {
    const m = BEARER.exec(auth.trim());
    const key = m?.[1] ? o.apiKeys.verify(m[1]) : null;
    if (!key) return 'invalid_key';
    return { kind: 'api_key', keyId: key.id, scopes: key.scopes };
  }
  const token = readSessionCookie(headers.cookie);
  if (token) {
    const s = o.sessions.resolve(token);
    if (s) {
      return {
        kind: 'session',
        sessionId: s.id,
        deviceId: s.deviceId,
        token,
        expiresAt: s.expiresAt,
        createdAt: s.createdAt,
        refreshed: s.refreshed,
      };
    }
  }
  return { kind: 'anonymous' };
}

/**
 * Cookie session or `Authorization: Bearer <api key>` (§3.4). Enforces each route's `auth`,
 * re-issues the cookie when the session slid forward, and rejects cross-origin cookie writes.
 */
export function authMiddleware(o: AuthMiddlewareOptions): MiddlewareHandler<AuthEnv> {
  return async (c, next) => {
    const path = c.req.path;
    const req = authRequirement(c.req.method, path);
    if (req === 'app_token') {
      // `POST /apps/context`: apps present their own `ot_app_…` connection token, which the apps
      // router verifies itself. It is not an API key, so it must not be checked as one here.
      c.set('principal', { kind: 'anonymous' });
      await next();
      return;
    }
    const identified = identify(o, { authorization: c.req.header('authorization'), cookie: c.req.header('cookie') });
    if (identified === 'invalid_key' && req !== 'none') {
      return errorResponse(401, 'unauthorized', 'invalid or revoked API key', undefined, {
        'www-authenticate': 'Bearer',
      });
    }
    const who: Principal = identified === 'invalid_key' ? { kind: 'anonymous' } : identified;
    c.set('principal', who);
    if (!authorize(who, req, path, c.req.method)) {
      if (who.kind === 'anonymous') {
        const headers: Record<string, string> = req.startsWith('scope:') ? { 'www-authenticate': 'Bearer' } : {};
        return errorResponse(401, 'unauthorized', 'sign in required', undefined, headers);
      }
      return errorResponse(403, 'forbidden', `this credential cannot use ${path}`);
    }
    const isAuthWrite =
      UNSAFE.has(c.req.method) && (path === `${API_PREFIX}/auth` || path.startsWith(`${API_PREFIX}/auth/`));
    if (
      (who.kind === 'session' || isAuthWrite) &&
      UNSAFE.has(c.req.method) &&
      !sameOrigin(c, o.trustedOrigins?.() ?? [])
    ) {
      return errorResponse(403, 'bad_origin', 'cross-origin request refused');
    }
    if (who.kind === 'api_key') o.onApiKey?.(path, who.keyId);
    await next();
    // Re-issue a slid cookie unless the route itself set one (login, logout).
    if (who.kind === 'session' && who.refreshed && !c.res.headers.get('set-cookie')?.includes(`${SESSION_COOKIE}=`)) {
      c.header(
        'set-cookie',
        sessionCookie(who.token, { expiresAt: who.expiresAt, now: o.now(), secure: isSecureRequest(c) }),
        { append: true },
      );
    }
  };
}

/** A cookie-authenticated or `/api/auth/*` write must come from the PWA's own origin (or a trusted one). */
function sameOrigin(c: Context, trusted: string[]): boolean {
  const origin = c.req.header('origin');
  if (!origin) {
    // Browsers send Origin on every cross-site POST; a missing one is a same-origin or non-browser client.
    const site = c.req.header('sec-fetch-site');
    return !site || site === 'same-origin' || site === 'none';
  }
  const reqOrigin = parseRequestOrigin(c)?.origin;
  if (reqOrigin && origin === reqOrigin) return true;
  return trusted.some((t) => t.replace(/\/+$/, '') === origin);
}
