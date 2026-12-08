import {
  type BrowserDriver,
  BrowserError,
  type BrowserErrorCode,
  checkProfile,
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
  /** Per-request timeout (default 90 s: covers a slow page load plus snapshot). */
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
  'unavailable',
  'failed',
]);

export function createHttpDriver(o: HttpDriverOptions): BrowserDriver {
  const doFetch = o.fetch ?? globalThis.fetch;
  const base = o.baseUrl.replace(/\/+$/, '');
  const timeoutMs = o.timeoutMs ?? 90_000;

  const call = async <T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> => {
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${o.token()}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const e = err as Error;
      if (e.name === 'TimeoutError') throw new BrowserError('timeout', 'the browser did not answer in time');
      if (e instanceof BrowserError) throw e;
      throw new BrowserError('unavailable', `the browser service is not reachable (${e.message})`);
    }
    let json: unknown = null;
    try {
      json = await res.json();
    } catch {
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
    open: async (profile, url) => call<PageInfo>('POST', p(profile, 'open'), { url }),
    snapshot: async (profile, so = {}) =>
      call<Snapshot>('POST', p(profile, 'snapshot'), { interactive: so.interactive === true }),
    click: async (profile, ref) => call<PageInfo>('POST', p(profile, 'click'), { ref }),
    type: async (profile, ref, text, to = {}) =>
      call<PageInfo>('POST', p(profile, 'type'), { ref, text, submit: to.submit === true }),
    select: async (profile, ref, value) =>
      call<PageInfo & { selected: string[] }>('POST', p(profile, 'select'), { ref, value }),
    async screenshot(profile, so = {}) {
      const r = await call<PageInfo & { png_base64: string }>('POST', p(profile, 'screenshot'), {
        full_page: so.fullPage === true,
      });
      return { url: r.url, title: r.title, png: Buffer.from(r.png_base64, 'base64') };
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
