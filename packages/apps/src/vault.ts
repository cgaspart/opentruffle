import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  constants as fsConstants,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { type Logger, PATHS, type Vault } from '@opentruffle/shared';
import { AgeError, ageDecrypt, ageEncrypt, decodeIdentity, x25519Public } from './age.js';
import { type Exec, nodeExec } from './runners/exec.js';

// ---------------------------------------------------------------------------
// Credential vault (§2.3 `vault/vault.age`, §6.1 step 7, O4).
//
// One age-encrypted JSON document `{version:1, records:{<ref>: {...}}}`. The 32-byte X25519 key
// is sealed with systemd-creds (TPM2 when present) by install.sh into /etc/opentruffle/vault.cred
// and handed to core by `LoadCredentialEncrypted=vault:` as $CREDENTIALS_DIRECTORY/vault. On a
// dev machine a plain key file next to the vault stands in for it.
// ---------------------------------------------------------------------------

export class VaultError extends Error {
  override name = 'VaultError';
}

/** Where the vault key comes from. `load` returns null when this source has no key. */
export interface VaultKeySource {
  readonly name: string;
  load(): Promise<Buffer | null>;
  /** Create and persist a new key (only sources that can, e.g. the dev key file). */
  create?(): Promise<Buffer>;
}

/**
 * Key material as install.sh writes it: base64 of 32 random bytes (`openssl rand -base64 32`),
 * plus the forms an operator might paste: an `AGE-SECRET-KEY-1…` identity, 64 hex chars or 32 raw bytes.
 */
export function parseKeyMaterial(buf: Buffer): Buffer {
  const text = buf.toString('utf8').trim();
  if (/^AGE-SECRET-KEY-1/i.test(text)) return decodeIdentity(text);
  if (/^[0-9a-f]{64}$/i.test(text)) return Buffer.from(text, 'hex');
  if (/^[A-Za-z0-9+/_-]{43}=?$/.test(text)) {
    const b = Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (b.length === 32) return b;
  }
  if (buf.length === 32) return Buffer.from(buf);
  throw new VaultError('vault key material is not 32 bytes (expected base64, hex or an age identity)');
}

export interface SystemdCredsOptions {
  /** `$CREDENTIALS_DIRECTORY` (set by systemd for `LoadCredentialEncrypted=`). */
  credentialsDir?: string;
  /** Credential name (default `vault`). */
  name?: string;
  /** Sealed credential file decrypted with `systemd-creds decrypt` when no credentials dir is set. */
  credFile?: string;
  exec?: Exec;
  /** Allow `create()` to seal a fresh key into `credFile` (needs write access; install.sh normally does it). */
  allowCreate?: boolean;
}

/** The production key source: systemd-creds (`LoadCredentialEncrypted=vault:…`). */
export function systemdCredsKeySource(o: SystemdCredsOptions = {}): VaultKeySource {
  const name = o.name ?? 'vault';
  const credFile = o.credFile ?? PATHS.vaultCred;
  const exec = o.exec ?? nodeExec;
  const credentialsDir = o.credentialsDir ?? process.env.CREDENTIALS_DIRECTORY;
  return {
    name: 'systemd-creds',
    async load() {
      if (credentialsDir) {
        const file = join(credentialsDir, name);
        if (existsSync(file)) return parseKeyMaterial(readFileSync(file));
      }
      if (!existsSync(credFile)) return null;
      const r = await exec('systemd-creds', ['decrypt', `--name=${name}`, credFile, '-'], {
        timeoutMs: 30_000,
        binaryStdout: true,
      });
      if (r.code !== 0) throw new VaultError(`systemd-creds decrypt failed (${r.code}): ${r.stderr.trim()}`);
      return parseKeyMaterial(r.stdoutBuffer ?? Buffer.from(r.stdout, 'utf8'));
    },
    ...(o.allowCreate
      ? {
          async create() {
            const key = randomBytes(32);
            const r = await exec('systemd-creds', ['encrypt', '--with-key=auto', `--name=${name}`, '-', credFile], {
              input: `${key.toString('base64')}\n`,
              timeoutMs: 30_000,
            });
            if (r.code !== 0) throw new VaultError(`systemd-creds encrypt failed (${r.code}): ${r.stderr.trim()}`);
            return key;
          },
        }
      : {}),
  };
}

/** Development fallback: a 0600 key file (base64), created on first use. */
export function fileKeySource(path: string): VaultKeySource {
  return {
    name: 'file',
    async load() {
      return existsSync(path) ? parseKeyMaterial(readFileSync(path)) : null;
    },
    async create() {
      const key = randomBytes(32);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, `${key.toString('base64')}\n`, { mode: 0o600, flag: 'wx' });
      return key;
    },
  };
}

/** A fixed in-memory key (tests, `ot` tooling that already holds the key). */
export function staticKeySource(key: Buffer): VaultKeySource {
  const k = parseKeyMaterial(key);
  // A copy per load: seal() zeroes the vault's key buffer.
  return { name: 'static', load: async () => Buffer.from(k) };
}

export interface FileVaultOptions {
  /** The encrypted file (default `<data_dir>/vault/vault.age`). */
  path: string;
  /** Tried in order; the first that yields a key wins. */
  keys: VaultKeySource[];
  log?: Logger;
}

export interface FileVault extends Vault {
  readonly path: string;
  readonly sealed: boolean;
  /** Load the key and decrypt the vault into memory (idempotent). */
  unseal(): Promise<void>;
  /** Forget the key and the decrypted records. The next access unseals again. */
  seal(): void;
  /** All record refs (no values), for backups and diagnostics. */
  refs(): Promise<string[]>;
  /** Re-encrypt under a new key (e.g. after factory reset regenerated vault.cred). */
  rekey(newKey: Buffer): Promise<void>;
}

interface VaultDoc {
  version: 1;
  records: Record<string, Record<string, unknown>>;
}

const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;

/** The vault: get/put/delete JSON records by ref, persisted atomically after every write. */
export function createFileVault(o: FileVaultOptions): FileVault {
  let key: Buffer | null = null;
  let doc: VaultDoc | null = null;
  let unsealing: Promise<void> | null = null;
  let sealGeneration = 0;
  // Serialises writes so concurrent puts never lose each other's records.
  let queue: Promise<unknown> = Promise.resolve();

  const nullRecords = (src?: Record<string, Record<string, unknown>>): Record<string, Record<string, unknown>> => {
    const out = Object.create(null) as Record<string, Record<string, unknown>>;
    if (src) {
      for (const [k, v] of Object.entries(src)) out[k] = v;
    }
    return out;
  };

  const persist = (d: VaultDoc, k: Buffer) => {
    mkdirSync(dirname(o.path), { recursive: true, mode: 0o700 });
    const tmp = `${o.path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
    const encrypted = ageEncrypt(Buffer.from(JSON.stringify(d)), [x25519Public(k)]);
    const fd = openSync(
      tmp,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600,
    );
    try {
      writeSync(fd, encrypted);
      fsyncSync(fd);
    } catch (err) {
      closeSync(fd);
      rmSync(tmp, { force: true });
      throw err;
    }
    closeSync(fd);
    try {
      renameSync(tmp, o.path);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
    chmodSync(o.path, 0o600);
  };

  const doUnseal = async (gen: number) => {
    let k: Buffer | null = null;
    let from: VaultKeySource | undefined;
    for (const src of o.keys) {
      k = await src.load();
      if (k) {
        from = src;
        break;
      }
    }
    if (gen !== sealGeneration) {
      k?.fill(0);
      throw new VaultError('vault was sealed while unsealing');
    }
    const exists = existsSync(o.path);
    if (!k) {
      const creator = exists ? undefined : o.keys.find((s) => s.create);
      if (!creator?.create) {
        throw new VaultError(
          exists
            ? `vault is sealed: no key available (${o.keys.map((s) => s.name).join(', ') || 'no key sources'})`
            : 'no vault key: run install.sh (systemd-creds) or enable dev mode for a key file',
        );
      }
      k = await creator.create();
      from = creator;
      o.log?.info('vault key created', { source: creator.name });
      if (gen !== sealGeneration) {
        k.fill(0);
        throw new VaultError('vault was sealed while unsealing');
      }
    }
    let loaded: VaultDoc;
    if (exists) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(ageDecrypt(readFileSync(o.path), k).toString('utf8'));
      } catch (err) {
        k.fill(0);
        if (err instanceof AgeError)
          throw new VaultError(`cannot open the vault with the ${from?.name} key: ${err.message}`);
        throw new VaultError(`vault contents are corrupt: ${(err as Error).message}`);
      }
      const d = parsed as Partial<VaultDoc>;
      if (d?.version !== 1 || !d.records || typeof d.records !== 'object' || Array.isArray(d.records)) {
        k.fill(0);
        throw new VaultError('unknown vault format');
      }
      loaded = { version: 1, records: nullRecords(d.records) };
    } else {
      loaded = { version: 1, records: nullRecords() };
      persist(loaded, k);
    }
    if (gen !== sealGeneration) {
      k.fill(0);
      throw new VaultError('vault was sealed while unsealing');
    }
    doc = loaded;
    key = k;
  };

  const unseal = async () => {
    if (key && doc) return;
    if (!unsealing) {
      const gen = sealGeneration;
      const p = doUnseal(gen).finally(() => {
        if (unsealing === p) unsealing = null;
      });
      unsealing = p;
    }
    await unsealing;
  };

  const write = <T>(fn: (d: VaultDoc) => T, targetKey?: Buffer): Promise<T> => {
    const run = queue.then(async () => {
      await unseal();
      const next: VaultDoc = { version: 1, records: nullRecords(doc!.records) };
      const out = fn(next);
      const writeKey = targetKey ?? key!;
      persist(next, writeKey);
      if (targetKey) {
        const oldKey = key;
        key = targetKey;
        oldKey?.fill(0);
      }
      doc = next;
      return out;
    });
    queue = run.catch(() => undefined);
    return run;
  };

  const checkRef = (ref: string) => {
    if (!REF_RE.test(ref)) throw new VaultError(`invalid vault ref "${ref}"`);
  };

  return {
    path: o.path,
    get sealed() {
      return !key;
    },
    unseal,
    seal() {
      sealGeneration++;
      unsealing = null;
      key?.fill(0);
      key = null;
      doc = null;
    },
    async get(ref) {
      checkRef(ref);
      await queue;
      await unseal();
      const v = Object.hasOwn(doc!.records, ref) ? doc!.records[ref] : undefined;
      return v ? structuredClone(v) : null;
    },
    put(ref, value) {
      checkRef(ref);
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return Promise.reject(new VaultError('vault values must be JSON objects'));
      }
      const copy = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
      return write((d) => {
        d.records[ref] = copy;
      });
    },
    delete(ref) {
      checkRef(ref);
      return write((d) => {
        delete d.records[ref];
      });
    },
    async refs() {
      await queue;
      await unseal();
      return Object.keys(doc!.records).sort();
    },
    rekey(newKey) {
      const k = parseKeyMaterial(newKey);
      return write((d) => d, k).then(() => undefined);
    },
  };
}

/** In-memory vault for tests and for builds without a data dir. */
export function createMemoryVault(initial: Record<string, Record<string, unknown>> = {}): Vault & {
  records: Map<string, Record<string, unknown>>;
} {
  const records = new Map(Object.entries(structuredClone(initial)));
  return {
    records,
    async get(ref) {
      const v = records.get(ref);
      return v ? structuredClone(v) : null;
    },
    async put(ref, value) {
      records.set(ref, structuredClone(value));
    },
    async delete(ref) {
      records.delete(ref);
    },
  };
}
