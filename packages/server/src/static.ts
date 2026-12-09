import { createReadStream, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { MiddlewareHandler } from 'hono';
import { isSecureRequest } from './http-util.js';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.gif': 'image/gif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
};

/**
 * The PWA build: `$OT_WEB_DIR`, the release layout (`<release>/web/app` next to `server/`), or the
 * workspace build (`packages/web/dist/app`). Null when none has an index.html.
 */
export function findWebDir(env: Record<string, string | undefined> = process.env): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    env.OT_WEB_DIR,
    // release: <release>/server/app/dist/static.js -> <release>/web/app
    resolve(here, '../../../web/app'),
    resolve(here, '../../web/app'),
    // workspace: packages/server/{src,dist} -> packages/web/dist/app
    resolve(here, '../../web/dist/app'),
  ].filter((p): p is string => !!p);
  return candidates.find((p) => existsSync(join(p, 'index.html'))) ?? null;
}

/** A path naming a static file type (`.js`, `.png`…) that is not on disk: answer 404, not the shell. */
export function isMissingAsset(rel: string): boolean {
  const ext = extname(rel).toLowerCase();
  return ext !== '' && ext !== '.html' && ext in TYPES;
}

/** Paths that never fall back to index.html. */
const NOT_SPA = /^\/(api|v1|if2|mcp)(\/|$)/;

/**
 * Strict CSP for the PWA shell (no inline/eval scripts, no framing, same-origin workers/frames).
 * `connect-src` is the origin alone: the shell talks to the box over fetch and SSE, and opens no
 * WebSocket (the noVNC sign-in page does, but it is its own document under `/api/browser/vnc` with
 * its own policy). A bare `ws: wss:` here would let any script that got into the page send data to
 * any host. If the shell ever opens a WebSocket, check `'self'` against Safari before relying on
 * it: older WebKit did not match `'self'` to `wss:` on the same host.
 * `img-src https:` stays: Home cards and the app catalog show remote artwork and icons.
 */
export const SHELL_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self'",
  "frame-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** A security baseline for the app shell (the PWA loads only same-origin code). */
const SHELL_HEADERS: Record<string, string> = {
  'content-security-policy': SHELL_CSP,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'x-frame-options': 'DENY',
  'permissions-policy': 'camera=(), geolocation=(), microphone=(self)',
};

const HSTS_HEADER = 'max-age=31536000';

/**
 * Static PWA serving with SPA fallback: hashed `/assets/*` are immutable, the shell and service
 * worker are always revalidated, unknown non-API paths get index.html.
 */
export function serveStatic(root: string): MiddlewareHandler {
  const base = resolve(root);
  const realBase = existsSync(base) ? realpathSync(base) : base;
  const indexPath = join(base, 'index.html');
  let index: Buffer | null = null;
  const shell = () => {
    index ??= readFileSync(indexPath);
    return index;
  };
  return async (c, next) => {
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return next();
    const path = c.req.path;
    if (NOT_SPA.test(path)) return next();
    let rel: string;
    try {
      rel = decodeURIComponent(path);
    } catch {
      return next();
    }
    const file = normalize(join(base, rel));
    if (file !== base && !file.startsWith(base + sep)) return c.text('Not found', 404);
    let realFile: string | undefined;
    let st: ReturnType<typeof statSync> | undefined;
    try {
      realFile = realpathSync(file);
      // Symlinks pointing outside `realBase` are refused.
      if (realFile !== realBase && !realFile.startsWith(realBase + sep)) return c.text('Not found', 404);
      st = statSync(realFile);
    } catch {
      st = undefined;
    }
    const hsts: Record<string, string> = isSecureRequest(c) ? { 'strict-transport-security': HSTS_HEADER } : {};
    if (st?.isFile() && realFile && !rel.split('/').some((s) => s.startsWith('.') && s.length > 1)) {
      const ext = extname(file).toLowerCase();
      const immutable = rel.startsWith('/assets/');
      const noCache = ext === '.html' || /\/(sw|service-worker)\.js$/.test(rel) || ext === '.webmanifest';
      const headers: Record<string, string> = {
        'content-type': TYPES[ext] ?? 'application/octet-stream',
        'content-length': String(st.size),
        'cache-control': immutable
          ? 'public, max-age=31536000, immutable'
          : noCache
            ? 'no-cache'
            : 'public, max-age=3600',
        ...(ext === '.html' ? SHELL_HEADERS : { 'x-content-type-options': 'nosniff' }),
        ...hsts,
        ...(rel.endsWith('/sw.js') ? { 'service-worker-allowed': '/' } : {}),
      };
      if (c.req.method === 'HEAD') return new Response(null, { headers });
      return new Response(Readable.toWeb(createReadStream(realFile)) as ReadableStream, { headers });
    }
    // A missing file of a static type is a real 404 (a stale asset), not a client route. Other
    // dotted paths are routes whose last segment is an id, such as `/settings/apps/com.slack`.
    if (isMissingAsset(rel)) return c.text('Not found', 404);
    const body = shell();
    return new Response(c.req.method === 'HEAD' ? null : new Uint8Array(body), {
      headers: {
        'content-type': TYPES['.html'] as string,
        'cache-control': 'no-cache',
        ...SHELL_HEADERS,
        ...hsts,
      },
    });
  };
}
