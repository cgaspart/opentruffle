import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { newId } from '@opentruffle/kernel';
import type { ApiKey, ApiKeyCreated, ApiKeyScope, Clock, SqlDb } from '@opentruffle/shared';

/** Keys look like `otk_<8-char id>_<secret>`; the prefix `otk_<id>` is safe to display. */
export const API_KEY_PREFIX = 'otk_';
const TOUCH_EVERY_MS = 60_000;

interface Row {
  id: string;
  label: string | null;
  scopes: string | null;
  prefix: string | null;
  secret_hash: string;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

export interface VerifiedKey {
  id: string;
  scopes: ApiKeyScope[];
}

const digest = (key: string) => createHash('sha256').update(key).digest('hex');

const toApiKey = (r: Row): ApiKey => ({
  id: r.id,
  label: r.label ?? '',
  scopes: r.scopes ? (JSON.parse(r.scopes) as ApiKeyScope[]) : [],
  prefix: r.prefix ?? '',
  created_at: r.created_at,
  last_used_at: r.last_used_at,
  revoked_at: r.revoked_at,
});

/** API keys for `ot`, iOS Shortcuts, /v1 and /mcp (`credentials.kind = 'api_key'`). */
export class ApiKeyStore {
  private readonly lastTouch = new Map<string, number>();

  constructor(
    private readonly db: SqlDb,
    private readonly clock: Clock,
  ) {}

  create(label: string, scopes: ApiKeyScope[]): ApiKeyCreated {
    const id = newId();
    const handle = randomBytes(6).toString('base64url');
    const prefix = `${API_KEY_PREFIX}${handle}`;
    const key = `${prefix}_${randomBytes(32).toString('base64url')}`;
    const now = this.clock.now();
    const unique = [...new Set(scopes)];
    this.db
      .prepare(
        "INSERT INTO credentials(id, kind, label, secret_hash, scopes, prefix, created_at) VALUES (?, 'api_key', ?, ?, ?, ?, ?)",
      )
      .run(id, label, digest(key), JSON.stringify(unique), prefix, now);
    return { ...toApiKey(this.row(id)!), key };
  }

  private row(id: string): Row | undefined {
    return this.db.prepare<Row>("SELECT * FROM credentials WHERE kind = 'api_key' AND id = ?").get(id);
  }

  list(): ApiKey[] {
    return this.db
      .prepare<Row>("SELECT * FROM credentials WHERE kind = 'api_key' ORDER BY created_at DESC")
      .all()
      .map(toApiKey);
  }

  revoke(id: string): boolean {
    this.lastTouch.delete(id);
    return (
      this.db
        .prepare("UPDATE credentials SET revoked_at = ? WHERE kind = 'api_key' AND id = ? AND revoked_at IS NULL")
        .run(this.clock.now(), id).changes > 0
    );
  }

  /** Whether a key exists and has not been revoked. Unlike `verify` it writes nothing. */
  isActive(id: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 AS ok FROM credentials WHERE kind = 'api_key' AND id = ? AND revoked_at IS NULL")
        .get(id) !== undefined
    );
  }

  /** Check a presented key; null when unknown, malformed or revoked. */
  verify(key: string): VerifiedKey | null {
    const m = /^(otk_[A-Za-z0-9_-]{8})_[A-Za-z0-9_-]{20,}$/.exec(key);
    if (!m) return null;
    const row = this.db
      .prepare<Row>("SELECT * FROM credentials WHERE kind = 'api_key' AND prefix = ? AND revoked_at IS NULL")
      .get(m[1]);
    if (!row) return null;
    const want = Buffer.from(row.secret_hash, 'hex');
    const have = Buffer.from(digest(key), 'hex');
    if (want.length !== have.length || !timingSafeEqual(want, have)) return null;
    const now = this.clock.now();
    if (now - (this.lastTouch.get(row.id) ?? 0) >= TOUCH_EVERY_MS) {
      if (this.lastTouch.size >= 1024) {
        for (const [k, ts] of this.lastTouch) {
          if (now - ts >= TOUCH_EVERY_MS) this.lastTouch.delete(k);
        }
      }
      this.lastTouch.set(row.id, now);
      this.db.prepare('UPDATE credentials SET last_used_at = ? WHERE id = ?').run(now, row.id);
    }
    return { id: row.id, scopes: toApiKey(row).scopes };
  }
}
