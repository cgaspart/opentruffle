import { createHash, randomBytes } from 'node:crypto';
import { newId } from '@opentruffle/kernel';
import { type Clock, type Device, SESSION_COOKIE_NAME, type SessionInfo, type SqlDb } from '@opentruffle/shared';

export const SESSION_COOKIE = SESSION_COOKIE_NAME;
/** Sessions live 30 days and slide forward with use (refreshed once less than half remains). */
export const SESSION_TTL_MS = 30 * 24 * 3600_000;
/** `devices.last_seen_at` / `sessions.last_seen_at` are written at most this often per session. */
const TOUCH_EVERY_MS = 60_000;
/**
 * Actions that mint account-recovery credentials (recovery codes, a new passkey) need a session
 * signed in this recently: a stolen or unlocked device holding an old cookie cannot use them to
 * take the account over. The PWA re-authenticates (passphrase or passkey) to get a fresh session.
 */
export const RECENT_SIGN_IN_MS = 10 * 60_000;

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

export function toDevice(row: DeviceRow, currentId?: string | null): Device {
  return {
    id: row.id,
    name: row.name,
    user_agent: row.user_agent,
    has_push: row.push_endpoint !== null && row.push_p256dh !== null && row.push_auth !== null,
    notify: row.notify === 1,
    ...(currentId !== undefined ? { current: row.id === currentId } : {}),
    created_at: row.created_at,
    last_seen_at: row.last_seen_at,
  };
}

export interface ResolvedSession {
  id: string;
  deviceId: string;
  expiresAt: number;
  /** When the owner signed in (passphrase, passkey or recovery code); never slides. */
  createdAt: number;
  /** Set when the session was extended and the cookie must be re-issued. */
  refreshed: boolean;
}

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

/** Cookie sessions bound to a device (§3.3 sessions, devices). Only the token's sha256 is stored. */
export class SessionStore {
  private readonly lastTouch = new Map<string, number>();

  constructor(
    private readonly db: SqlDb,
    private readonly clock: Clock,
    private readonly ttlMs: number = SESSION_TTL_MS,
  ) {}

  createDevice(name: string, userAgent: string | null): DeviceRow {
    const now = this.clock.now();
    const id = newId();
    this.db
      .prepare('INSERT INTO devices(id, name, user_agent, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, name.slice(0, 100), userAgent?.slice(0, 500) ?? null, now, now);
    return this.device(id)!;
  }

  device(id: string): DeviceRow | undefined {
    return this.db.prepare<DeviceRow>('SELECT * FROM devices WHERE id = ?').get(id);
  }

  devices(): DeviceRow[] {
    return this.db.prepare<DeviceRow>('SELECT * FROM devices ORDER BY created_at').all();
  }

  updateDevice(id: string, u: { name?: string; notify?: boolean }): DeviceRow | undefined {
    if (u.name !== undefined) this.db.prepare('UPDATE devices SET name = ? WHERE id = ?').run(u.name.slice(0, 100), id);
    if (u.notify !== undefined) this.db.prepare('UPDATE devices SET notify = ? WHERE id = ?').run(u.notify ? 1 : 0, id);
    return this.device(id);
  }

  /** Deleting a device signs it out (sessions cascade) and drops its passkeys' device link. */
  deleteDevice(id: string): boolean {
    return this.db.transaction(() => {
      const sids = this.db.prepare<{ id: string }>('SELECT id FROM sessions WHERE device_id = ?').all(id);
      for (const s of sids) this.lastTouch.delete(s.id);
      this.db.prepare('DELETE FROM sessions WHERE device_id = ?').run(id);
      this.db.prepare('UPDATE credentials SET device_id = NULL WHERE device_id = ?').run(id);
      return this.db.prepare('DELETE FROM devices WHERE id = ?').run(id).changes > 0;
    })();
  }

  /** Start a session for a device; returns the cookie token (shown only here) and its info. */
  create(deviceId: string): { token: string; info: SessionInfo } {
    const token = randomBytes(32).toString('base64url');
    const now = this.clock.now();
    const expires = now + this.ttlMs;
    this.db
      .prepare('INSERT INTO sessions(id, device_id, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
      .run(hashToken(token), deviceId, now, expires, now);
    return { token, info: { device_id: deviceId, expires_at: expires } };
  }

  /** Look up a live session by its cookie token, sliding its expiry when half of it is used up. */
  resolve(token: string): ResolvedSession | null {
    if (!token || token.length > 200) return null;
    const id = hashToken(token);
    const row = this.db
      .prepare<{ id: string; device_id: string | null; expires_at: number; created_at: number }>(
        'SELECT id, device_id, expires_at, created_at FROM sessions WHERE id = ?',
      )
      .get(id);
    const now = this.clock.now();
    if (!row?.device_id) return null;
    if (row.expires_at <= now) {
      this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
      return null;
    }
    let expiresAt = row.expires_at;
    let refreshed = false;
    if (row.expires_at - now < this.ttlMs / 2) {
      expiresAt = now + this.ttlMs;
      refreshed = true;
      this.db.prepare('UPDATE sessions SET expires_at = ? WHERE id = ?').run(expiresAt, id);
    }
    const last = this.lastTouch.get(id) ?? 0;
    if (now - last >= TOUCH_EVERY_MS) {
      if (this.lastTouch.size >= 1024) this.pruneTouch(now);
      this.lastTouch.set(id, now);
      this.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(now, id);
      this.db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(now, row.device_id);
    }
    return { id, deviceId: row.device_id, expiresAt, createdAt: row.created_at, refreshed };
  }

  /**
   * Whether a session still exists and has not expired. Unlike `resolve` it changes nothing (no
   * sliding, no last-seen write): long-lived connections use it to notice a sign-out.
   */
  isLive(sessionId: string): boolean {
    const row = this.db.prepare<{ expires_at: number }>('SELECT expires_at FROM sessions WHERE id = ?').get(sessionId);
    return row !== undefined && row.expires_at > this.clock.now();
  }

  private pruneTouch(now: number): void {
    for (const [k, ts] of this.lastTouch) {
      if (now - ts >= TOUCH_EVERY_MS) this.lastTouch.delete(k);
    }
  }

  revoke(token: string): void {
    const id = hashToken(token);
    this.lastTouch.delete(id);
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  revokeById(sessionId: string): void {
    this.lastTouch.delete(sessionId);
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
  }

  /**
   * The owner signing a device out (`revoke` alone is for swapping a session on the same device).
   * When that leaves the device with no live session its push subscription is forgotten too:
   * notifications carry message text and must stop arriving on a browser that was signed out.
   */
  signOut(token: string): void {
    const id = hashToken(token);
    this.db.transaction(() => {
      const row = this.db.prepare<{ device_id: string | null }>('SELECT device_id FROM sessions WHERE id = ?').get(id);
      this.revokeById(id);
      if (!row?.device_id) return;
      this.db
        .prepare(
          `UPDATE devices SET push_endpoint = NULL, push_p256dh = NULL, push_auth = NULL
           WHERE id = ? AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.device_id = devices.id AND s.expires_at > ?)`,
        )
        .run(row.device_id, this.clock.now());
    })();
  }

  /**
   * Sign out every session except `keepSessionId` (after a passphrase change or recovery). Every
   * device left without a session stops receiving push notifications (a lost phone must not keep
   * showing them); it subscribes again when the owner signs in on it.
   */
  revokeAllExcept(keepSessionId: string | null): number {
    this.lastTouch.clear();
    return this.db.transaction(() => {
      const n = this.db.prepare('DELETE FROM sessions WHERE id IS NOT ?').run(keepSessionId).changes;
      this.db
        .prepare(
          `UPDATE devices SET push_endpoint = NULL, push_p256dh = NULL, push_auth = NULL
           WHERE id NOT IN (SELECT device_id FROM sessions WHERE device_id IS NOT NULL)`,
        )
        .run();
      return n;
    })();
  }

  prune(): number {
    const now = this.clock.now();
    this.pruneTouch(now);
    return this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now).changes;
  }
}

/** Serialise the session cookie. `secure` follows the request (Tailscale/LAN TLS vs loopback HTTP). */
export function sessionCookie(token: string, o: { expiresAt: number; now: number; secure: boolean }): string {
  const maxAge = Math.max(0, Math.floor((o.expiresAt - o.now) / 1000));
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${o.secure ? '; Secure' : ''}`;
}

export function clearSessionCookie(secure: boolean): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;
}

/**
 * `Clear-Site-Data` for the response that signs this browser out. Attachments are served
 * `private, immutable` for a year (packages/agent/src/http.ts), so without it the next person at
 * the browser opens them from its HTTP cache by URL, with no request the server could refuse.
 * `"cache"` is the HTTP cache only: the offline shell lives in CacheStorage, which is `"storage"`,
 * and stays. Browsers honour the header on HTTPS and localhost only.
 */
export const CLEAR_SITE_CACHE = '"cache"';

/** The session token from a Cookie header. Malformed percent-encoding returns null instead of throwing. */
export function readSessionCookie(header: string | undefined): string | null {
  if (!header) return null;
  const m = new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`).exec(header);
  if (!m?.[1]) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return null;
  }
}
