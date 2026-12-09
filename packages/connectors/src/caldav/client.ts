import type { ConnectionCtx, InstallStep } from '@opentruffle/shared';
import { type DAVCalendar, DAVClient } from 'tsdav';
import { AuthError, ConnectorError, errorMessage, UserInputError } from '../imap/kit.js';
import { assertNotLoopbackOrMetadataHost, guardedDispatcher } from '../web/fetch.js';
import { DEFAULT_MAX_JSON_BYTES, MAX_ERROR_BODY_BYTES, readLimited } from '../web/http.js';

const DAV_TIMEOUT_MS = 30_000;
const MAX_DAV_RESPONSE_BYTES = DEFAULT_MAX_JSON_BYTES;

/** Validate a CalDAV/CardDAV server URL: http(s) only, rejecting loopback/link-local/metadata hosts (HI-5). */
export function assertDavUrl(raw: string, label = 'CalDAV server URL'): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new UserInputError(`"${raw}" is not a valid ${label}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new UserInputError(`${label} must use http or https`);
  }
  try {
    assertNotLoopbackOrMetadataHost(u.hostname, label);
  } catch (err) {
    throw new UserInputError(errorMessage(err));
  }
  return u.toString();
}

// ---------------------------------------------------------------------------
// CalDAV/CardDAV through tsdav 2.5.2 with Basic auth (app passwords), using the connection's
// fetch so requests are observable and mockable. 401s anywhere become AuthError.
// ---------------------------------------------------------------------------

export interface DavConfig {
  serverUrl: string;
  carddavUrl?: string | undefined;
  username: string;
  password: string;
  /** The user's addresses (to recognise their own attendee entry). */
  email?: string | undefined;
  /** Calendar names/URLs watched in the background (default: all event calendars). */
  calendars: string[];
}

const PRESETS: Record<string, string> = {
  'icloud.com': 'https://caldav.icloud.com/',
  'me.com': 'https://caldav.icloud.com/',
  'mac.com': 'https://caldav.icloud.com/',
  'fastmail.com': 'https://caldav.fastmail.com/',
  'fastmail.fm': 'https://caldav.fastmail.com/',
  'mailbox.org': 'https://dav.mailbox.org/',
  'posteo.de': 'https://posteo.de:8443/',
  'yahoo.com': 'https://caldav.calendar.yahoo.com/',
};

const CARDDAV_PRESETS: Record<string, string> = {
  'https://caldav.icloud.com/': 'https://contacts.icloud.com/',
  'https://caldav.fastmail.com/': 'https://carddav.fastmail.com/',
};

export async function loadDavConfig(conn: ConnectionCtx): Promise<DavConfig> {
  const get = async (k: string) => (await conn.secret(k))?.trim() || undefined;
  const username = await get('username');
  const password = await conn.secret('password');
  if (!username || !password) throw new AuthError('no CalDAV username/password configured; reconnect the account');
  const email = (await get('email')) ?? (username.includes('@') ? username : undefined);
  const domain = email?.split('@')[1]?.toLowerCase();
  const rawServerUrl = (await get('server_url')) ?? (domain ? PRESETS[domain] : undefined);
  if (!rawServerUrl) throw new ConnectorError('no CalDAV server URL configured; reconnect the account and enter it');
  const serverUrl = assertDavUrl(rawServerUrl, 'CalDAV server URL');
  const rawCarddavUrl = (await get('carddav_url')) ?? CARDDAV_PRESETS[rawServerUrl] ?? CARDDAV_PRESETS[serverUrl];
  const carddavUrl = rawCarddavUrl ? assertDavUrl(rawCarddavUrl, 'CardDAV server URL') : undefined;
  return {
    serverUrl,
    ...(carddavUrl ? { carddavUrl } : {}),
    username,
    password,
    ...(email ? { email } : {}),
    calendars: ((await get('calendars')) ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

export const DAV_INSTALL_STEPS: InstallStep[] = [
  {
    type: 'text',
    id: 'server_url',
    label: 'CalDAV server URL',
    placeholder: 'https://cloud.example.com/remote.php/dav',
    help: 'Leave empty for iCloud, Fastmail, mailbox.org, Posteo and Yahoo when the login is your email address. Nextcloud: https://<host>/remote.php/dav; Radicale: https://<host>/.',
    validator: '^https?://\\S+$',
    optional: true,
  },
  { type: 'text', id: 'username', label: 'Username', placeholder: 'you@example.com' },
  {
    type: 'secret',
    id: 'password',
    label: 'App password',
    help: 'iCloud and Fastmail need an app-specific password.',
  },
  { type: 'text', id: 'email', label: 'Your email address (to recognise your invitations)', optional: true },
  {
    type: 'text',
    id: 'calendars',
    label: 'Calendars to watch',
    help: 'Comma-separated calendar names; empty watches every calendar.',
    optional: true,
  },
  {
    type: 'text',
    id: 'carddav_url',
    label: 'CardDAV server URL (contacts)',
    help: 'Only if contacts live on a different server than calendars.',
    validator: '^https?://\\S+$',
    optional: true,
  },
  {
    type: 'welcome',
    markdown:
      "Your calendars are connected. I'll watch the next two weeks for new, moved and cancelled events and can create and update events for you.",
  },
];

export interface CalendarInfo {
  url: string;
  name: string;
  ctag?: string | undefined;
  syncToken?: string | undefined;
  timeZone?: string | undefined;
  color?: string | undefined;
  raw: DAVCalendar;
}

export interface CalObject {
  url: string;
  etag?: string | undefined;
  data: string;
}

export interface VCardObject {
  url: string;
  data: string;
}

/** What the CalDAV tools and cycle need (tests inject fakes). */
export interface DavStore {
  calendars(): Promise<CalendarInfo[]>;
  objects(cal: CalendarInfo, range?: { start: number; end: number }): Promise<CalObject[]>;
  object(cal: CalendarInfo, url: string): Promise<CalObject | null>;
  create(cal: CalendarInfo, filename: string, ics: string): Promise<{ url: string; etag?: string | undefined }>;
  update(obj: CalObject, ics: string): Promise<void>;
  remove(obj: CalObject): Promise<void>;
  vcards(): Promise<VCardObject[]>;
}

const nameOf = (c: DAVCalendar) =>
  typeof c.displayName === 'string' && c.displayName.trim()
    ? c.displayName.trim()
    : decodeURIComponent(c.url.replace(/\/+$/, '').split('/').at(-1) ?? c.url);

function vtimezoneId(tz: string | undefined): string | undefined {
  if (!tz) return undefined;
  const m = /TZID:([^\r\n]+)/.exec(tz);
  return m?.[1]?.trim();
}

/**
 * A fetch wrapper that tracks 401s, enforces `redirect: 'error'`, adds a default timeout,
 * guards DNS rebinding (allowing LAN private nets), and bounds response text reads (HI-1, HI-5).
 */
function trackingFetch(base: typeof fetch) {
  const state = { unauthorized: false };
  const dispatcher = guardedDispatcher({ allowPrivateNetworks: true });
  const f: typeof fetch = async (input, init) => {
    const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    assertDavUrl(reqUrl, 'CalDAV request URL');
    const callerSignal = init?.signal ?? undefined;
    const ac = new AbortController();
    const onAbort = () => ac.abort(callerSignal?.reason);
    if (callerSignal?.aborted) ac.abort(callerSignal.reason);
    else callerSignal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      const e = new Error(`CalDAV request timed out after ${DAV_TIMEOUT_MS} ms`);
      e.name = 'TimeoutError';
      ac.abort(e);
    }, DAV_TIMEOUT_MS);
    timer.unref?.();
    let r: Response;
    try {
      r = await base(input, {
        ...init,
        redirect: 'error',
        signal: ac.signal,
        ...({ dispatcher } as Record<string, unknown>),
      });
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onAbort);
    }
    if (r.status === 401) state.unauthorized = true;
    const rawText = r.text.bind(r);
    Object.defineProperty(r, 'text', {
      configurable: true,
      value: async () => {
        if (!r.body) {
          const t = await rawText();
          if (Buffer.byteLength(t, 'utf8') > MAX_DAV_RESPONSE_BYTES) {
            throw new ConnectorError('CalDAV response exceeded size limit');
          }
          return t;
        }
        const { text, truncated } = await readLimited(r, MAX_DAV_RESPONSE_BYTES);
        if (truncated) throw new ConnectorError('CalDAV response exceeded size limit');
        return text;
      },
    });
    return r;
  };
  return { f, state };
}

async function checked(res: Response, what: string): Promise<Response> {
  if (res.ok) return res;
  if (res.status === 401) {
    await res.body?.cancel().catch(() => undefined);
    throw new AuthError(`${what}: the server rejected the login`, { status: 401 });
  }
  if (res.status === 412) {
    await res.body?.cancel().catch(() => undefined);
    throw new ConnectorError(`${what}: the event changed on the server meanwhile; read it again and retry`, {
      status: 412,
      code: 'conflict',
    });
  }
  if (res.status === 404) {
    await res.body?.cancel().catch(() => undefined);
    throw new ConnectorError(`${what}: not found`, { status: 404, code: 'not_found' });
  }
  const body = await readLimited(res, MAX_ERROR_BODY_BYTES)
    .then((r) => r.text)
    .catch(() => '');
  throw new ConnectorError(`${what}: ${res.status} ${res.statusText}${body ? ` ${body.slice(0, 200)}` : ''}`, {
    status: res.status,
    retryable: res.status >= 500,
  });
}

export async function openDav(cfg: DavConfig, fetchFn: typeof fetch): Promise<DavStore> {
  const safeServerUrl = assertDavUrl(cfg.serverUrl, 'CalDAV server URL');
  const safeCarddavUrl = cfg.carddavUrl ? assertDavUrl(cfg.carddavUrl, 'CardDAV server URL') : undefined;
  const { f, state } = trackingFetch(fetchFn);
  const wrap = async <T>(what: string, fn: () => Promise<T>): Promise<T> => {
    try {
      const r = await fn();
      if (state.unauthorized) throw new AuthError(`${what}: the server rejected the login`, { status: 401 });
      return r;
    } catch (err) {
      if (err instanceof ConnectorError) throw err;
      if (state.unauthorized || /\b401\b|unauthori[sz]ed|invalid credentials/i.test(errorMessage(err))) {
        throw new AuthError(`${what}: the server rejected the login`, { status: 401 });
      }
      // tsdav reports failed requests as "... failed: 404 Not Found".
      const msg = errorMessage(err);
      const status = Number(/\b([45]\d\d)\b/.exec(msg)?.[1]) || undefined;
      throw new ConnectorError(`${what}: ${msg}`, {
        ...(status ? { status } : {}),
        retryable: !status || status >= 500,
      });
    }
  };
  const login = async (serverUrl: string, accountType: 'caldav' | 'carddav') => {
    const client = new DAVClient({
      serverUrl,
      credentials: { username: cfg.username, password: cfg.password },
      authMethod: 'Basic',
      defaultAccountType: accountType,
      fetch: f,
    });
    await wrap(`signing in to ${new URL(serverUrl).host}`, () => client.login());
    return client;
  };
  const cal = await login(safeServerUrl, 'caldav');
  let card: DAVClient | undefined;

  return {
    async calendars() {
      const list = await wrap('listing calendars', () => cal.fetchCalendars());
      return list
        .filter((c) => !c.components?.length || c.components.includes('VEVENT'))
        .map((c) => ({
          url: c.url,
          name: nameOf(c),
          ...(c.ctag ? { ctag: c.ctag } : {}),
          ...(c.syncToken ? { syncToken: c.syncToken } : {}),
          ...(vtimezoneId(c.timezone) ? { timeZone: vtimezoneId(c.timezone) } : {}),
          ...(c.calendarColor ? { color: c.calendarColor } : {}),
          raw: c,
        }));
    },
    async objects(c, range) {
      const objs = await wrap(`reading ${c.name}`, () =>
        cal.fetchCalendarObjects({
          calendar: c.raw,
          ...(range
            ? { timeRange: { start: new Date(range.start).toISOString(), end: new Date(range.end).toISOString() } }
            : {}),
        }),
      );
      return objs
        .filter((o) => typeof o.data === 'string' && o.data.includes('BEGIN:VCALENDAR'))
        .map((o) => ({ url: o.url, etag: o.etag, data: o.data as string }));
    },
    async object(c, url) {
      let objs: Awaited<ReturnType<DAVClient['fetchCalendarObjects']>>;
      try {
        objs = await wrap(`reading ${url}`, () => cal.fetchCalendarObjects({ calendar: c.raw, objectUrls: [url] }));
      } catch (err) {
        // Some servers (Radicale) fail the whole multiget with 404 when the object is gone.
        if (err instanceof ConnectorError && !err.auth && err.status === 404) return null;
        throw err;
      }
      const o = objs.find((x) => typeof x.data === 'string' && x.data.includes('BEGIN:VCALENDAR'));
      return o ? { url: o.url, etag: o.etag, data: o.data as string } : null;
    },
    async create(c, filename, ics) {
      const res = await wrap('creating the event', () =>
        cal.createCalendarObject({ calendar: c.raw, iCalString: ics, filename }),
      );
      await checked(res, 'creating the event');
      const url = new URL(filename, c.url.endsWith('/') ? c.url : `${c.url}/`).toString();
      return { url, etag: res.headers.get('etag') ?? undefined };
    },
    async update(obj, ics) {
      const res = await wrap('updating the event', () =>
        cal.updateCalendarObject({
          calendarObject: { url: obj.url, data: ics, ...(obj.etag ? { etag: obj.etag } : {}) },
        }),
      );
      await checked(res, 'updating the event');
    },
    async remove(obj) {
      const res = await wrap('deleting the event', () =>
        cal.deleteCalendarObject({ calendarObject: { url: obj.url, ...(obj.etag ? { etag: obj.etag } : {}) } }),
      );
      await checked(res, 'deleting the event');
    },
    async vcards() {
      card ??= await login(safeCarddavUrl ?? safeServerUrl, 'carddav');
      const books = await wrap('listing address books', () => card!.fetchAddressBooks());
      const out: VCardObject[] = [];
      for (const b of books) {
        const cards = await wrap(`reading ${nameOf(b)}`, () => card!.fetchVCards({ addressBook: b }));
        for (const v of cards) if (typeof v.data === 'string') out.push({ url: v.url, data: v.data });
      }
      return out;
    },
  };
}
