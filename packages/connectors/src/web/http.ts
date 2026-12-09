// ---------------------------------------------------------------------------
// Small HTTP helpers shared by the first-party connectors in this package (web, spotify, github,
// homeassistant, alphavantage, arxiv, archive). Every connector receives `fetch` from its
// ConnectionCtx (or its deps), so tests inject a fixture-backed fetch.
// ---------------------------------------------------------------------------

export const DEFAULT_TIMEOUT_MS = 20_000;
export const USER_AGENT = 'opentruffle/1.0 (+https://github.com/opentruffle/opentruffle)';

/** A non-2xx response. `status` 0 means the request never got an HTTP answer. */
export class HttpError extends Error {
  override name = 'HttpError';
  constructor(
    readonly status: number,
    message: string,
    readonly body?: unknown,
    /** Seconds from a `Retry-After` header (429/503). */
    readonly retryAfterS?: number,
  ) {
    super(message);
  }

  /** The service rejected our credentials (counts toward needs_auth, A5). */
  get unauthorized(): boolean {
    return this.status === 401;
  }
}

export type Query = Record<string, string | number | boolean | undefined | null | readonly string[]>;

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  query?: Query;
  /** JSON request body (sets content-type). */
  json?: unknown;
  /** Raw request body. */
  body?: string | URLSearchParams;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Fetch redirect mode (default 'error' to protect authenticated API clients from credential leaks, HI-5). */
  redirect?: 'follow' | 'manual' | 'error';
  /** undici dispatcher for this request (Node's and undici's fetch honour it). */
  dispatcher?: unknown;
}

/** Append query parameters (arrays repeat the key; null/undefined are skipped). */
export function withQuery(url: string, query?: Query): string {
  if (!query) return url;
  const u = new URL(url);
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) for (const item of v) u.searchParams.append(k, item);
    else u.searchParams.set(k, String(v));
  }
  return u.toString();
}

function timeoutSignal(o: RequestOptions): AbortSignal {
  const t = AbortSignal.timeout(o.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  return o.signal ? AbortSignal.any([o.signal, t]) : t;
}

/** Issue a request with a timeout; network failures become HttpError(0). Does not check the status. */
export async function request(fetchFn: typeof fetch, url: string, o: RequestOptions = {}): Promise<Response> {
  const headers: Record<string, string> = { 'user-agent': USER_AGENT, ...o.headers };
  let body: string | URLSearchParams | undefined = o.body;
  if (o.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(o.json);
  }
  const init: RequestInit = {
    method: o.method ?? (body === undefined ? 'GET' : 'POST'),
    headers,
    signal: timeoutSignal(o),
    redirect: o.redirect ?? 'error',
  };
  if (body !== undefined) init.body = body;
  if (o.dispatcher !== undefined) Object.assign(init, { dispatcher: o.dispatcher });
  try {
    return await fetchFn(withQuery(url, o.query), init);
  } catch (err) {
    if (o.signal?.aborted) throw err;
    const e = err as Error;
    if (e.name === 'TimeoutError' || e.name === 'AbortError') {
      throw new HttpError(0, `${new URL(url).host} did not answer in time`);
    }
    const cause = (e as { cause?: { code?: string; message?: string } }).cause;
    throw new HttpError(0, `cannot reach ${new URL(url).host}: ${cause?.code ?? cause?.message ?? e.message}`);
  }
}

function retryAfter(res: Response): number | undefined {
  const h = res.headers.get('retry-after');
  if (!h) return undefined;
  const n = Number(h);
  if (Number.isFinite(n)) return n;
  const at = Date.parse(h);
  return Number.isNaN(at) ? undefined : Math.max(0, Math.round((at - Date.now()) / 1000));
}

/** Best-effort error message out of a JSON or text error body. */
export function errorMessage(body: unknown): string | undefined {
  if (typeof body === 'string') return body.trim().slice(0, 300) || undefined;
  if (!body || typeof body !== 'object') return undefined;
  const b = body as Record<string, unknown>;
  const e = b.error;
  if (typeof e === 'string') return (typeof b.error_description === 'string' ? b.error_description : e) as string;
  if (e && typeof e === 'object') {
    const m = (e as Record<string, unknown>).message;
    if (typeof m === 'string') return m;
  }
  for (const k of ['message', 'detail', 'error_description']) if (typeof b[k] === 'string') return b[k] as string;
  return undefined;
}

/** Max error response body read by `ensureOk` (HI-1). */
export const MAX_ERROR_BODY_BYTES = 64 * 1024;
/** Default max JSON response body read by `requestJson` (HI-1). */
export const DEFAULT_MAX_JSON_BYTES = 10 * 1024 * 1024;

/** Throw an HttpError for a non-2xx response (reading a bounded body for the message). */
export async function ensureOk(res: Response, what: string): Promise<Response> {
  if (res.ok) return res;
  const { text } = await readLimited(res, MAX_ERROR_BODY_BYTES).catch(() => ({ text: '', truncated: false }));
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    // keep the text
  }
  const detail = errorMessage(body);
  const ra = retryAfter(res);
  const msg =
    res.status === 429
      ? `${what} is rate limited${ra !== undefined ? `; retry in ${ra} s` : ''}`
      : `${what} answered ${res.status}${detail ? `: ${detail}` : ''}`;
  throw new HttpError(res.status, msg, body, ra);
}

/** Request and parse a bounded JSON response; resolves undefined for 204/205 or an empty body. */
export async function requestJson<T>(
  fetchFn: typeof fetch,
  url: string,
  o: RequestOptions & { what?: string; maxBytes?: number } = {},
): Promise<T | undefined> {
  const what = o.what ?? new URL(url).host;
  const res = await ensureOk(await request(fetchFn, url, o), what);
  if (res.status === 204 || res.status === 205) {
    await res.body?.cancel().catch(() => undefined);
    return undefined;
  }
  const maxBytes = o.maxBytes ?? DEFAULT_MAX_JSON_BYTES;
  const { text, truncated } = await readLimited(res, maxBytes);
  if (truncated) {
    throw new HttpError(res.status, `${what} response exceeded ${maxBytes} bytes`);
  }
  if (!text.trim()) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HttpError(res.status, `${what} sent a response that is not JSON`, text.slice(0, 512));
  }
}

/** Read at most `maxBytes` of a body as UTF-8 (or the charset from content-type). */
export async function readLimited(res: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  const charset = /charset=([^;]+)/i
    .exec(res.headers.get('content-type') ?? '')?.[1]
    ?.trim()
    .replace(/"/g, '');
  let decoder: InstanceType<typeof TextDecoder>;
  try {
    decoder = new TextDecoder(charset || 'utf-8');
  } catch {
    decoder = new TextDecoder('utf-8');
  }
  if (!res.body) return { text: '', truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - size));
      size = maxBytes;
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  const all = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.byteLength;
  }
  return { text: decoder.decode(all), truncated };
}
