import type { IncomingMessage } from 'node:http';
import { connect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import type { ApiError, Logger } from '@opentruffle/shared';
import { Hono } from 'hono';
import { type BrowserDriver, BrowserError, PROFILE_RE } from './driver.js';
import { checkUrlResolved, type HostLookup } from './urls.js';

// ---------------------------------------------------------------------------
// Sign-in handoff through noVNC (§4.10, A7 `browser_login`, A16): `GET /browser/vnc?profile=x&url=…`
// shows the profile's browser (started headed on the container's X display) in noVNC inside
// the PWA; the user signs in themselves, so credentials never pass through the agent. "Done"
// ends the visible session and the profile keeps its cookies.
//
//   GET  /browser/vnc?profile=&url=       the sign-in page (HTML)
//   GET  /browser/vnc/novnc/*             noVNC's static client, proxied from websockify --web
//   GET  /browser/vnc/status?profile=     {profile, open, login, url?, title?}
//   POST /browser/vnc/done {profile, allow_site?}
//                                         end the sign-in session; allow_site grants the
//                                         assistant browsing that site (site-grants.ts)
//   WS   /browser/vnc/websockify?profile=  the VNC stream (createVncUpgradeHandler, wired by the
//                                         server on its HTTP 'upgrade' event after auth)
// ---------------------------------------------------------------------------

export interface VncRoutesDeps {
  driver: BrowserDriver;
  /** websockify base (config.engines.novnc_url, default http://127.0.0.1:7306). */
  novncUrl: string;
  airgap(): boolean;
  log: Logger;
  fetch?: typeof fetch;
  lookup?: HostLookup;
  /** The user opened a sign-in for the profile (its cookies may now be signed in). */
  onSignIn?(profile: string): void;
  /** The user pressed Done; `allowSite` when they also let the assistant browse that site. */
  onDone?(profile: string, allowSite?: string): void;
}

const apiError = (code: string, message: string): ApiError => ({ error: { code, message } });

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** The sign-in page. `base` is the mount path of these routes, e.g. `/api/browser/vnc`. */
export function loginPage(o: { profile: string; base: string; site?: string; error?: string }): string {
  const wsPath = `${o.base.replace(/^\/+/, '')}/websockify?profile=${encodeURIComponent(o.profile)}`;
  const params = new URLSearchParams({
    autoconnect: '1',
    reconnect: '1',
    resize: 'scale',
    show_dot: '1',
    path: wsPath,
  });
  const viewer = `${o.base}/novnc/vnc.html?${params.toString()}`;
  const headline = o.site ? `Sign in to ${esc(o.site)}` : 'Sign in';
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
  header p { margin: 2px 0 0; color: var(--muted); font-size: 13px; font-weight: 400; }
  button { font: inherit; padding: 8px 16px; border-radius: 8px; border: 0; background: var(--accent); color: #fff; cursor: pointer; }
  button[disabled] { opacity: .6; cursor: default; }
  iframe { flex: 1; width: 100%; border: 0; background: #000; }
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
  <button id="done" type="button">Done</button>
</header>
${o.error ? `<div class="error" role="alert">${esc(o.error)}</div>` : `<iframe src="${esc(viewer)}" title="Browser" allow="clipboard-read; clipboard-write"></iframe>`}
<script>
  const profile = ${JSON.stringify(o.profile)};
  const site = ${JSON.stringify(o.site ?? null).replace(/</g, '\\u003c')};
  const allow = document.getElementById('allow');
  const button = document.getElementById('done');
  button.addEventListener('click', async () => {
    button.disabled = true;
    button.textContent = 'Saving…';
    try {
      const res = await fetch(${JSON.stringify(`${o.base}/done`)}, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(allow && allow.checked && site ? { profile, allow_site: site } : { profile }),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const msg = { type: 'opentruffle.browser_login', profile, done: true };
      if (window.parent !== window) window.parent.postMessage(msg, location.origin);
      if (window.opener) window.opener.postMessage(msg, location.origin);
      button.textContent = 'Signed in';
      document.querySelector('iframe')?.remove();
    } catch (e) {
      button.disabled = false;
      button.textContent = 'Try again';
    }
  });
</script>
</body>
</html>`;
}

const ASSET_RE = /^[A-Za-z0-9._\-/]+$/;

export function createVncRoutes(d: VncRoutesDeps): Hono {
  const app = new Hono();
  const doFetch = d.fetch ?? globalThis.fetch;
  const novnc = d.novncUrl.replace(/\/+$/, '');

  app.get('/browser/vnc', async (c) => {
    const profile = c.req.query('profile') ?? '';
    if (!PROFILE_RE.test(profile)) return c.json(apiError('invalid_profile', 'profile is missing or invalid'), 400);
    const raw = c.req.query('url');
    const base = c.req.path.replace(/\/+$/, '');
    let site: string | undefined;
    let error: string | undefined;
    try {
      const url = raw
        ? await checkUrlResolved(raw, { airgap: d.airgap(), ...(d.lookup ? { lookup: d.lookup } : {}) })
        : undefined;
      site = url?.hostname;
      d.onSignIn?.(profile);
      await d.driver.login(profile, url?.href);
    } catch (err) {
      error =
        err instanceof BrowserError
          ? `The browser could not start the sign-in: ${err.message}`
          : 'The browser could not start the sign-in.';
      d.log.warn('browser sign-in could not start', { profile, err });
    }
    c.header('cache-control', 'no-store');
    c.header('x-frame-options', 'SAMEORIGIN');
    return c.html(
      loginPage({ profile, base, ...(site ? { site } : {}), ...(error ? { error } : {}) }),
      error ? 502 : 200,
    );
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
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(apiError('invalid_json', 'request body must be JSON'), 400);
    }
    const profile = (body as { profile?: unknown } | null)?.profile;
    if (typeof profile !== 'string' || !PROFILE_RE.test(profile)) {
      return c.json(apiError('invalid_profile', 'profile is missing or invalid'), 400);
    }
    const allowSite = (body as { allow_site?: unknown }).allow_site;
    if (allowSite !== undefined && (typeof allowSite !== 'string' || !allowSite.trim() || allowSite.length > 253)) {
      return c.json(apiError('invalid_site', 'allow_site must be a host name'), 400);
    }
    try {
      await d.driver.finishLogin(profile);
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
      res = await doFetch(`${novnc}/${rest}`, { signal: AbortSignal.timeout(15_000) });
    } catch (err) {
      return c.json(apiError('unavailable', `noVNC is not reachable (${(err as Error).message})`), 502);
    }
    if (!res.ok) return c.json(apiError('not_found', 'no such file'), res.status === 404 ? 404 : 502);
    const headers = new Headers();
    for (const h of ['content-type', 'content-length', 'last-modified', 'etag']) {
      const v = res.headers.get(h);
      if (v) headers.set(h, v);
    }
    headers.set('cache-control', 'private, max-age=3600');
    return new Response(res.body, { status: 200, headers });
  });

  return app;
}

export interface VncUpgradeOptions {
  /** websockify base URL (config.engines.novnc_url). */
  novncUrl: string;
  /** Path the WebSocket arrives on (default `/api/browser/vnc/websockify`). */
  path?: string;
  /** Session check; the server passes its cookie/API-key auth. Unauthorised requests get 401. */
  authorize?: (req: IncomingMessage) => boolean | Promise<boolean>;
  /**
   * websockify's token for the stream (`vncToken(control token)`): the container's websockify only
   * connects requests that carry it, so pages inside the browser container cannot attach to the
   * display. It is added here, on the core side, and never reaches the user's browser.
   */
  token?: () => string;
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
  return (req: IncomingMessage, socket: Duplex, head: Buffer): boolean => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== path) return false;
    const reject = (status: string) => {
      socket.end(`HTTP/1.1 ${status}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
    };
    if ((req.headers.upgrade ?? '').toLowerCase() !== 'websocket') {
      reject('400 Bad Request');
      return true;
    }
    const profile = url.searchParams.get('profile');
    if (profile !== null && !PROFILE_RE.test(profile)) {
      reject('400 Bad Request');
      return true;
    }
    void (async () => {
      try {
        if (o.authorize && !(await o.authorize(req))) {
          reject('401 Unauthorized');
          return;
        }
      } catch {
        reject('401 Unauthorized');
        return;
      }
      let upstreamPath = '/websockify';
      try {
        if (o.token) upstreamPath += `?${new URLSearchParams({ token: o.token() })}`;
      } catch (err) {
        o.log?.warn('noVNC proxy: no stream token', { err });
        reject('502 Bad Gateway');
        return;
      }
      const upstream: Socket = connect(port, target.hostname);
      const lines = [`GET ${upstreamPath} HTTP/1.1`, `host: ${target.host}`];
      for (const [k, v] of Object.entries(req.headers)) {
        const key = k.toLowerCase();
        if (key === 'host' || key === 'cookie' || key === 'authorization' || v === undefined) continue;
        for (const one of Array.isArray(v) ? v : [v]) lines.push(`${k}: ${one}`);
      }
      upstream.once('connect', () => {
        upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
        if (head.length) upstream.write(head);
        upstream.pipe(socket);
        socket.pipe(upstream);
      });
      const close = () => {
        upstream.destroy();
        socket.destroy();
      };
      upstream.on('error', (err) => {
        o.log?.warn('noVNC proxy: websockify unreachable', { err });
        if (!upstream.readableEnded && upstream.bytesRead === 0) reject('502 Bad Gateway');
        close();
      });
      socket.on('error', close);
      upstream.on('close', () => socket.destroy());
      socket.on('close', () => upstream.destroy());
    })();
    return true;
  };
}
