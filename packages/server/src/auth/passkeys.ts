import { randomBytes } from 'node:crypto';
import type { Clock, Passkey, SqlDb } from '@opentruffle/shared';
import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { COSEALG } from '@simplewebauthn/server/helpers';
import type { ServerState } from '../state.js';

/** A WebAuthn ceremony has this long to complete. */
export const CHALLENGE_TTL_MS = 5 * 60_000;
const MAX_PENDING = 64;

/**
 * Standard WebAuthn public-key algorithms, ES256 first. Explicitly pinned so Node 24.7+/26 does
 * not cause @simplewebauthn/server v14 to prepend post-quantum ML-DSA-44 (-48), which breaks
 * iOS Safari / Secure Enclave and authenticators that reject unknown COSE algorithms.
 */
export const PASSKEY_ALGORITHM_IDS: number[] = [COSEALG.ES256, COSEALG.RS256, COSEALG.EdDSA];

function parseTransports(raw: string | null): string[] | undefined {
  if (!raw) return undefined;
  try {
    const list = JSON.parse(raw) as unknown;
    if (Array.isArray(list)) {
      const valid = list.filter((t): t is string => typeof t === 'string' && t.length > 0);
      if (valid.length > 0) return valid;
    }
  } catch {
    // ignore malformed transports
  }
  return undefined;
}

export class PasskeyError extends Error {
  override name = 'PasskeyError';
}

interface PasskeyRow {
  id: string;
  label: string | null;
  device_id: string | null;
  public_key: Buffer;
  sign_count: number | null;
  transports: string | null;
  created_at: number;
  last_used_at: number | null;
}

interface Pending {
  kind: 'register' | 'login';
  expiresAt: number;
  rpID: string;
  deviceId?: string;
  label?: string;
}

/** Where a ceremony runs: the RP ID is the host name the PWA was opened on; the origin is checked exactly. */
export interface RelyingParty {
  rpID: string;
  origin: string;
}

/**
 * Passkeys (D7) with @simplewebauthn/server. One user per box; each passkey remembers the device
 * that registered it. Challenges are single-use and kept in memory (a restart cancels ceremonies
 * in flight, which the PWA simply retries).
 */
export class PasskeyService {
  private readonly pendingRegister = new Map<string, Pending>();
  private readonly pendingLogin = new Map<string, Pending>();

  constructor(
    private readonly db: SqlDb,
    private readonly clock: Clock,
    private readonly state: ServerState,
    private readonly rpName: () => string,
  ) {}

  private mapFor(kind: Pending['kind']): Map<string, Pending> {
    return kind === 'register' ? this.pendingRegister : this.pendingLogin;
  }

  private userId(): Uint8Array<ArrayBuffer> {
    let id = this.state.get<string>('webauthn.user_id');
    if (!id) {
      id = randomBytes(16).toString('base64url');
      this.state.set('webauthn.user_id', id);
    }
    return new Uint8Array(Buffer.from(id, 'base64url'));
  }

  private rows(): PasskeyRow[] {
    return this.db
      .prepare<PasskeyRow>(
        "SELECT id, label, device_id, public_key, sign_count, transports, created_at, last_used_at FROM credentials WHERE kind = 'passkey' AND revoked_at IS NULL ORDER BY created_at",
      )
      .all();
  }

  count(): number {
    return this.rows().length;
  }

  list(): Passkey[] {
    return this.rows().map((r) => ({
      id: r.id,
      label: r.label,
      device_id: r.device_id,
      created_at: r.created_at,
      last_used_at: r.last_used_at,
    }));
  }

  remove(id: string): boolean {
    return (
      this.db
        .prepare("UPDATE credentials SET revoked_at = ? WHERE kind = 'passkey' AND id = ? AND revoked_at IS NULL")
        .run(this.clock.now(), id).changes > 0
    );
  }

  /** Revoke every passkey and discard in-flight ceremonies (used on account recovery). */
  revokeAll(): number {
    this.pendingRegister.clear();
    this.pendingLogin.clear();
    return this.db
      .prepare("UPDATE credentials SET revoked_at = ? WHERE kind = 'passkey' AND revoked_at IS NULL")
      .run(this.clock.now()).changes;
  }

  private remember(challenge: string, p: Pending) {
    const map = this.mapFor(p.kind);
    const now = this.clock.now();
    for (const [k, v] of map) if (v.expiresAt <= now) map.delete(k);
    while (map.size >= MAX_PENDING) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    map.set(challenge, p);
  }

  /** Single-use challenge check for simplewebauthn's expectedChallenge callback. */
  private take(kind: Pending['kind'], rpID: string) {
    const map = this.mapFor(kind);
    let found: Pending | undefined;
    const check = (challenge: string) => {
      const p = map.get(challenge);
      map.delete(challenge);
      if (!p || p.kind !== kind || p.rpID !== rpID || p.expiresAt <= this.clock.now()) return false;
      found = p;
      return true;
    };
    return { check, found: () => found };
  }

  async registrationOptions(rp: RelyingParty, o: { deviceId: string; label?: string }) {
    const options = await generateRegistrationOptions({
      rpName: this.rpName(),
      rpID: rp.rpID,
      userName: 'owner',
      userDisplayName: this.rpName(),
      userID: this.userId(),
      attestationType: 'none',
      supportedAlgorithmIDs: PASSKEY_ALGORITHM_IDS,
      excludeCredentials: this.rows().map((r) => {
        const transports = parseTransports(r.transports);
        return { id: r.id, ...(transports ? { transports } : {}) };
      }),
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
    });
    this.remember(options.challenge, {
      kind: 'register',
      expiresAt: this.clock.now() + CHALLENGE_TTL_MS,
      rpID: rp.rpID,
      deviceId: o.deviceId,
      ...(o.label ? { label: o.label } : {}),
    });
    return options;
  }

  async verifyRegistration(
    rp: RelyingParty,
    response: unknown,
    o: { deviceId: string; label?: string },
  ): Promise<{ verified: boolean; credentialId?: string }> {
    const t = this.take('register', rp.rpID);
    let result: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
    try {
      result = await verifyRegistrationResponse({
        response: response as RegistrationResponseJSON,
        expectedChallenge: t.check,
        expectedOrigin: rp.origin,
        expectedRPID: rp.rpID,
        supportedAlgorithmIDs: PASSKEY_ALGORITHM_IDS,
        requireUserVerification: true,
      });
    } catch (err) {
      throw new PasskeyError((err as Error).message);
    }
    if (!result.verified) return { verified: false };
    const pending = t.found();
    if (pending?.deviceId && pending.deviceId !== o.deviceId)
      throw new PasskeyError('ceremony started on another device');
    const cred = result.registrationInfo.credential;
    const now = this.clock.now();
    const transports = cred.transports?.filter((x) => typeof x === 'string' && x.length > 0);
    this.db
      .prepare(
        `INSERT INTO credentials(id, kind, label, public_key, sign_count, device_id, transports, created_at)
         VALUES (?, 'passkey', ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET public_key = excluded.public_key, sign_count = excluded.sign_count,
           label = excluded.label, device_id = excluded.device_id, transports = excluded.transports, revoked_at = NULL`,
      )
      .run(
        cred.id,
        o.label ?? pending?.label ?? null,
        Buffer.from(cred.publicKey),
        cred.counter,
        o.deviceId,
        transports && transports.length > 0 ? JSON.stringify(transports) : null,
        now,
      );
    return { verified: true, credentialId: cred.id };
  }

  async authenticationOptions(rp: RelyingParty) {
    const options = await generateAuthenticationOptions({
      rpID: rp.rpID,
      allowCredentials: this.rows().map((r) => {
        const transports = parseTransports(r.transports);
        return { id: r.id, ...(transports ? { transports } : {}) };
      }),
      userVerification: 'required',
    });
    this.remember(options.challenge, { kind: 'login', expiresAt: this.clock.now() + CHALLENGE_TTL_MS, rpID: rp.rpID });
    return options;
  }

  /** Verify an assertion; returns the passkey's credential id (and its device) when accepted. */
  async verifyAuthentication(
    rp: RelyingParty,
    response: unknown,
  ): Promise<{ verified: boolean; credentialId?: string; deviceId?: string | null }> {
    const r = response as Partial<AuthenticationResponseJSON>;
    const row = typeof r.id === 'string' ? this.rows().find((x) => x.id === r.id) : undefined;
    const t = this.take('login', rp.rpID);
    if (!row) {
      // Consume the challenge anyway so it cannot be replayed with another credential.
      try {
        const clientData = JSON.parse(Buffer.from(String(r.response?.clientDataJSON ?? ''), 'base64url').toString());
        if (typeof clientData.challenge === 'string') t.check(clientData.challenge);
      } catch {
        // malformed response
      }
      return { verified: false };
    }
    let result: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
    try {
      result = await verifyAuthenticationResponse({
        response: response as AuthenticationResponseJSON,
        expectedChallenge: t.check,
        expectedOrigin: rp.origin,
        expectedRPID: rp.rpID,
        credential: {
          id: row.id,
          publicKey: new Uint8Array(row.public_key),
          counter: row.sign_count ?? 0,
          ...(() => {
            const transports = parseTransports(row.transports);
            return transports ? { transports } : {};
          })(),
        },
        requireUserVerification: true,
      });
    } catch (err) {
      throw new PasskeyError((err as Error).message);
    }
    if (!result.verified) return { verified: false };
    this.db
      .prepare('UPDATE credentials SET sign_count = ?, last_used_at = ? WHERE id = ?')
      .run(result.authenticationInfo.newCounter, this.clock.now(), row.id);
    return { verified: true, credentialId: row.id, deviceId: row.device_id };
  }
}
