import {
  type BrowserDriver,
  BrowserError,
  type BrowserErrorCode,
  cancelled,
  checkProfile,
  MAX_SCREENSHOT_BYTES,
  type PageInfo,
  type ProfileStatus,
  type Snapshot,
} from './driver.js';

// ---------------------------------------------------------------------------
// BrowserDriver for core: talks to the ot-browser container's control server
// (config.engines.browser_url, default http://127.0.0.1:7305) with the shared control token.
// ---------------------------------------------------------------------------

export interface HttpDriverOptions {
  baseUrl: string;
  /** Control token, read lazily (the container may create it after core starts). */
  token: () => string;
  fetch?: typeof fetch;
  /**
   * Per-request timeout (default 90 s). The container gives each operation 75 s once it starts,
   * so a timeout here means it was queued behind other commands; the request is then closed,
   * which cancels the queued command instead of letting it run after core gave up.
   */
  timeoutMs?: number;
}

const CODES = new Set<BrowserErrorCode>([
  'invalid_profile',
  'invalid_ref',
  'invalid_url',
  'invalid_request',
  'stale_ref',
  'not_found',
  'covered',
  'timeout',
  'unauthorized',
  'forbidden',
  'cancelled',
  'unavailable',
  'failed',
]);

/** Maximum JSON response size from the control server (accommodates a 12 MiB base64 PNG + metadata). */
const MAX_RESPONSE_BYTES = Math.ceil((MAX_SCREENSHOT_BYTES * 4) / 3) + 1024 * 1024;

async function readLimitedText(res: Response, maxBytes: number): Promise<string> {
  const lenHeader = res.headers.get('content-length');
  if (lenHeader && Number(lenHeader) > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new BrowserError(
      'failed',
      `browser service response exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit`,
    );
  }
  if (!res.body) return '';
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
        throw new BrowserError(
          'failed',
          `browser service response exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

export function createHttpDriver(o: HttpDriverOptions): BrowserDriver {
  const doFetch = o.fetch ?? globalThis.fetch;
  const base = o.baseUrl.replace(/\/+$/, '');
  const timeoutMs = o.timeoutMs ?? 90_000;

  const call = async <T>(method: 'GET' | 'POST', path: string, body?: unknown, signal?: AbortSignal): Promise<T> => {
    if (signal?.aborted) throw cancelled();
    const deadline = AbortSignal.timeout(timeoutMs);
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${o.token()}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
    } catch (err) {
      const e = err as Error;
      if (signal?.aborted) throw cancelled();
      if (e.name === 'TimeoutError' || deadline.aborted) {
        throw new BrowserError('timeout', 'the browser did not answer in time');
      }
      if (e instanceof BrowserError) throw e;
      throw new BrowserError('unavailable', `the browser service is not reachable (${e.message})`);
    }
    let json: unknown = null;
    try {
      const text = await readLimitedText(res, MAX_RESPONSE_BYTES);
      json = text ? JSON.parse(text) : null;
    } catch (err) {
      if (err instanceof BrowserError) throw err;
      if (signal?.aborted) throw cancelled();
      if (deadline.aborted) throw new BrowserError('timeout', 'the browser did not answer in time');
      json = null;
    }
    if (!res.ok) {
      const err = (json as { error?: { code?: string; message?: string } } | null)?.error;
      const code = err?.code && CODES.has(err.code as BrowserErrorCode) ? (err.code as BrowserErrorCode) : 'failed';
      throw new BrowserError(code, err?.message ?? `browser service answered ${res.status}`);
    }
    return json as T;
  };
  const p = (profile: string, action: string) => `/profiles/${encodeURIComponent(checkProfile(profile))}/${action}`;

  return {
    open: async (profile, url, oo = {}) => call<PageInfo>('POST', p(profile, 'open'), { url }, oo.signal),
    snapshot: async (profile, so = {}) =>
      call<Snapshot>('POST', p(profile, 'snapshot'), { interactive: so.interactive === true }, so.signal),
    click: async (profile, ref, co = {}) => call<PageInfo>('POST', p(profile, 'click'), { ref }, co.signal),
    type: async (profile, ref, text, to = {}) =>
      call<PageInfo>(
        'POST',
        p(profile, 'type'),
        {
          ref,
          text,
          submit: to.submit === true,
          ...(to.allowedOrigins ? { allowed_origins: to.allowedOrigins } : {}),
        },
        to.signal,
      ),
    select: async (profile, ref, value, so = {}) =>
      call<PageInfo & { selected: string[] }>('POST', p(profile, 'select'), { ref, value }, so.signal),
    async screenshot(profile, so = {}) {
      const r = await call<PageInfo & { png_base64: string }>(
        'POST',
        p(profile, 'screenshot'),
        { full_page: so.fullPage === true },
        so.signal,
      );
      if (typeof r.png_base64 !== 'string' || r.png_base64.length > Math.ceil((MAX_SCREENSHOT_BYTES * 4) / 3) + 4) {
        throw new BrowserError(
          'failed',
          `screenshot exceeds ${Math.round(MAX_SCREENSHOT_BYTES / (1024 * 1024))} MiB limit`,
        );
      }
      const png = Buffer.from(r.png_base64, 'base64');
      if (png.length > MAX_SCREENSHOT_BYTES) {
        throw new BrowserError(
          'failed',
          `screenshot exceeds ${Math.round(MAX_SCREENSHOT_BYTES / (1024 * 1024))} MiB limit`,
        );
      }
      return { url: r.url, title: r.title, png };
    },
    async close(profile) {
      if (profile === undefined) await call('POST', '/close-all', {});
      else await call('POST', p(profile, 'close'), {});
    },
    login: async (profile, url) => call<PageInfo>('POST', p(profile, 'login'), url ? { url } : {}),
    async finishLogin(profile) {
      await call('POST', p(profile, 'login-finish'), {});
    },
    status: async (profile) => call<ProfileStatus>('GET', p(profile, 'status')),
    sessions: async () => (await call<{ sessions: string[] }>('GET', '/health')).sessions,
  };
}
