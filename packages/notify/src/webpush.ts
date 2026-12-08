import { createHash } from 'node:crypto';
import type { DeclarativePushPayload, Device, PushSubscriptionJSON, SqlDb, Urgency, Vault } from '@opentruffle/shared';
import { generateRequestDetails, generateVAPIDKeys } from 'web-push';
import { type ChannelResult, classifyHttpStatus, mapUrgency, parseRetryAfter } from './policy.js';

/**
 * Web Push (§3.5): VAPID keys (vault, generated on first use), subscriptions on `devices`, the
 * Declarative Web Push payload (iOS 18.4+ shows it without a service worker; elsewhere our SW's
 * `push` handler reads the same JSON — see `classicNotification`), and delivery through
 * `web-push` 4.0.0's RFC 8291 (aes128gcm) encryption + RFC 8292 VAPID headers over `fetch`.
 */

export const VAPID_VAULT_REF = 'notify.vapid';
/** Row name in `notify_keys` used when no vault is wired (dev / tests). */
const VAPID_DB_KEY = 'vapid';

export interface VapidKeys {
  /** Uncompressed P-256 public key, base64url (what `PushManager.subscribe` takes as applicationServerKey). */
  publicKey: string;
  /** P-256 private scalar, base64url. */
  privateKey: string;
  /** `mailto:` or `https:` contact for the push service operator (RFC 8292 `sub`). */
  subject: string;
}

export interface VapidStore {
  db: SqlDb;
  vault?: Vault | undefined;
  now(): number;
  subject: string;
  warn?(msg: string): void;
}

const isKeyPair = (v: unknown): v is { public_key: string; private_key: string } =>
  !!v &&
  typeof (v as Record<string, unknown>).public_key === 'string' &&
  typeof (v as Record<string, unknown>).private_key === 'string';

/**
 * Load the VAPID key pair, generating and storing it on first use. Keys live in the vault
 * (`notify.vapid`); without a vault (dev, tests) they are kept in the `notify_keys` table.
 * Rotating the keys invalidates every existing subscription, so they are never regenerated.
 */
export async function loadOrCreateVapidKeys(s: VapidStore): Promise<VapidKeys> {
  if (s.vault) {
    const stored = await s.vault.get(VAPID_VAULT_REF);
    if (isKeyPair(stored)) return { publicKey: stored.public_key, privateKey: stored.private_key, subject: s.subject };
    // Migrate keys created before a vault was wired, so existing subscriptions keep working.
    const legacy = readDbKeys(s.db);
    const keys = legacy ?? generateVAPIDKeys();
    await s.vault.put(VAPID_VAULT_REF, { public_key: keys.publicKey, private_key: keys.privateKey });
    if (legacy) s.db.prepare('DELETE FROM notify_keys WHERE name = ?').run(VAPID_DB_KEY);
    return { ...keys, subject: s.subject };
  }
  const existing = readDbKeys(s.db);
  if (existing) return { ...existing, subject: s.subject };
  s.warn?.('no vault wired: storing VAPID keys in the database');
  const keys = generateVAPIDKeys();
  s.db
    .prepare('INSERT INTO notify_keys(name, value, created_at) VALUES (?, ?, ?) ON CONFLICT(name) DO NOTHING')
    .run(VAPID_DB_KEY, JSON.stringify({ public_key: keys.publicKey, private_key: keys.privateKey }), s.now());
  // Another process may have won the insert race; the stored row is authoritative.
  return { ...(readDbKeys(s.db) ?? keys), subject: s.subject };
}

const vapidCache = new WeakMap<object, Promise<{ publicKey: string; privateKey: string }>>();

/**
 * `loadOrCreateVapidKeys`, memoised per vault (or per database without one) so concurrent first
 * uses — the subscribe route and the notifier — can never generate two different key pairs.
 */
export async function cachedVapidKeys(s: VapidStore): Promise<VapidKeys> {
  const cacheKey: object = s.vault ?? s.db;
  let pending = vapidCache.get(cacheKey);
  if (!pending) {
    pending = loadOrCreateVapidKeys(s).then(({ publicKey, privateKey }) => ({ publicKey, privateKey }));
    vapidCache.set(cacheKey, pending);
    pending.catch(() => vapidCache.delete(cacheKey));
  }
  return { ...(await pending), subject: s.subject };
}

function readDbKeys(db: SqlDb): { publicKey: string; privateKey: string } | null {
  const row = db.prepare<{ value: string }>('SELECT value FROM notify_keys WHERE name = ?').get(VAPID_DB_KEY);
  if (!row) return null;
  try {
    const v: unknown = JSON.parse(row.value);
    return isKeyPair(v) ? { publicKey: v.public_key, privateKey: v.private_key } : null;
  } catch {
    return null;
  }
}

/** RFC 8292 `sub`: the public https URL when there is one, else a mailto on the box's LAN name. */
export function vapidSubject(publicUrl: string | undefined, lanHostname: string): string {
  if (publicUrl?.startsWith('https://')) return new URL(publicUrl).origin;
  return `mailto:admin@${lanHostname}`;
}

// ---------------------------------------------------------------------------
// Subscriptions (the push_* columns of `devices`, §3.3)
// ---------------------------------------------------------------------------

export interface DeviceRow {
  id: string;
  name: string;
  user_agent: string | null;
  push_endpoint: string | null;
  push_p256dh: string | null;
  push_auth: string | null;
  notify: number;
  created_at: number;
  last_seen_at: number | null;
}

export interface PushTarget {
  deviceId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

export class SubscriptionError extends Error {
  override name = 'SubscriptionError';
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const MAX_HTTP_ERROR_BYTES = 16 * 1024;

function isPrivateOrLocalHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host === '::' ||
    host.endsWith('.local') ||
    host.endsWith('.lan') ||
    host.endsWith('.home.arpa') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  return /^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host) || /^::ffff:/i.test(host);
}

/** Read at most `maxBytes` UTF-8 text from a Response body, cancelling the remainder. */
export async function readBoundedText(res: Response, maxBytes = MAX_HTTP_ERROR_BYTES): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const take = Math.min(value.byteLength, maxBytes - total);
      if (take > 0) {
        chunks.push(take === value.byteLength ? value : value.subarray(0, take));
        total += take;
      }
      if (total >= maxBytes) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } catch {
    // ignore stream errors during error-body read
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

const b64urlBytes = (s: string): Buffer | null => {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(s)) return null;
  return Buffer.from(s.replace(/=+$/, ''), 'base64url');
};

export interface PushEndpointPolicy {
  /** Allow `http://127.0.0.1` / `localhost` push services (only in dev/test mode). */
  allowLocalHttp?: boolean;
}

/** Validate a push endpoint URL against SSRF rules. Throws `SubscriptionError` on rejection. */
export function validatePushEndpoint(endpoint: string, policy: PushEndpointPolicy = {}): URL {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new SubscriptionError('endpoint is not a URL');
  }
  if (url.username || url.password) {
    throw new SubscriptionError('endpoint must not include credentials');
  }
  const allowLocal = policy.allowLocalHttp === true;
  if (url.protocol === 'http:') {
    if (!allowLocal || !LOOPBACK.has(url.hostname.toLowerCase())) {
      throw new SubscriptionError('endpoint must use https');
    }
  } else if (url.protocol === 'https:') {
    if (!allowLocal && isPrivateOrLocalHost(url.hostname)) {
      throw new SubscriptionError('endpoint host must be a public push service');
    }
  } else {
    throw new SubscriptionError('endpoint must use https');
  }
  return url;
}

/**
 * Validate a browser PushSubscription: a public https endpoint (http loopback only when
 * `allowLocalHttp` is explicitly enabled in dev/test), a 65-byte uncompressed P-256 `p256dh`
 * and a 16-byte `auth` secret. Standard base64 (`+/`) is normalised to base64url.
 */
export function normaliseSubscription(
  sub: PushSubscriptionJSON,
  policy: PushEndpointPolicy = {},
): PushTarget & { deviceId: '' } {
  const url = validatePushEndpoint(sub.endpoint, policy);
  const toUrlSafe = (s: string) => s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const p256dh = toUrlSafe(sub.keys.p256dh);
  const auth = toUrlSafe(sub.keys.auth);
  const pub = b64urlBytes(p256dh);
  if (pub?.length !== 65 || pub[0] !== 0x04) {
    throw new SubscriptionError('keys.p256dh must be an uncompressed P-256 public key');
  }
  const secret = b64urlBytes(auth);
  if (secret?.length !== 16) throw new SubscriptionError('keys.auth must be 16 bytes');
  return { deviceId: '', endpoint: url.toString(), p256dh, auth };
}

export function getDevice(db: SqlDb, id: string): DeviceRow | undefined {
  return db.prepare<DeviceRow>('SELECT * FROM devices WHERE id = ?').get(id);
}

/** Store a device's subscription. The same endpoint on another device row is cleared (re-registration). */
export function savePushSubscription(
  db: SqlDb,
  deviceId: string,
  sub: PushSubscriptionJSON,
  policy: PushEndpointPolicy = {},
): DeviceRow | undefined {
  const t = normaliseSubscription(sub, policy);
  return db.transaction(() => {
    if (!getDevice(db, deviceId)) return undefined;
    db.prepare(
      'UPDATE devices SET push_endpoint = NULL, push_p256dh = NULL, push_auth = NULL WHERE push_endpoint = ? AND id <> ?',
    ).run(t.endpoint, deviceId);
    db.prepare('UPDATE devices SET push_endpoint = ?, push_p256dh = ?, push_auth = ? WHERE id = ?').run(
      t.endpoint,
      t.p256dh,
      t.auth,
      deviceId,
    );
    return getDevice(db, deviceId);
  })();
}

/** Remove a subscription the push service reported gone (404/410); only if it is still the stored one. */
export function clearPushSubscription(db: SqlDb, deviceId: string, endpoint: string): boolean {
  return (
    db
      .prepare(
        'UPDATE devices SET push_endpoint = NULL, push_p256dh = NULL, push_auth = NULL WHERE id = ? AND push_endpoint = ?',
      )
      .run(deviceId, endpoint).changes > 0
  );
}

/** Devices with notifications on and a complete subscription. */
export function pushTargets(db: SqlDb): PushTarget[] {
  return db
    .prepare<{ id: string; push_endpoint: string; push_p256dh: string; push_auth: string }>(
      `SELECT id, push_endpoint, push_p256dh, push_auth FROM devices
       WHERE notify = 1 AND push_endpoint IS NOT NULL AND push_p256dh IS NOT NULL AND push_auth IS NOT NULL
       ORDER BY created_at, id`,
    )
    .all()
    .map((r) => ({ deviceId: r.id, endpoint: r.push_endpoint, p256dh: r.push_p256dh, auth: r.push_auth }));
}

/** API shape of a device (`shared/system.ts` Device). */
export function toDevice(row: DeviceRow): Device {
  return {
    id: row.id,
    name: row.name,
    user_agent: row.user_agent,
    has_push: row.push_endpoint !== null && row.push_p256dh !== null && row.push_auth !== null,
    notify: row.notify === 1,
    created_at: row.created_at,
    last_seen_at: row.last_seen_at,
  };
}

// ---------------------------------------------------------------------------
// Payload
// ---------------------------------------------------------------------------

/**
 * Plaintext budget for one aes128gcm record: 4096 − 86 (header with a 65-byte key id) − 16 (tag)
 * − 1 (padding delimiter) = 3993 bytes. We keep a margin.
 */
export const MAX_PUSH_PLAINTEXT = 3800;

/** Same-origin absolute URL for a notification link (`/convo?node=1` → `https://box.ts.net/convo?node=1`). */
export function resolveLink(link: string | undefined, baseUrl: string): string {
  const base = new URL('/', baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
  if (!link) return base.toString();
  const safePath = appPath(link, base.toString());
  return safePath ? new URL(safePath, base).toString() : base.toString();
}

/**
 * A link from an untrusted source (the `notify_user` tool) reduced to a path inside the app, or
 * null when it would leave the app. Accepted: a root-relative path (`/convo?node=1`, but not the
 * protocol-relative `//host` or `/\host`), or an absolute URL on the app's own origin. The
 * result is resolved against `baseUrl` and must keep its origin, which also catches tricks the
 * URL parser normalises (tabs, newlines, backslashes).
 */
export function appPath(link: string, baseUrl: string): string | null {
  const s = link.trim();
  let base: URL;
  let u: URL;
  try {
    base = new URL(baseUrl);
    u = new URL(s, base);
  } catch {
    return null;
  }
  const rootRelative = s.startsWith('/') && !s.startsWith('//') && !s.startsWith('/\\');
  const absolute = /^https?:\/\//i.test(s);
  if (!rootRelative && !absolute) return null;
  if (u.origin !== base.origin) return null;
  return `${u.pathname}${u.search}${u.hash}`;
}

export interface PayloadInput {
  title: string;
  body: string;
  link?: string | undefined;
  tag?: string | undefined;
  badge?: number | undefined;
  /** Delivered without sound/vibration. */
  silent?: boolean | undefined;
}

const bytes = (s: string) => Buffer.byteLength(s, 'utf8');

/** Truncate to at most `max` UTF-8 bytes on a code point boundary, ending with an ellipsis. */
export function truncateUtf8(s: string, max: number): string {
  if (max <= 0) return '';
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= max) return s;
  if (max < 3) return '';
  const ellipsis = '…'; // 3 bytes
  let cut = Math.max(0, max - 3);
  // Back off to the start of a code point (continuation bytes are 0b10xxxxxx).
  while (cut > 0 && ((buf[cut] ?? 0) & 0xc0) === 0x80) cut--;
  return buf.subarray(0, cut).toString('utf8') + ellipsis;
}

/** The Declarative Web Push message (§3.5), shrunk to fit one push record. */
export function buildDeclarativePayload(n: PayloadInput, baseUrl: string): DeclarativePushPayload {
  const safeTag = n.tag ? truncateUtf8(n.tag, 128) : undefined;
  const payload: DeclarativePushPayload = {
    web_push: 8030,
    notification: {
      title: n.title,
      ...(n.body ? { body: n.body } : {}),
      navigate: resolveLink(n.link, baseUrl),
      ...(safeTag ? { tag: safeTag } : {}),
      ...(n.silent ? { silent: true } : {}),
    },
    ...(n.badge !== undefined ? { app_badge: String(n.badge) } : {}),
  };
  const size = () => bytes(JSON.stringify(payload));
  // JSON escaping can make the encoded text longer than the raw text, so shrink iteratively.
  let bodyBudget = bytes(n.body);
  while (size() > MAX_PUSH_PLAINTEXT && payload.notification.body && bodyBudget > 0) {
    bodyBudget = Math.max(0, bodyBudget - (size() - MAX_PUSH_PLAINTEXT) - 8);
    payload.notification.body = truncateUtf8(n.body, bodyBudget);
  }
  let titleBudget = bytes(n.title);
  while (size() > MAX_PUSH_PLAINTEXT && titleBudget > 32) {
    titleBudget = Math.max(32, titleBudget - (size() - MAX_PUSH_PLAINTEXT) - 8);
    payload.notification.title = truncateUtf8(n.title, titleBudget);
  }
  if (size() > MAX_PUSH_PLAINTEXT && payload.notification.tag) delete payload.notification.tag;
  if (size() > MAX_PUSH_PLAINTEXT) payload.notification.navigate = resolveLink(undefined, baseUrl);
  return payload;
}

/** What a classic (non-declarative) service worker passes to `showNotification` and the Badge API. */
export interface ClassicNotification {
  title: string;
  options: { body?: string; tag?: string; silent?: boolean; data: { navigate: string } };
  badge: number | null;
}

/**
 * Classic fallback: browsers without Declarative Web Push deliver the same JSON to the service
 * worker's `push` event, which renders it with `registration.showNotification(title, options)`,
 * opens `data.navigate` on `notificationclick`, and sets the app badge. Also accepts a plain
 * `{title, body, navigate|url, tag}` object so older payloads keep rendering.
 */
export function classicNotification(raw: unknown): ClassicNotification | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const n = (
    r.web_push === 8030 && r.notification && typeof r.notification === 'object' ? r.notification : r
  ) as Record<string, unknown>;
  if (typeof n.title !== 'string' || !n.title) return null;
  const navigate = typeof n.navigate === 'string' ? n.navigate : typeof n.url === 'string' ? n.url : '/';
  const badgeRaw = r.app_badge ?? r.badge;
  const badge = badgeRaw === undefined || badgeRaw === null ? null : Number(badgeRaw);
  return {
    title: n.title,
    options: {
      ...(typeof n.body === 'string' ? { body: n.body } : {}),
      ...(typeof n.tag === 'string' ? { tag: n.tag } : {}),
      ...(n.silent === true ? { silent: true } : {}),
      data: { navigate },
    },
    badge: badge !== null && Number.isInteger(badge) && badge >= 0 ? badge : null,
  };
}

/** RFC 8030 `Topic` (≤ 32 base64url chars): pending messages with the same topic replace each other. */
export function pushTopic(tag: string): string {
  return createHash('sha256').update(tag).digest('base64url').slice(0, 32);
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

export interface SendPushOptions {
  vapid: VapidKeys;
  urgency: Urgency;
  tag?: string | undefined;
  fetch: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  allowLocalHttp?: boolean;
}

/** Encrypt and POST one message to a push service. Never throws. */
export async function sendWebPush(
  target: PushTarget,
  payload: DeclarativePushPayload,
  o: SendPushOptions,
): Promise<ChannelResult> {
  try {
    validatePushEndpoint(target.endpoint, { allowLocalHttp: o.allowLocalHttp === true });
  } catch (err) {
    return { ok: false, transient: false, error: `rejected push endpoint: ${(err as Error).message}` };
  }
  const u = mapUrgency(o.urgency);
  let details: ReturnType<typeof generateRequestDetails>;
  try {
    details = generateRequestDetails(
      { endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } },
      JSON.stringify(payload),
      {
        vapidDetails: { subject: o.vapid.subject, publicKey: o.vapid.publicKey, privateKey: o.vapid.privateKey },
        TTL: u.ttlSeconds,
        urgency: u.webPush,
        contentEncoding: 'aes128gcm',
        ...(o.tag ? { topic: pushTopic(o.tag) } : {}),
      },
    );
  } catch (err) {
    return { ok: false, transient: false, error: `cannot build push request: ${(err as Error).message}` };
  }
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(details.headers ?? {})) {
    if (v !== undefined && v !== null) headers[k] = String(v);
  }
  let res: Response;
  try {
    res = await o.fetch(details.endpoint, {
      method: details.method,
      headers,
      redirect: 'error',
      ...(details.body ? { body: new Uint8Array(details.body) } : {}),
      signal: AbortSignal.timeout(o.timeoutMs ?? 15_000),
    });
  } catch (err) {
    return { ok: false, transient: true, error: `push request failed: ${(err as Error).message}` };
  }
  const kind = classifyHttpStatus(res.status);
  if (kind === 'ok') {
    await res.body?.cancel().catch(() => {});
    return { ok: true, status: res.status };
  }
  const text = await readBoundedText(res);
  const error = `push service answered ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`;
  if (kind === 'gone') return { ok: false, transient: false, gone: true, error, status: res.status };
  const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'), (o.now ?? Date.now)());
  return {
    ok: false,
    transient: kind === 'transient',
    error,
    status: res.status,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}
