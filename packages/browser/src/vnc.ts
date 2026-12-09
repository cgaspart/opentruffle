import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { connect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { type ApiError, type Logger, routes } from '@opentruffle/shared';
import { type Context, Hono } from 'hono';
import { type BrowserDriver, BrowserError, PROFILE_RE } from './driver.js';
import { normaliseSite } from './site-grants.js';
import { checkUrlResolved, type HostLookup } from './urls.js';

// ---------------------------------------------------------------------------
// Sign-in handoff through noVNC (§4.10, A7 `browser_login`, A16):
//
//   GET  /browser/vnc?profile=&url=       READ-ONLY confirmation page (HTML). Never launches
//                                         Chromium or mutates profile grants on GET (HI-11).
//   POST /browser/vnc/start {profile, url?}
//                                         CSRF-protected JSON POST: serialises headed sessions,
//                                         calls driver.login + onSignIn, and mints a short-lived
//                                         (15 min), single-use, profile-bound WebSocket token.
//   GET  /browser/vnc/novnc/*             noVNC's static client, proxied from websockify --web
//   GET  /browser/vnc/status?profile=     {profile, open, login, url?, title?}
//   POST /browser/vnc/done {profile, allow_site?}
//                                         end the sign-in session; allow_site grants the
//                                         assistant browsing that site (site-grants.ts)
//   WS   /browser/vnc/websockify?profile=&token=
//                                         the VNC stream (createVncUpgradeHandler, wired by the
//                                         server on its HTTP 'upgrade' event after auth)
// ---------------------------------------------------------------------------

export const VNC_SESSION_TTL_MS = 15 * 60_000;
const MAX_JSON_BODY_BYTES = 16 * 1024;
const MAX_NOVNC_ASSET_BYTES = 5 * 1024 * 1024;
const UPSTREAM_CONNECT_TIMEOUT_MS = 10_000;

export interface VncSessionLease {
  expiresAt: number;
  release(): void;
}

/**
 * Coordinates headed noVNC sign-in sessions across the HTTP routes and WebSocket upgrade proxy:
 *   - serialises headed Chromium starts on the single `:99` display,
 *   - issues short-lived, single-use, profile-bound WebSocket tokens,
 *   - automatically calls `driver.finishLogin(profile)` on WebSocket close or token expiry.
 */
export interface VncSessionManager {
  start(
    profile: string,
    url: string | undefined,
    onSignIn?: (profile: string) => void,
  ): Promise<{ token: string; expiresAt: number }>;
  consume(profile: string, token: string, socket: Duplex): VncSessionLease | null;
  finish(profile: string): Promise<void>;
}

export function createVncSessionManager(o: {
  driver: BrowserDriver;
  now?: () => number;
  ttlMs?: number;
  log?: Logger;
}): VncSessionManager {
  const now = o.now ?? Date.now;
  const ttlMs = o.ttlMs ?? VNC_SESSION_TTL_MS;
  const tokens = new Map<string, { profile: string; expiresAt: number }>();
  let activeProfile: string | null = null;
  let activeSocket: Duplex | null = null;
  let expiryTimer: ReturnType<typeof setTimeout> | null = null;
  let lock: Promise<unknown> = Promise.resolve();

  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = lock.then(fn, fn);
    lock = next.catch(() => {});
    return next;
  };

  const clearTimer = () => {
    if (expiryTimer) {
      clearTimeout(expiryTimer);
      expiryTimer = null;
    }
  };

  const revokeFor = (profile: string) => {
    for (const [k, v] of [...tokens.entries()]) {
      if (v.profile === profile || v.expiresAt <= now()) tokens.delete(k);
    }
  };

  const finishLocked = async (profile: string) => {
    revokeFor(profile);
    if (activeProfile === profile) {
      clearTimer();
      activeProfile = null;
      const sock = activeSocket;
      activeSocket = null;
      if (sock && !sock.destroyed) sock.destroy();
    }
    await o.driver.finishLogin(profile);
  };

  const armExpiry = (profile: string) => {
    clearTimer();
    expiryTimer = setTimeout(() => {
      expiryTimer = null;
      void serial(async () => {
        if (activeProfile !== profile) return;
        o.log?.info('noVNC sign-in session expired; closing headed browser', { profile });
        await finishLocked(profile).catch(() => {});
      });
    }, ttlMs);
    expiryTimer.unref();
  };

  return {
    start: (profile, url, onSignIn) =>
      serial(async () => {
        if (activeProfile && activeProfile !== profile) {
          await finishLocked(activeProfile).catch((err) =>
            o.log?.warn('could not close previous headed login session', { profile: activeProfile, err }),
          );
        } else if (activeProfile === profile) {
          revokeFor(profile);
          clearTimer();
          if (activeSocket && !activeSocket.destroyed) activeSocket.destroy();
          activeSocket = null;
        }
        onSignIn?.(profile);
        await o.driver.login(profile, url);
        const token = randomBytes(32).toString('hex');
        const expiresAt = now() + ttlMs;
        tokens.set(token, { profile, expiresAt });
        activeProfile = profile;
        armExpiry(profile);
        return { token, expiresAt };
      }),

    consume(profile, token, socket) {
      const entry = tokens.get(token);
      if (!entry) return null;
      if (entry.expiresAt <= now()) {
        tokens.delete(token);
        return null;
      }
      if (entry.profile !== profile) return null;
      // Single-use: consume atomically.
      tokens.delete(token);
      if (activeSocket && activeSocket !== socket && !activeSocket.destroyed) {
        activeSocket.destroy();
      }
      activeSocket = socket;
      let released = false;
      return {
        expiresAt: entry.expiresAt,
        release: () => {
          if (released) return;
          released = true;
          if (activeSocket === socket) activeSocket = null;
          void serial(async () => {
            if (activeProfile !== profile) return;
            // Only finish if no newer session token was minted for this profile in the meantime.
            for (const v of tokens.values()) {
              if (v.profile === profile && v.expiresAt > now()) return;
            }
            await finishLocked(profile).catch(() => {});
          });
        },
      };
    },

    finish: (profile) => serial(() => finishLocked(profile)),
  };
}

export interface VncRoutesDeps {
  driver: BrowserDriver;
  /** websockify base (config.engines.novnc_url, default http://127.0.0.1:7306). */
  novncUrl: string;
  airgap(): boolean;
  log: Logger;
  fetch?: typeof fetch;
  lookup?: HostLookup;
  /** Shared headed-session & WS-token coordinator (wired by createBrowser). */
  sessions?: VncSessionManager;
  /** The user started a sign-in for the profile (its cookies may now be signed in). */
  onSignIn?(profile: string): void;
  /** The user pressed Done; `allowSite` when they also let the assistant browse that site. */
  onDone?(profile: string, allowSite?: string): void;
}

const apiError = (code: string, message: string): ApiError => ({ error: { code, message } });

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const safeJsonScript = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c');

/**
 * Read-only sign-in confirmation page. `base` is the mount path of these routes, e.g. `/api/browser/vnc`.
 * Clicking "Start sign-in" issues a CSRF-protected `POST <base>/start` to launch the headed browser
 * and mint a short-lived, single-use, profile-bound WebSocket token for noVNC.
 */
export function loginPage(o: { profile: string; base: string; site?: string; url?: string; error?: string }): string {
  const headline = o.site ? `Sign in to ${esc(o.site)}` : 'Sign in';
  const targetDetail = o.url ? `Target URL: <code>${esc(o.url)}</code>.` : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<title>${headline}</title>
<style>
  :root { color-scheme: light dark; --bg: #f6f5f2; --fg: #1d1c1a; --muted: #6b6862; --accent: #2d5bd7; --line: #dedbd4; }
  @media (prefers-color-scheme: dark) { :root { --bg: #161513; --fg: #ece9e3; --muted: #9c978f; --accent: #7d9cf5; --line: #2c2a27; } }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--fg); font: 15px/1.4 system-ui, sans-serif; }
  body { display: flex; flex-direction: column; }
  header { display: flex; gap: 12px; align-items: center; padding: 10px 16px; border-bottom: 1px solid var(--line); }
  header h1 { font-size: 16px; margin: 0; flex: 1; min-width: 0; }
  header p { margin: 2px 0 0; color: var(--muted); font-size: 13px; font-weight: 400; word-break: break-all; }
  button { font: inherit; padding: 8px 16px; border-radius: 8px; border: 0; background: var(--accent); color: #fff; cursor: pointer; }
  button[disabled] { opacity: .6; cursor: default; }
  main { flex: 1; display: flex; flex-direction: column; min-height: 0; }
  iframe { flex: 1; width: 100%; border: 0; background: #000; }
  .panel { padding: 24px 16px; max-width: 640px; }
  .panel p { color: var(--muted); margin: 0 0 16px; word-break: break-all; }
  .error { padding: 24px 16px; color: var(--fg); }
  .allow { display: flex; gap: 6px; align-items: center; font-size: 13px; color: var(--muted); }
  @media (max-width: 560px) { header { flex-wrap: wrap; } .allow { order: 3; width: 100%; } }
</style>
</head>
<body>
<header>
  <h1>${headline}<p>Profile “${esc(o.profile)}”. Your sign-in stays on this box; the assistant never sees your password.</p></h1>
  ${
    o.site
      ? `<label class="allow"><input id="allow" type="checkbox"> Let the assistant browse ${esc(o.site)} with this sign-in</label>`
      : ''
  }
  <button id="done" type="button" disabled>Done</button>
</header>
<main id="stage">
${
  o.error
    ? `<div class="error" role="alert">${esc(o.error)}</div>`
    : `<div class="panel" id="confirm">
  <p>Confirm starting a browser sign-in session for profile <strong>${esc(o.profile)}</strong>. ${targetDetail}</p>
  <button id="start" type="button">Start sign-in</button>
  <div class="error" id="start-error" role="alert" hidden></div>
</div>`
}
</main>
<script>
  const profile = ${safeJsonScript(o.profile)};
  const targetUrl = ${safeJsonScript(o.url ?? null)};
  const site = ${safeJsonScript(o.site ?? null)};
  const base = ${safeJsonScript(o.base)};
  const allow = document.getElementById('allow');
  const startBtn = document.getElementById('start');
  const startErr = document.getElementById('start-error');
  const stage = document.getElementById('stage');
  const doneBtn = document.getElementById('done');

  if (startBtn) {
    startBtn.addEventListener('click', async () => {
      startBtn.disabled = true;
      startBtn.textContent = 'Starting…';
      if (startErr) { startErr.hidden = true; startErr.textContent = ''; }
      try {
        const res = await fetch(base + '/start', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(targetUrl ? { profile, url: targetUrl } : { profile }),
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data || !data.ws_path) {
          throw new Error((data && data.error && data.error.message) || ('HTTP ' + res.status));
        }
        const params = new URLSearchParams({
          autoconnect: '1',
          reconnect: '0',
          resize: 'scale',
          show_dot: '1',
          path: String(data.ws_path).replace(/^\\/+/, ''),
        });
        const iframe = document.createElement('iframe');
        iframe.src = base + '/novnc/vnc.html?' + params.toString();
        iframe.title = 'Browser';
        iframe.setAttribute('allow', 'clipboard-read; clipboard-write');
        stage.innerHTML = '';
        stage.appendChild(iframe);
        doneBtn.disabled = false;
      } catch (e) {
        startBtn.disabled = false;
        startBtn.textContent = 'Start sign-in';
        if (startErr) {
          startErr.hidden = false;
          startErr.textContent = 'Could not start sign-in: ' + (e && e.message ? e.message : String(e));
        }
      }
    });
  }

  doneBtn.addEventListener('click', async () => {
    doneBtn.disabled = true;
    doneBtn.textContent = 'Saving…';
    try {
      const res = await fetch(base + '/done', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(allow && allow.checked && site ? { profile, allow_site: site } : { profile }),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const msg = { type: 'opentruffle.browser_login', profile, done: true };
      if (window.parent !== window) window.parent.postMessage(msg, location.origin);
      if (window.opener) window.opener.postMessage(msg, location.origin);
      doneBtn.textContent = 'Signed in';
      document.querySelector('iframe')?.remove();
    } catch (e) {
      doneBtn.disabled = false;
      doneBtn.textContent = 'Try again';
    }
  });
</script>
</body>
</html>`;
}

const ASSET_RE = /^[A-Za-z0-9._\-/]+$/;

/** Read a bounded JSON request body (returns error code + HTTP status on overflow/parse failure). */
export async function readBoundedJson(
  c: Context,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<{ ok: true; value: unknown } | { ok: false; status: 400 | 413 | 415; code: string; message: string }> {
  const ct = (c.req.header('content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (ct !== 'application/json') {
    return { ok: false, status: 415, code: 'unsupported_media_type', message: 'content-type must be application/json' };
  }
  const len = c.req.header('content-length');
  if (len && Number(len) > maxBytes) {
    return { ok: false, status: 413, code: 'payload_too_large', message: 'request body too large' };
  }
  const stream = c.req.raw.body;
  if (!stream) {
    return { ok: false, status: 400, code: 'invalid_json', message: 'request body must be JSON' };
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 413, code: 'payload_too_large', message: 'request body too large' };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks, total).toString('utf8')) };
  } catch {
    return { ok: false, status: 400, code: 'invalid_json', message: 'request body must be JSON' };
  }
}

async function readBoundedResponse(res: Response, maxBytes: number): Promise<Buffer | null> {
  const len = res.headers.get('content-length');
  if (len && Number(len) > maxBytes) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export function createVncRoutes(d: VncRoutesDeps): Hono {
  const app = new Hono();
  const doFetch = d.fetch ?? globalThis.fetch;
  const novnc = d.novncUrl.replace(/\/+$/, '');
  const sessions = d.sessions ?? createVncSessionManager({ driver: d.driver, log: d.log });

  // Read-only confirmation page: never calls driver.login() or onSignIn() on GET (HI-11).
  app.get('/browser/vnc', async (c) => {
    const profile = c.req.query('profile') ?? '';
    if (!PROFILE_RE.test(profile)) return c.json(apiError('invalid_profile', 'profile is missing or invalid'), 400);
    const raw = c.req.query('url');
    const base = c.req.path.replace(/\/+$/, '');
    let site: string | undefined;
    let urlHref: string | undefined;
    let error: string | undefined;
    if (raw) {
      try {
        const url = await checkUrlResolved(raw, { airgap: d.airgap(), ...(d.lookup ? { lookup: d.lookup } : {}) });
        urlHref = url.href;
        site = normaliseSite(url.href) ?? url.hostname;
      } catch (err) {
        error =
          err instanceof BrowserError
            ? `The browser could not open that URL: ${err.message}`
            : 'The browser could not open that URL.';
        d.log.warn('browser sign-in URL rejected on confirmation page', { profile, err });
      }
    }
    c.header('cache-control', 'no-store');
    c.header('x-frame-options', 'SAMEORIGIN');
    c.header('content-security-policy', "frame-ancestors 'self'");
    c.header('x-content-type-options', 'nosniff');
    return c.html(
      loginPage({
        profile,
        base,
        ...(site ? { site } : {}),
        ...(urlHref ? { url: urlHref } : {}),
        ...(error ? { error } : {}),
      }),
      error ? 400 : 200,
    );
  });

  // CSRF-protected POST that launches the headed login session and mints a short-lived WS token.
  app.post('/browser/vnc/start', async (c) => {
    const read = await readBoundedJson(c);
    if (!read.ok) return c.json(apiError(read.code, read.message), read.status);
    const parsed = routes['POST /browser/vnc/start'].body.safeParse(read.value);
    if (!parsed.success || !PROFILE_RE.test(parsed.data.profile)) {
      return c.json(apiError('invalid_profile', 'profile is missing or invalid'), 400);
    }
    const { profile, url: raw } = parsed.data;
    let urlHref: string | undefined;
    if (raw) {
      try {
        const url = await checkUrlResolved(raw, { airgap: d.airgap(), ...(d.lookup ? { lookup: d.lookup } : {}) });
        urlHref = url.href;
      } catch (err) {
        return c.json(apiError('invalid_url', err instanceof BrowserError ? err.message : 'invalid URL'), 400);
      }
    }
    try {
      const { token, expiresAt } = await sessions.start(profile, urlHref, d.onSignIn);
      const base = c.req.path.replace(/\/start\/?$/, '');
      const ws_path = `${base}/websockify?${new URLSearchParams({ profile, token }).toString()}`;
      c.header('cache-control', 'no-store');
      return c.json({ token, profile, ws_path, expires_at: expiresAt }, 200);
    } catch (err) {
      d.log.warn('browser sign-in could not start', { profile, err });
      return c.json(
        apiError('unavailable', err instanceof BrowserError ? err.message : 'The browser could not start the sign-in.'),
        502,
      );
    }
  });

  app.get('/browser/vnc/status', async (c) => {
    const profile = c.req.query('profile') ?? '';
    if (!PROFILE_RE.test(profile)) return c.json(apiError('invalid_profile', 'profile is missing or invalid'), 400);
    try {
      return c.json(await d.driver.status(profile));
    } catch (err) {
      return c.json(apiError('unavailable', (err as Error).message), 502);
    }
  });

  app.post('/browser/vnc/done', async (c) => {
    const read = await readBoundedJson(c);
    if (!read.ok) {
      // Preserve 400 for malformed JSON without content-type header when called by legacy tests
      const status = read.status === 415 ? 400 : read.status;
      return c.json(apiError(read.code, read.message), status);
    }
    const body = read.value;
    const profile = (body as { profile?: unknown } | null)?.profile;
    if (typeof profile !== 'string' || !PROFILE_RE.test(profile)) {
      return c.json(apiError('invalid_profile', 'profile is missing or invalid'), 400);
    }
    const allowSite = (body as { allow_site?: unknown }).allow_site;
    if (allowSite !== undefined && (typeof allowSite !== 'string' || !allowSite.trim() || allowSite.length > 512)) {
      return c.json(apiError('invalid_site', 'allow_site must be a host name or site origin'), 400);
    }
    try {
      await sessions.finish(profile);
    } catch (err) {
      return c.json(apiError('unavailable', (err as Error).message), 502);
    }
    try {
      d.onDone?.(profile, typeof allowSite === 'string' ? allowSite : undefined);
    } catch (err) {
      return c.json(apiError('invalid_site', (err as Error).message), 400);
    }
    return c.json({ ok: true as const });
  });

  app.get('/browser/vnc/novnc/*', async (c) => {
    const marker = '/browser/vnc/novnc/';
    const rest = c.req.path.slice(c.req.path.lastIndexOf(marker) + marker.length);
    if (!rest || !ASSET_RE.test(rest) || rest.split('/').includes('..')) {
      return c.json(apiError('not_found', 'no such file'), 404);
    }
    let res: Response;
    try {
      res = await doFetch(`${novnc}/${rest}`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      return c.json(apiError('unavailable', `noVNC is not reachable (${(err as Error).message})`), 502);
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      return c.json(apiError('unavailable', 'unexpected redirect from noVNC upstream'), 502);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return c.json(apiError('not_found', 'no such file'), res.status === 404 ? 404 : 502);
    }
    const body = await readBoundedResponse(res, MAX_NOVNC_ASSET_BYTES);
    if (!body) {
      return c.json(apiError('unavailable', 'noVNC asset exceeds size limit'), 502);
    }
    const headers = new Headers();
    for (const h of ['content-type', 'last-modified', 'etag']) {
      const v = res.headers.get(h);
      if (v) headers.set(h, v);
    }
    headers.set('content-length', String(body.length));
    headers.set('cache-control', 'private, max-age=3600');
    headers.set('x-frame-options', 'SAMEORIGIN');
    headers.set('content-security-policy', "frame-ancestors 'self'");
    headers.set('x-content-type-options', 'nosniff');
    return new Response(new Uint8Array(body), { status: 200, headers });
  });

  return app;
}

export interface VncUpgradeOptions {
  /** websockify base URL (config.engines.novnc_url). */
  novncUrl: string;
  /** Path the WebSocket arrives on (default `/api/browser/vnc/websockify`). */
  path?: string;
  /** Required session check; the server passes its cookie/API-key auth. Unauthorised requests get 401. */
  authorize: (req: IncomingMessage) => boolean | Promise<boolean>;
  /**
   * websockify's token for the stream (`vncToken(control token)`): the container's websockify only
   * connects requests that carry it, so pages inside the browser container cannot attach to the
   * display. It is added here, on the core side, and never reaches the user's browser.
   */
  token?: () => string;
  /**
   * Short-lived, single-use, profile-bound WS token store from `POST /browser/vnc/start`.
   * When present, every upgrade MUST carry matching `profile` and `token` query params.
   */
  sessions?: VncSessionManager;
  /** Upstream TCP connect timeout in ms (default 10 s). */
  connectTimeoutMs?: number;
  log?: Logger;
}

/**
 * Handler for the core HTTP server's `upgrade` event: proxies the noVNC WebSocket to websockify
 * (a raw TCP pipe after replaying the upgrade request). Returns false for other paths so the
 * server can try its other upgrade handlers.
 */
export function createVncUpgradeHandler(o: VncUpgradeOptions) {
  const path = o.path ?? '/api/browser/vnc/websockify';
  const target = new URL(o.novncUrl);
  const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
  const connectTimeoutMs = o.connectTimeoutMs ?? UPSTREAM_CONNECT_TIMEOUT_MS;
  return (req: IncomingMessage, socket: Duplex, head: Buffer): boolean => {
    const reject = (status: string) => {
      if (!socket.destroyed && socket.writable) {
        socket.end(`HTTP/1.1 ${status}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
      }
    };
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      reject('400 Bad Request');
      return true;
    }
    if (url.pathname !== path) return false;
    if ((req.headers.upgrade ?? '').toLowerCase() !== 'websocket') {
      reject('400 Bad Request');
      return true;
    }
    const profile = url.searchParams.get('profile');
    if (profile !== null && !PROFILE_RE.test(profile)) {
      reject('400 Bad Request');
      return true;
    }
    const wsToken = url.searchParams.get('token');
    if (o.sessions && (!profile || !wsToken)) {
      reject('401 Unauthorized');
      return true;
    }
    void (async () => {
      try {
        if (typeof o.authorize !== 'function' || !(await o.authorize(req))) {
          reject('401 Unauthorized');
          return;
        }
      } catch {
        reject('401 Unauthorized');
        return;
      }
      if (socket.destroyed) return;

      let lease: VncSessionLease | null = null;
      if (o.sessions) {
        lease = o.sessions.consume(profile!, wsToken!, socket);
        if (!lease) {
          reject('401 Unauthorized');
          return;
        }
      }

      let upstreamPath = '/websockify';
      try {
        if (o.token) upstreamPath += `?${new URLSearchParams({ token: o.token() })}`;
      } catch (err) {
        o.log?.warn('noVNC proxy: no stream token', { err });
        lease?.release();
        reject('502 Bad Gateway');
        return;
      }

      const upstream: Socket = connect(port, target.hostname);
      let connected = false;
      const lines = [`GET ${upstreamPath} HTTP/1.1`, `host: ${target.host}`];
      for (const [k, v] of Object.entries(req.headers)) {
        const key = k.toLowerCase();
        if (key === 'host' || key === 'cookie' || key === 'authorization' || v === undefined) continue;
        for (const one of Array.isArray(v) ? v : [v]) lines.push(`${k}: ${one}`);
      }

      upstream.setTimeout(connectTimeoutMs, () => {
        if (!connected) {
          upstream.destroy(new Error('upstream connect timed out'));
        }
      });

      upstream.once('connect', () => {
        connected = true;
        upstream.setTimeout(0);
        if (socket.destroyed) {
          upstream.destroy();
          lease?.release();
          return;
        }
        upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
        if (head.length) upstream.write(head);
        upstream.pipe(socket);
        socket.pipe(upstream);
      });

      let cleaned = false;
      const cleanup = (destroySocket: boolean) => {
        if (cleaned) return;
        cleaned = true;
        lease?.release();
        upstream.destroy();
        if (destroySocket) socket.destroy();
      };

      upstream.on('error', (err) => {
        o.log?.warn('noVNC proxy: websockify unreachable', { err });
        if (!upstream.readableEnded && upstream.bytesRead === 0) {
          // End client socket with 502 WITHOUT synchronously destroying it so the response flushes (MD-10).
          reject('502 Bad Gateway');
          cleanup(false);
          return;
        }
        cleanup(true);
      });
      socket.on('error', () => cleanup(true));
      upstream.on('close', () => {
        if (connected) cleanup(true);
        else cleanup(false);
      });
      socket.on('close', () => cleanup(true));
    })();
    return true;
  };
}
