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
/** Hard UTF-8 byte cap before NFKC normalization or Argon2id hashing (HI-26). */
export const MAX_PASSPHRASE_BYTES = 1024;

export async function hashPassphrase(passphrase: string, p: Argon2Params = DEFAULT_ARGON2): Promise<string> {
  if (Buffer.byteLength(passphrase, 'utf8') > MAX_PASSPHRASE_BYTES) {
    throw new Error(`passphrase exceeds ${MAX_PASSPHRASE_BYTES} bytes`);
  }
  // biome-ignore lint/suspicious/noExplicitAny: const enum value from the native binding
  return hash(passphrase.normalize('NFKC'), { ...p, algorithm: ARGON2ID as any });
}

export async function verifyPassphrase(stored: string, passphrase: string): Promise<boolean> {
  if (Buffer.byteLength(passphrase, 'utf8') > MAX_PASSPHRASE_BYTES) return false;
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

  /**
   * Atomically commit the initial passphrase (and optional setup side-effects) only when no
   * active passphrase exists yet. Returns `{ ok: false }` cleanly on a concurrent setup race
   * instead of overwriting the winning caller's passphrase.
   */
  async setInitial<T = void>(passphrase: string, onCommit?: () => T): Promise<{ ok: true; result: T } | { ok: false }> {
    if (this.exists()) return { ok: false };
    const secret = await hashPassphrase(passphrase, this.params);
    const now = this.clock.now();
    try {
      return this.db.transaction(() => {
        if (this.exists()) return { ok: false as const };
        this.db
          .prepare(
            "INSERT INTO credentials(id, kind, label, secret_hash, created_at) VALUES (?, 'passphrase', 'passphrase', ?, ?)",
          )
          .run(newId(), secret, now);
        const result = onCommit ? onCommit() : (undefined as T);
        return { ok: true as const, result };
      })();
    } catch (err) {
      if ((err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') return { ok: false };
      throw err;
    }
  }

  /** Constant work whether or not a passphrase exists (no user-enumeration timing signal). */
  async verify(passphrase: string): Promise<boolean> {
    if (Buffer.byteLength(passphrase, 'utf8') > MAX_PASSPHRASE_BYTES) return false;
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
