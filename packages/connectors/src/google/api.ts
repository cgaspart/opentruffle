import type { ConnectionCtx } from '@opentruffle/shared';
import { AuthError, ConnectorError, withRetry } from '../imap/kit.js';
import { DEFAULT_MAX_JSON_BYTES, MAX_ERROR_BODY_BYTES, readLimited } from '../web/http.js';

// ---------------------------------------------------------------------------
// Minimal Google REST client: bearer token from the connection's OAuth grant (refreshed by apps),
// JSON in and out, Google error envelopes mapped onto ConnectorError/AuthError, retries for
// rate limits and 5xx with Retry-After.
// ---------------------------------------------------------------------------

export const GOOGLE_HOSTS = {
  gmail: 'https://gmail.googleapis.com/gmail/v1/users/me',
  gmailUpload: 'https://gmail.googleapis.com/upload/gmail/v1/users/me',
  calendar: 'https://www.googleapis.com/calendar/v3',
  people: 'https://people.googleapis.com/v1',
} as const;

const DEFAULT_GOOGLE_TIMEOUT_MS = 30_000;

export interface GoogleClientOptions {
  /** Retries for 429/5xx (default 3). */
  retries?: number;
  /** First backoff step in ms (default 500, doubled per attempt). */
  retryBaseMs?: number;
  /** Per-request timeout in ms (default 30_000). */
  timeoutMs?: number;
}

type Query = Record<string, string | number | boolean | undefined | readonly string[]>;

export interface GoogleRequest {
  query?: Query;
  body?: unknown;
  /** Raw pre-encoded request body (used for multipart uploads instead of JSON.stringify(body)). */
  rawBody?: Uint8Array | Buffer | string;
  /** Content-Type header for `rawBody`. */
  contentType?: string;
  /** Per-request timeout in ms (used when client-level timeoutMs is unset; defaults to 30_000). */
  timeoutMs?: number;
  signal?: AbortSignal | undefined;
  /** Safe to re-send after a 5xx (default: every method but POST). 429s are always retried. */
  idempotent?: boolean;
  /** Maximum response body size in bytes (default 10 MiB). */
  maxBytes?: number;
}

interface GoogleErrorBody {
  error?:
    | {
        code?: number;
        message?: string;
        status?: string;
        errors?: { reason?: string; message?: string }[];
        details?: { reason?: string }[];
      }
    | string;
  error_description?: string;
}

export function buildUrl(base: string, query?: Query): string {
  if (!query) return base;
  const u = new URL(base);
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) for (const x of v) u.searchParams.append(k, x);
    else u.searchParams.set(k, String(v));
  }
  return u.toString();
}

const RETRYABLE_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'backendError', 'quotaExceeded']);
const SCOPE_REASONS = new Set(['insufficientPermissions', 'ACCESS_TOKEN_SCOPE_INSUFFICIENT', 'authError']);

function retryAfterMs(res: Response): number | undefined {
  const h = res.headers.get('retry-after');
  if (!h) return undefined;
  const secs = Number(h);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(h);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

export async function googleError(res: Response, what: string): Promise<ConnectorError> {
  const text = await readLimited(res, MAX_ERROR_BODY_BYTES)
    .then((r) => r.text)
    .catch(() => '');
  let body: GoogleErrorBody = {};
  try {
    body = JSON.parse(text) as GoogleErrorBody;
  } catch {
    // not JSON
  }
  const e = typeof body.error === 'object' ? body.error : undefined;
  const reasons = new Set(
    [...(e?.errors ?? []).map((x) => x.reason), ...(e?.details ?? []).map((x) => x.reason), e?.status].filter(
      (r): r is string => !!r,
    ),
  );
  const message =
    e?.message ?? body.error_description ?? (typeof body.error === 'string' ? body.error : text.slice(0, 200));
  const detail = `${what}: ${res.status}${message ? ` ${message}` : ''}`;
  if (res.status === 401) return new AuthError(detail, { status: 401 });
  if (res.status === 403 && [...reasons].some((r) => SCOPE_REASONS.has(r))) {
    return new AuthError(`${detail} (the grant is missing a required scope; reconnect the account)`, {
      status: 403,
      code: 'insufficient_scope',
    });
  }
  const retryable =
    res.status === 429 ||
    res.status >= 500 ||
    (res.status === 403 && [...reasons].some((r) => RETRYABLE_REASONS.has(r)));
  const err = new ConnectorError(detail, {
    status: res.status,
    retryable,
    ...(res.status === 404 ? { code: 'not_found' } : res.status === 410 ? { code: 'gone' } : {}),
  });
  const ra = retryAfterMs(res);
  if (ra !== undefined) Object.assign(err, { retryAfterMs: ra });
  return err;
}

export class GoogleClient {
  constructor(
    readonly conn: ConnectionCtx,
    private readonly o: GoogleClientOptions = {},
  ) {}

  async token(): Promise<string> {
    const t = await this.conn.secret('access_token');
    if (!t) throw new AuthError('this account is not signed in to Google');
    return t;
  }

  async request<T>(method: string, url: string, r: GoogleRequest = {}): Promise<T> {
    const what = `${method} ${new URL(url).pathname.replace(/^\/(?:upload\/)?(gmail|calendar)\/v\d\/(users\/me\/)?/, '')}`;
    const timeoutMs = this.o.timeoutMs ?? r.timeoutMs ?? DEFAULT_GOOGLE_TIMEOUT_MS;
    return withRetry(
      async () => {
        const token = await this.token();
        const ac = new AbortController();
        const onAbort = () => ac.abort(r.signal?.reason);
        if (r.signal?.aborted) ac.abort(r.signal.reason);
        else r.signal?.addEventListener('abort', onAbort, { once: true });
        const timer = setTimeout(() => {
          const e = new Error(`${what} timed out after ${timeoutMs} ms`);
          e.name = 'TimeoutError';
          ac.abort(e);
        }, timeoutMs);
        timer.unref?.();
        try {
          const hasRaw = r.rawBody !== undefined;
          const payload = hasRaw ? r.rawBody : r.body !== undefined ? JSON.stringify(r.body) : undefined;
          const contentType = hasRaw ? r.contentType : r.body !== undefined ? 'application/json' : undefined;
          const res = await this.conn.fetch(buildUrl(url, r.query), {
            method,
            redirect: 'error',
            headers: {
              authorization: `Bearer ${token}`,
              accept: 'application/json',
              ...(contentType ? { 'content-type': contentType } : {}),
            },
            ...(payload !== undefined ? { body: payload as RequestInit['body'] } : {}),
            signal: ac.signal,
          });
          if (!res.ok) {
            const err = await googleError(res, what);
            const idempotent = r.idempotent ?? method !== 'POST';
            if (err.retryable && !idempotent && res.status !== 429)
              throw new ConnectorError(err.message, { status: res.status });
            throw err;
          }
          if (res.status === 204) {
            await res.body?.cancel().catch(() => undefined);
            return undefined as T;
          }
          const { text, truncated } = await readLimited(res, r.maxBytes ?? DEFAULT_MAX_JSON_BYTES);
          if (truncated)
            throw new ConnectorError(`${what}: response exceeded size limit`, {
              status: res.status,
              code: 'too_large',
            });
          return (text ? JSON.parse(text) : undefined) as T;
        } finally {
          clearTimeout(timer);
          r.signal?.removeEventListener('abort', onAbort);
        }
      },
      { retries: this.o.retries ?? 3, baseMs: this.o.retryBaseMs ?? 500, signal: r.signal },
    );
  }

  get<T>(url: string, query?: Query, signal?: AbortSignal): Promise<T> {
    return this.request<T>('GET', url, { ...(query ? { query } : {}), signal });
  }
}

export const base64UrlEncode = (b: Buffer | string): string =>
  (typeof b === 'string' ? Buffer.from(b, 'utf8') : b).toString('base64url');

export const base64UrlDecode = (s: string): Buffer => Buffer.from(s, 'base64url');
