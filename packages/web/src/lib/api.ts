import {
  API_PREFIX,
  ApiError,
  AttachmentMeta,
  buildPath,
  type RouteBody,
  type RouteKey,
  type RouteParams,
  type RouteQuery,
  type RouteResponse,
  routes,
  Transcript,
} from '@opentruffle/shared';
import { z } from 'zod';

/**
 * Typed HTTP client derived from the shared route table (`@opentruffle/shared` api.ts). Every call
 * is addressed by its route key (`'POST /threads/:id/messages'`), so params, query, body and the
 * parsed response type all come from the contract. Responses are validated with the route's zod
 * schema, so contract drift surfaces as a clear error instead of a broken view.
 */

export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const isApiError = (e: unknown, status?: number): e is ApiRequestError =>
  e instanceof ApiRequestError && (status === undefined || e.status === status);

type Defined<T> = Exclude<T, undefined>;

export type CallOptions<K extends RouteKey> = (RouteParams<K> extends undefined
  ? { params?: undefined }
  : { params: Defined<RouteParams<K>> }) &
  (RouteQuery<K> extends undefined ? { query?: undefined } : { query?: Defined<RouteQuery<K>> }) &
  (RouteBody<K> extends undefined ? { body?: undefined } : { body: Defined<RouteBody<K>> }) & {
    signal?: AbortSignal;
  };

/** Route keys whose options object can be omitted entirely. */
type NoArgKeys = {
  [K in RouteKey]: RouteParams<K> extends undefined ? (RouteBody<K> extends undefined ? K : never) : never;
}[RouteKey];

export interface ApiClientOptions {
  /** Origin prefix (empty = same origin). */
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  /** Called on every 401 from a session route (the shell redirects to /login). */
  onUnauthorized?: (key: string) => void;
}

export interface UploadProgress {
  loaded: number;
  total: number;
}

export interface ApiClient {
  call<K extends NoArgKeys>(key: K, opts?: CallOptions<K>): Promise<RouteResponse<K>>;
  call<K extends RouteKey>(key: K, opts: CallOptions<K>): Promise<RouteResponse<K>>;
  /** `POST /attachments` (multipart, one `file` part per file). */
  upload(
    files: readonly File[],
    o?: { onProgress?: (p: UploadProgress) => void; signal?: AbortSignal },
  ): Promise<AttachmentMeta[]>;
  /** `POST /speech/transcribe` with a raw audio body. */
  transcribe(audio: Blob, o?: { signal?: AbortSignal }): Promise<Transcript>;
  /** A raw-body route (`POST /meetings/:id/audio`). */
  binary<K extends 'POST /meetings/:id/audio'>(
    key: K,
    o: { params: Defined<RouteParams<K>>; query: Defined<RouteQuery<K>>; body: Blob; signal?: AbortSignal },
  ): Promise<RouteResponse<K>>;
  /**
   * A JSON route the box serves beside the shared table (contract gaps, see lib/extras.ts),
   * validated with `schema`. Errors are ApiRequestErrors like `call`'s.
   */
  extra<T>(
    route: { method: string; path: string },
    schema: z.ZodType<T>,
    o?: { body?: unknown; signal?: AbortSignal },
  ): Promise<T>;
  /** URL of an attachment (or its thumbnail) for `<img src>` / download links. */
  attachmentUrl(id: string, variant?: 'full' | 'thumb'): string;
  url(path: string): string;
}

const TRANSCRIBE_MIMES = ['audio/webm', 'audio/ogg', 'audio/wav', 'audio/mp4'] as const;

/** Strip codec parameters and map to a mime the transcribe route accepts. */
export function transcribeMime(type: string): string {
  const base = type.split(';')[0]?.trim().toLowerCase() ?? '';
  if ((TRANSCRIBE_MIMES as readonly string[]).includes(base)) return base;
  if (base === 'audio/x-wav' || base === 'audio/wave') return 'audio/wav';
  if (base === 'audio/aac' || base === 'audio/m4a' || base === 'audio/x-m4a') return 'audio/mp4';
  return 'audio/webm';
}

export function buildQuery(query: Record<string, unknown> | undefined): string {
  if (!query) return '';
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) sp.set(k, v.join(','));
    else sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

export async function errorFrom(res: Response): Promise<ApiRequestError> {
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // non-JSON error body
  }
  const parsed = ApiError.safeParse(body);
  if (parsed.success) {
    const { code, message, details } = parsed.data.error;
    return new ApiRequestError(res.status, code, message, details);
  }
  return new ApiRequestError(res.status, `http_${res.status}`, res.statusText || `Request failed (${res.status})`);
}

function parseWith(schema: z.ZodType | undefined, data: unknown, key: string): unknown {
  if (!schema) return data;
  const r = schema.safeParse(data);
  if (r.success) return r.data;
  throw new ApiRequestError(0, 'bad_response', `Unexpected response from ${key}: ${z.prettifyError(r.error)}`);
}

export function createApiClient(o: ApiClientOptions = {}): ApiClient {
  const base = o.baseUrl ?? '';
  const doFetch = (...a: Parameters<typeof fetch>) => (o.fetch ?? globalThis.fetch)(...a);
  const url = (path: string) => `${base}${API_PREFIX}${path}`;

  const unauthorized = (key: string, route: { auth: string }) => {
    if (route.auth !== 'none') o.onUnauthorized?.(key);
  };

  async function call(key: RouteKey, opts: Record<string, unknown> = {}): Promise<unknown> {
    const route = routes[key];
    const params = opts.params as Record<string, string | number> | undefined;
    const path = buildPath(route.path, params) + buildQuery(opts.query as Record<string, unknown> | undefined);
    const init: RequestInit = {
      method: route.method,
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
      signal: opts.signal as AbortSignal | undefined,
    };
    if (opts.body !== undefined) {
      init.body = JSON.stringify(opts.body);
      init.headers = { ...init.headers, 'content-type': 'application/json' };
    }
    let res: Response;
    try {
      res = await doFetch(url(path), init);
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') throw e;
      throw new ApiRequestError(0, 'network', 'Could not reach your box. Check the connection and try again.');
    }
    if (res.status === 401) unauthorized(key, route);
    if (!res.ok) throw await errorFrom(res);
    if (res.status === 204) return parseWith('response' in route ? route.response : undefined, { ok: true }, key);
    const kind = 'responseKind' in route ? route.responseKind : 'json';
    if (kind === 'binary') return res.blob();
    const text = await res.text();
    const data: unknown = text ? JSON.parse(text) : null;
    return parseWith('response' in route ? (route.response as z.ZodType) : undefined, data, key);
  }

  function upload(
    files: readonly File[],
    uo: { onProgress?: (p: UploadProgress) => void; signal?: AbortSignal } = {},
  ): Promise<AttachmentMeta[]> {
    const form = new FormData();
    for (const f of files) form.append('file', f, f.name);
    const schema = z.object({ attachments: z.array(AttachmentMeta) });
    // XHR (not fetch) so the composer can show upload progress.
    if (typeof XMLHttpRequest !== 'undefined' && !o.fetch) {
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', url('/attachments'));
        xhr.withCredentials = true;
        xhr.setRequestHeader('accept', 'application/json');
        xhr.upload.onprogress = (ev) => uo.onProgress?.({ loaded: ev.loaded, total: ev.total });
        xhr.onerror = () => reject(new ApiRequestError(0, 'network', 'Upload failed. Check the connection.'));
        xhr.onabort = () => reject(new DOMException('Upload cancelled', 'AbortError'));
        xhr.onload = () => {
          const res = new Response(xhr.responseText, { status: xhr.status, statusText: xhr.statusText });
          if (xhr.status === 401) o.onUnauthorized?.('POST /attachments');
          if (xhr.status < 200 || xhr.status >= 300) {
            errorFrom(res).then(reject, reject);
            return;
          }
          try {
            resolve(
              (parseWith(schema, JSON.parse(xhr.responseText), 'POST /attachments') as z.infer<typeof schema>)
                .attachments,
            );
          } catch (e) {
            reject(e);
          }
        };
        uo.signal?.addEventListener('abort', () => xhr.abort(), { once: true });
        xhr.send(form);
      });
    }
    return (async () => {
      const res = await doFetch(url('/attachments'), {
        method: 'POST',
        body: form,
        credentials: 'same-origin',
        signal: uo.signal,
      });
      if (res.status === 401) o.onUnauthorized?.('POST /attachments');
      if (!res.ok) throw await errorFrom(res);
      return (parseWith(schema, await res.json(), 'POST /attachments') as z.infer<typeof schema>).attachments;
    })();
  }

  async function transcribe(audio: Blob, to: { signal?: AbortSignal } = {}): Promise<Transcript> {
    const res = await doFetch(url('/speech/transcribe'), {
      method: 'POST',
      body: audio,
      credentials: 'same-origin',
      headers: { 'content-type': transcribeMime(audio.type), accept: 'application/json' },
      signal: to.signal,
    });
    if (res.status === 401) o.onUnauthorized?.('POST /speech/transcribe');
    if (!res.ok) throw await errorFrom(res);
    return parseWith(Transcript, await res.json(), 'POST /speech/transcribe') as Transcript;
  }

  async function binary(
    key: 'POST /meetings/:id/audio',
    bo: { params: Record<string, string | number>; query: Record<string, unknown>; body: Blob; signal?: AbortSignal },
  ): Promise<unknown> {
    const route = routes[key];
    const res = await doFetch(url(buildPath(route.path, bo.params) + buildQuery(bo.query)), {
      method: route.method,
      body: bo.body,
      credentials: 'same-origin',
      headers: { 'content-type': transcribeMime(bo.body.type), accept: 'application/json' },
      signal: bo.signal,
    });
    if (res.status === 401) unauthorized(key, route);
    if (!res.ok) throw await errorFrom(res);
    return parseWith(route.response, await res.json(), key);
  }

  async function extra<T>(
    route: { method: string; path: string },
    schema: z.ZodType<T>,
    eo: { body?: unknown; signal?: AbortSignal } = {},
  ): Promise<T> {
    const key = `${route.method} ${route.path}`;
    const init: RequestInit = {
      method: route.method,
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
      signal: eo.signal,
    };
    if (eo.body !== undefined) {
      init.body = JSON.stringify(eo.body);
      init.headers = { ...init.headers, 'content-type': 'application/json' };
    }
    let res: Response;
    try {
      res = await doFetch(url(route.path), init);
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') throw e;
      throw new ApiRequestError(0, 'network', 'Could not reach your box. Check the connection and try again.');
    }
    if (res.status === 401) o.onUnauthorized?.(key);
    if (!res.ok) throw await errorFrom(res);
    const text = await res.text();
    return parseWith(schema, text ? JSON.parse(text) : null, key) as T;
  }

  return {
    call: call as ApiClient['call'],
    binary: binary as ApiClient['binary'],
    extra,
    upload,
    transcribe,
    attachmentUrl: (id, variant = 'full') =>
      url(`/attachments/${encodeURIComponent(id)}${variant === 'thumb' ? '/thumb' : ''}`),
    url,
  };
}

type UnauthorizedListener = (key: string) => void;
const unauthorizedListeners = new Set<UnauthorizedListener>();

/** Subscribe to 401s from the app-wide client. */
export function onUnauthorized(fn: UnauthorizedListener): () => void {
  unauthorizedListeners.add(fn);
  return () => unauthorizedListeners.delete(fn);
}

/** Notify listeners of a 401 from an auxiliary channel (e.g. the SSE stream). */
export function notifyUnauthorized(key: string): void {
  for (const fn of [...unauthorizedListeners]) fn(key);
}

/** The app-wide client (same origin). */
export const api: ApiClient = createApiClient({
  onUnauthorized: notifyUnauthorized,
});
