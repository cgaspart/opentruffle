import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  type BrowserDriver,
  BrowserError,
  type BrowserErrorCode,
  checkProfile,
  MAX_SCREENSHOT_BYTES,
  validateDriverUrl,
} from '../driver.js';

// ---------------------------------------------------------------------------
// Control server of the ot-browser container (§2.2 port 7305): exposes a BrowserDriver over a
// small JSON HTTP API for core. Every request needs `Authorization: Bearer <token>` (the shared
// control token on the profiles volume). Node built-ins only.
//
//   GET  /health                               {ok, sessions}
//   GET  /profiles/:profile/status             ProfileStatus
//   POST /profiles/:profile/open      {url}    PageInfo
//   POST /profiles/:profile/snapshot  {interactive?}  Snapshot
//   POST /profiles/:profile/click     {ref}    PageInfo
//   POST /profiles/:profile/type      {ref, text, submit?, allowed_origins?}  PageInfo
//   POST /profiles/:profile/select    {ref, value}  PageInfo & {selected}
//   POST /profiles/:profile/screenshot {full_page?}  PageInfo & {png_base64}
//   POST /profiles/:profile/close                {ok}
//   POST /profiles/:profile/login     {url?}   PageInfo
//   POST /profiles/:profile/login-finish       {ok}
//   POST /close-all                            {ok}
// Errors: {error: {code, message}} with 400 (bad request), 401, 403, 404, 409 (page state), 502,
// 503 (cancelled), 504.
//
// A request whose client disconnects (core timed out or the run was interrupted) aborts its
// command: if it is still queued behind the profile's other commands it never runs, and a
// running CLI step is killed. So a click core already reported as failed cannot happen later.
// ---------------------------------------------------------------------------

export interface ControlServerOptions {
  driver: BrowserDriver;
  /** Required bearer token; an empty token disables auth (tests only). */
  token: string;
  maxBodyBytes?: number;
}

const STATUS: Record<BrowserErrorCode, number> = {
  invalid_profile: 400,
  invalid_ref: 400,
  invalid_url: 400,
  invalid_request: 400,
  stale_ref: 409,
  covered: 409,
  not_found: 409,
  timeout: 504,
  unauthorized: 401,
  forbidden: 403,
  cancelled: 503,
  unavailable: 502,
  failed: 502,
};

function send(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function authorized(req: IncomingMessage, token: string): boolean {
  if (!token) return true;
  const h = req.headers.authorization ?? '';
  const m = /^Bearer (.+)$/.exec(h);
  if (!m) return false;
  const a = Buffer.from(m[1]!);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readJson(req: IncomingMessage, max: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw new BrowserError('invalid_request', 'request body too large');
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  let v: unknown;
  try {
    v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new BrowserError('invalid_request', 'request body must be JSON');
  }
  if (!v || typeof v !== 'object' || Array.isArray(v))
    throw new BrowserError('invalid_request', 'body must be an object');
  return v as Record<string, unknown>;
}

const reqStr = (b: Record<string, unknown>, k: string): string => {
  const v = b[k];
  if (typeof v !== 'string') throw new BrowserError('invalid_request', `${k} must be a string`);
  return v;
};

const optStrings = (b: Record<string, unknown>, k: string): string[] | undefined => {
  const v = b[k];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length > 50 || !v.every((x) => typeof x === 'string' && x.length <= 500)) {
    throw new BrowserError('invalid_request', `${k} must be a list of strings`);
  }
  return v as string[];
};

export function createControlHandler(o: ControlServerOptions) {
  const { driver } = o;
  const max = o.maxBodyBytes ?? 1024 * 1024;
  return async (req: IncomingMessage, res: ServerResponse) => {
    // Aborts when the client goes away before the answer is written.
    const gone = new AbortController();
    res.once('close', () => {
      if (!res.writableFinished) gone.abort();
    });
    const signal = gone.signal;
    try {
      if (!authorized(req, o.token)) throw new BrowserError('unauthorized', 'missing or wrong control token');
      let url: URL;
      try {
        url = new URL(req.url ?? '/', 'http://localhost');
      } catch {
        throw new BrowserError('invalid_request', 'malformed request URL');
      }
      const method = req.method ?? 'GET';
      if (method === 'GET' && url.pathname === '/health') {
        return send(res, 200, { ok: true, sessions: await driver.sessions() });
      }
      if (method === 'POST' && url.pathname === '/close-all') {
        await driver.close();
        return send(res, 200, { ok: true });
      }
      const m = /^\/profiles\/([^/]+)\/([a-z-]+)$/.exec(url.pathname);
      if (!m) return send(res, 404, { error: { code: 'not_found', message: 'no such route' } });
      const profile = checkProfile(decodeURIComponent(m[1]!));
      const action = m[2]!;
      if (method === 'GET' && action === 'status') return send(res, 200, await driver.status(profile));
      if (method !== 'POST') return send(res, 405, { error: { code: 'invalid_request', message: 'use POST' } });
      const b = await readJson(req, max);
      switch (action) {
        case 'open': {
          const safeUrl = validateDriverUrl(reqStr(b, 'url'), { allowBlank: true });
          return send(res, 200, await driver.open(profile, safeUrl, { signal }));
        }
        case 'snapshot':
          return send(res, 200, await driver.snapshot(profile, { interactive: b.interactive === true, signal }));
        case 'click':
          return send(res, 200, await driver.click(profile, reqStr(b, 'ref'), { signal }));
        case 'type': {
          const allowedOrigins = optStrings(b, 'allowed_origins');
          return send(
            res,
            200,
            await driver.type(profile, reqStr(b, 'ref'), reqStr(b, 'text'), {
              submit: b.submit === true,
              signal,
              ...(allowedOrigins ? { allowedOrigins } : {}),
            }),
          );
        }
        case 'select':
          return send(res, 200, await driver.select(profile, reqStr(b, 'ref'), reqStr(b, 'value'), { signal }));
        case 'screenshot': {
          const shot = await driver.screenshot(profile, { fullPage: b.full_page === true, signal });
          if (shot.png.length > MAX_SCREENSHOT_BYTES) {
            throw new BrowserError(
              'failed',
              `screenshot exceeds ${Math.round(MAX_SCREENSHOT_BYTES / (1024 * 1024))} MiB limit`,
            );
          }
          return send(res, 200, { url: shot.url, title: shot.title, png_base64: shot.png.toString('base64') });
        }
        case 'close':
          await driver.close(profile);
          return send(res, 200, { ok: true });
        case 'login': {
          const safeUrl = b.url !== undefined ? validateDriverUrl(b.url) : undefined;
          return send(res, 200, await driver.login(profile, safeUrl));
        }
        case 'login-finish':
          await driver.finishLogin(profile);
          return send(res, 200, { ok: true });
        default:
          return send(res, 404, { error: { code: 'not_found', message: `unknown action ${action}` } });
      }
    } catch (err) {
      const e =
        err instanceof BrowserError ? err : new BrowserError('failed', (err as Error).message || 'internal error');
      if (res.destroyed || signal.aborted) return;
      if (!res.headersSent) send(res, STATUS[e.code] ?? 500, { error: { code: e.code, message: e.message } });
      else res.destroy();
    }
  };
}

export function createControlServer(o: ControlServerOptions): Server {
  const handler = createControlHandler(o);
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  // Snapshots of slow pages take a while; screenshots can be large.
  server.requestTimeout = 120_000;
  return server;
}
