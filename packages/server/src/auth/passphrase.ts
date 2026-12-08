import { hash, verify } from '@node-rs/argon2';
import { newId } from '@opentruffle/kernel';
import type { Clock, SqlDb } from '@opentruffle/shared';

/** argon2id cost parameters (D7). Defaults: 64 MiB, 3 passes, 1 lane. */
export interface Argon2Params {
  memoryCost: number;
  timeCost: number;
  parallelism: number;
}

export const DEFAULT_ARGON2: Argon2Params = { memoryCost: 65_536, timeCost: 3, parallelism: 1 };

/** `Algorithm.Argon2id` (a const enum in the binding's typings). */
const ARGON2ID = 2;

export async function hashPassphrase(passphrase: string, p: Argon2Params = DEFAULT_ARGON2): Promise<string> {
  // biome-ignore lint/suspicious/noExplicitAny: const enum value from the native binding
  return hash(passphrase.normalize('NFKC'), { ...p, algorithm: ARGON2ID as any });
}

export async function verifyPassphrase(stored: string, passphrase: string): Promise<boolean> {
  try {
    return await verify(stored, passphrase.normalize('NFKC'));
  } catch {
    return false;
  }
}

/**
 * The single passphrase credential (`credentials.kind = 'passphrase'`). There is one user per
 * box; setting a new passphrase revokes the previous one.
 */
export class PassphraseStore {
  constructor(
    private readonly db: SqlDb,
    private readonly clock: Clock,
    private readonly params: Argon2Params = DEFAULT_ARGON2,
  ) {}

  exists(): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM credentials WHERE kind = 'passphrase' AND revoked_at IS NULL LIMIT 1")
      .get();
  }

  async set(passphrase: string): Promise<void> {
    const secret = await hashPassphrase(passphrase, this.params);
    const now = this.clock.now();
    this.db.transaction(() => {
      this.db
        .prepare("UPDATE credentials SET revoked_at = ? WHERE kind = 'passphrase' AND revoked_at IS NULL")
        .run(now);
      this.db
        .prepare(
          "INSERT INTO credentials(id, kind, label, secret_hash, created_at) VALUES (?, 'passphrase', 'passphrase', ?, ?)",
        )
        .run(newId(), secret, now);
    })();
  }

  /** Constant work whether or not a passphrase exists (no user-enumeration timing signal). */
  async verify(passphrase: string): Promise<boolean> {
    const row = this.db
      .prepare<{ id: string; secret_hash: string }>(
        "SELECT id, secret_hash FROM credentials WHERE kind = 'passphrase' AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1",
      )
      .get();
    if (!row) {
      await hashPassphrase(passphrase, this.params);
      return false;
    }
    const ok = await verifyPassphrase(row.secret_hash, passphrase);
    if (ok) this.db.prepare('UPDATE credentials SET last_used_at = ? WHERE id = ?').run(this.clock.now(), row.id);
    return ok;
  }
}
