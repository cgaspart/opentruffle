import { randomBytes } from 'node:crypto';
import {
  API_PREFIX,
  ApiError,
  buildPath,
  type RouteBody,
  type RouteKey,
  type RouteParams,
  type RouteQuery,
  type RouteResponse,
  routes,
  SESSION_COOKIE_NAME,
} from '@opentruffle/shared';
import { z } from 'zod';
import { ApiCallError, CliError } from '../exit.js';
import { parseSse, type SseFrame } from './sse.js';
import { createTransport, type HttpResponse, readBody, type Transport, type TransportOptions } from './transport.js';

export interface ClientOptions extends TransportOptions {
  baseUrl: string;
  /** API key sent as `Authorization: Bearer`. */
  apiKey?: string;
  /** Session cookie (`ot login` uses it only to mint an API key). */
  cookie?: string;
  transport?: Transport;
  userAgent?: string;
  /** Header timeout for ordinary requests (default 60 s). */
  timeoutMs?: number;
}

/** Inputs of one route call; params/query/body are typed from the shared route table. */
export interface CallInput<K extends RouteKey> {
  params?: RouteParams<K>;
  query?: RouteQuery<K>;
  body?: RouteBody<K>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface RawResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

export interface UploadFile {
  name: string;
  mime: string;
  data: Buffer;
}

type QueryValue = string | number | boolean | null | undefined | readonly (string | number | boolean)[];

export function queryString(q: Record<string, QueryValue> | undefined): string {
  if (!q) return '';
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) for (const x of v) sp.append(k, String(x));
    else sp.append(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

/**
 * Typed client for core's HTTP API (§3.4). Every call goes through the shared route table in
 * `@opentruffle/shared/api.ts`: the path is built from it, and the response is validated against
 * its zod schema, so a drift between the CLI and the server shows up as an error, not as silently
 * wrong output.
 */
export class ApiClient {
  readonly transport: Transport;
  private readonly apiKey: string | undefined;
  private cookie: string | undefined;
  private readonly userAgent: string;
  private readonly timeoutMs: number;

  constructor(readonly options: ClientOptions) {
    this.transport = options.transport ?? createTransport(options.baseUrl, options);
    this.apiKey = options.apiKey;
    this.cookie = options.cookie;
    this.userAgent = options.userAgent ?? 'ot-cli';
    this.timeoutMs = options.timeoutMs ?? 60_000;
  }

  get origin(): string {
    return this.transport.origin;
  }

  get authenticated(): boolean {
    return Boolean(this.apiKey || this.cookie);
  }

  /** The session cookie captured from a login response, if any. */
  get sessionCookie(): string | undefined {
    return this.cookie;
  }

  /** Use a session token returned by `POST /auth/login` with `return_token` (no cookie jar needed). */
  useSessionToken(token: string): void {
    this.cookie = `${SESSION_COOKIE_NAME}=${token}`;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const h: Record<string, string> = { 'user-agent': this.userAgent, accept: 'application/json', ...extra };
    if (this.apiKey) h.authorization = `Bearer ${this.apiKey}`;
    else if (this.cookie) h.cookie = this.cookie;
    return h;
  }

  /** Call a route from the shared table and validate its response. */
  async call<K extends RouteKey>(key: K, input: CallInput<K> = {}): Promise<RouteResponse<K>> {
    const route = routes[key];
    const path =
      API_PREFIX +
      buildPath(route.path, (input.params ?? {}) as Record<string, string | number>) +
      queryString(input.query as Record<string, QueryValue> | undefined);
    const res = await this.raw(route.method, path, {
      ...(input.body !== undefined ? { json: input.body } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
    });
    if (res.status < 200 || res.status >= 300) throw apiError(res, key);
    const schema = (route as { response?: z.ZodType }).response;
    const kind = (route as { responseKind?: string }).responseKind ?? 'json';
    if (kind !== 'json') return res.body as unknown as RouteResponse<K>;
    if (res.status === 204 || res.body.length === 0) {
      if (schema) throw new CliError(`${key}: empty response from ${this.origin}`);
      return undefined as RouteResponse<K>;
    }
    let json: unknown;
    try {
      json = JSON.parse(res.body.toString('utf8'));
    } catch {
      throw new CliError(`${key}: ${this.origin} did not answer with JSON (HTTP ${res.status})`);
    }
    if (!schema) return json as RouteResponse<K>;
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new CliError(`${key}: unexpected response shape from ${this.origin}:\n${z.prettifyError(parsed.error)}`);
    }
    return parsed.data as RouteResponse<K>;
  }

  /**
   * A JSON route core serves beside the shared table (`/api` + `path`, see extras.ts), validated
   * with `schema`. A non-2xx answer throws ApiCallError (404 from an older core included).
   */
  async extra<T>(
    route: { method: string; path: string },
    schema: z.ZodType<T>,
    o: { json?: unknown; timeoutMs?: number } = {},
  ): Promise<T> {
    const what = `${route.method} ${route.path}`;
    const res = await this.raw(route.method, `${API_PREFIX}${route.path}`, {
      ...(o.json !== undefined ? { json: o.json } : {}),
      ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
    });
    if (res.status < 200 || res.status >= 300) throw apiError(res, what);
    let json: unknown;
    try {
      json = JSON.parse(res.body.toString('utf8'));
    } catch {
      throw new CliError(`${what}: ${this.origin} did not answer with JSON (HTTP ${res.status})`);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success)
      throw new CliError(`${what}: unexpected response shape from ${this.origin}:\n${z.prettifyError(parsed.error)}`);
    return parsed.data;
  }

  /** A request outside the route table (e.g. `/v1/*`, `/mcp`), returning the raw body. */
  async raw(
    method: string,
    path: string,
    o: {
      json?: unknown;
      body?: Buffer | string;
      headers?: Record<string, string>;
      signal?: AbortSignal;
      timeoutMs?: number;
    } = {},
  ): Promise<RawResult> {
    const res = await this.open(method, path, o);
    const body = await readBody(res.body);
    this.captureCookie(res);
    return { status: res.status, headers: res.headers, body };
  }

  /** Open a request and return the streaming response (SSE, large downloads). */
  async open(
    method: string,
    path: string,
    o: {
      json?: unknown;
      body?: Buffer | string;
      headers?: Record<string, string>;
      signal?: AbortSignal;
      timeoutMs?: number;
    } = {},
  ): Promise<HttpResponse> {
    const extra: Record<string, string> = { ...(o.headers ?? {}) };
    let body = o.body;
    if (o.json !== undefined) {
      body = JSON.stringify(o.json);
      extra['content-type'] = 'application/json';
    }
    return this.transport.request({
      method,
      path,
      headers: this.headers(extra),
      ...(body !== undefined ? { body } : {}),
      ...(o.signal ? { signal: o.signal } : {}),
      timeoutMs: o.timeoutMs ?? this.timeoutMs,
    });
  }

  /**
   * Subscribe to an SSE route. Yields frames until the server closes the stream or `signal`
   * aborts. A non-2xx answer throws ApiCallError (so a 404 can select a fallback).
   */
  async *sse(path: string, o: { signal?: AbortSignal; lastEventId?: string } = {}): AsyncGenerator<SseFrame> {
    const res = await this.open('GET', path, {
      headers: { accept: 'text/event-stream', ...(o.lastEventId ? { 'last-event-id': o.lastEventId } : {}) },
      ...(o.signal ? { signal: o.signal } : {}),
    });
    if (res.status < 200 || res.status >= 300) {
      const body = await readBody(res.body).catch(() => Buffer.alloc(0));
      throw apiError({ status: res.status, headers: res.headers, body }, `GET ${path}`);
    }
    try {
      yield* parseSse(res.body);
    } finally {
      res.body.destroy();
    }
  }

  /** `POST /apps/bundles`: upload a gzip-compressed tar of an app directory. */
  async uploadBundle(data: Buffer, signal?: AbortSignal): Promise<RouteResponse<'POST /apps/bundles'>> {
    const res = await this.raw('POST', `${API_PREFIX}${routes['POST /apps/bundles'].path}`, {
      body: data,
      headers: { 'content-type': 'application/gzip' },
      ...(signal ? { signal } : {}),
      timeoutMs: 600_000,
    });
    if (res.status < 200 || res.status >= 300) throw apiError(res, 'POST /apps/bundles');
    const parsed = routes['POST /apps/bundles'].response.safeParse(JSON.parse(res.body.toString('utf8')));
    if (!parsed.success) throw new CliError(`POST /apps/bundles: unexpected response shape from ${this.origin}`);
    return parsed.data;
  }

  /** `POST /attachments` (multipart): upload files and return their metadata. */
  async upload(files: UploadFile[], signal?: AbortSignal): Promise<RouteResponse<'POST /attachments'>> {
    const boundary = `----ot-${randomBytes(12).toString('hex')}`;
    const parts: Buffer[] = [];
    for (const f of files) {
      const name = f.name.replace(/["\r\n]/g, '_');
      parts.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${f.mime}\r\n\r\n`,
        ),
        f.data,
        Buffer.from('\r\n'),
      );
    }
    parts.push(Buffer.from(`--${boundary}--\r\n`));
    const res = await this.raw('POST', `${API_PREFIX}${routes['POST /attachments'].path}`, {
      body: Buffer.concat(parts),
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      ...(signal ? { signal } : {}),
      timeoutMs: 300_000,
    });
    if (res.status < 200 || res.status >= 300) throw apiError(res, 'POST /attachments');
    const parsed = routes['POST /attachments'].response.safeParse(JSON.parse(res.body.toString('utf8')));
    if (!parsed.success) throw new CliError(`POST /attachments: unexpected response shape from ${this.origin}`);
    return parsed.data;
  }

  private captureCookie(res: { headers: Record<string, string | string[] | undefined> }): void {
    const set = res.headers['set-cookie'];
    if (!set) return;
    const list = Array.isArray(set) ? set : [set];
    const pairs = list.map((c) => c.split(';')[0]!.trim()).filter((c) => c.includes('=') && !/=\s*$/.test(c));
    if (pairs.length) this.cookie = pairs.join('; ');
  }
}

/** Build the error for a non-2xx answer, using the `ApiError` envelope when present. */
export function apiError(res: RawResult, what: string): ApiCallError {
  let code = `http_${res.status}`;
  let message = `${what} failed with HTTP ${res.status}`;
  let details: unknown;
  const text = res.body.toString('utf8');
  try {
    const env = ApiError.safeParse(JSON.parse(text));
    if (env.success) {
      code = env.data.error.code;
      message = `${env.data.error.message} (${code}, HTTP ${res.status})`;
      details = env.data.error.details;
    }
  } catch {
    if (text.trim() && text.length < 300) message = `${message}: ${text.trim()}`;
  }
  if (res.status === 401) message += '. Run `ot login` (or set OT_API_KEY).';
  if (res.status === 403) message += '. The API key lacks the scope this needs; create one with `ot keys create`.';
  return new ApiCallError(res.status, code, message, details);
}
