import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { newId } from '@opentruffle/kernel';
import type { Clock, SqlDb } from '@opentruffle/shared';

/** Crockford base32 (no I, L, O, U): easy to read back from paper. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const RECOVERY_CODE_COUNT = 10;
const GROUPS = 3;
const GROUP_LEN = 4;

/** One code: 12 symbols (60 bits) as `XXXX-XXXX-XXXX`. */
export function generateRecoveryCode(): string {
  const bytes = randomBytes(GROUPS * GROUP_LEN);
  let s = '';
  for (let i = 0; i < bytes.length; i++) {
    if (i > 0 && i % GROUP_LEN === 0) s += '-';
    s += ALPHABET[bytes[i]! & 31];
  }
  return s;
}

/** Canonical form: upper case, separators dropped, look-alike letters mapped (O→0, I/L→1). */
export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
}

const digest = (code: string) =>
  createHash('sha256')
    .update(`ot-recovery:${normalizeRecoveryCode(code)}`)
    .digest('hex');

/**
 * Ten one-time recovery codes (D7, `credentials.kind = 'recovery'`). Codes carry 60 bits of
 * entropy, so a salted-by-domain sha256 is enough; the lookup is constant time per row.
 */
export class RecoveryCodes {
  constructor(
    private readonly db: SqlDb,
    private readonly clock: Clock,
  ) {}

  /** Replace every code with ten fresh ones; returns them (shown once). */
  regenerate(): string[] {
    const codes = Array.from({ length: RECOVERY_CODE_COUNT }, generateRecoveryCode);
    const now = this.clock.now();
    this.db.transaction(() => {
      this.db.prepare("UPDATE credentials SET revoked_at = ? WHERE kind = 'recovery' AND revoked_at IS NULL").run(now);
      const ins = this.db.prepare(
        "INSERT INTO credentials(id, kind, label, secret_hash, created_at) VALUES (?, 'recovery', ?, ?, ?)",
      );
      codes.forEach((c, i) => {
        ins.run(newId(), `recovery ${i + 1}`, digest(c), now);
      });
    })();
    return codes;
  }

  remaining(): number {
    return (
      this.db
        .prepare<{ n: number }>("SELECT COUNT(*) AS n FROM credentials WHERE kind = 'recovery' AND revoked_at IS NULL")
        .get()?.n ?? 0
    );
  }

  /** Use up a code: true when it was valid and unused (it is revoked atomically). */
  consume(code: string): boolean {
    if (normalizeRecoveryCode(code).length !== GROUPS * GROUP_LEN) return false;
    const want = Buffer.from(digest(code), 'hex');
    const rows = this.db
      .prepare<{ id: string; secret_hash: string }>(
        "SELECT id, secret_hash FROM credentials WHERE kind = 'recovery' AND revoked_at IS NULL",
      )
      .all();
    let match: string | null = null;
    for (const r of rows) {
      const have = Buffer.from(r.secret_hash, 'hex');
      if (have.length === want.length && timingSafeEqual(have, want)) match = r.id;
    }
    if (!match) return false;
    const now = this.clock.now();
    return (
      this.db
        .prepare('UPDATE credentials SET revoked_at = ?, last_used_at = ? WHERE id = ? AND revoked_at IS NULL')
        .run(now, now, match).changes === 1
    );
  }
}
