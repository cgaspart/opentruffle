import type { Clock, SqlDb } from '@opentruffle/shared';
import type { ServerState } from '../state.js';
import { ApiKeyStore } from './apikeys.js';
import { PasskeyService } from './passkeys.js';
import { type Argon2Params, DEFAULT_ARGON2, PassphraseStore } from './passphrase.js';
import { RecoveryCodes } from './recovery.js';
import { SessionStore } from './sessions.js';

export * from './apikeys.js';
export * from './middleware.js';
export * from './passkeys.js';
export * from './passphrase.js';
export * from './recovery.js';
export * from './sessions.js';

/** Everything that authenticates the single owner of the box (D7). */
export interface AuthServices {
  passphrase: PassphraseStore;
  sessions: SessionStore;
  recovery: RecoveryCodes;
  passkeys: PasskeyService;
  apiKeys: ApiKeyStore;
}

export function createAuthServices(
  db: SqlDb,
  clock: Clock,
  state: ServerState,
  o: { argon2?: Argon2Params; rpName: () => string; sessionTtlMs?: number },
): AuthServices {
  return {
    passphrase: new PassphraseStore(db, clock, o.argon2 ?? DEFAULT_ARGON2),
    sessions: new SessionStore(db, clock, o.sessionTtlMs),
    recovery: new RecoveryCodes(db, clock),
    passkeys: new PasskeyService(db, clock, state, o.rpName),
    apiKeys: new ApiKeyStore(db, clock),
  };
}

/** A readable default device name from a User-Agent ("iPhone", "Mac · Safari", …). */
export function deviceNameFromUserAgent(ua: string | undefined | null): string {
  if (!ua) return 'Device';
  const os = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua)
      ? 'iPad'
      : /Android/.test(ua)
        ? 'Android'
        : /Macintosh|Mac OS X/.test(ua)
          ? 'Mac'
          : /Windows/.test(ua)
            ? 'Windows'
            : /Linux/.test(ua)
              ? 'Linux'
              : null;
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : null;
  if (os && browser) return `${os} · ${browser}`;
  return os ?? browser ?? (ua.split(/[\s/]/)[0] || 'Device').slice(0, 40);
}
