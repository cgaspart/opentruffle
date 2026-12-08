import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ageDecrypt, encodeIdentity } from '../src/age.js';
import type { Exec, ExecOptions } from '../src/runners/exec.js';
import {
  createFileVault,
  createMemoryVault,
  fileKeySource,
  parseKeyMaterial,
  staticKeySource,
  systemdCredsKeySource,
  VaultError,
} from '../src/vault.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ot-vault-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const mode = (p: string) => statSync(p).mode & 0o777;

describe('parseKeyMaterial', () => {
  const key = randomBytes(32);
  it('accepts base64 (install.sh), hex, an age identity and raw bytes', () => {
    expect(parseKeyMaterial(Buffer.from(`${key.toString('base64')}\n`)).equals(key)).toBe(true);
    expect(parseKeyMaterial(Buffer.from(key.toString('base64url'))).equals(key)).toBe(true);
    expect(parseKeyMaterial(Buffer.from(key.toString('hex'))).equals(key)).toBe(true);
    expect(parseKeyMaterial(Buffer.from(encodeIdentity(key))).equals(key)).toBe(true);
    expect(parseKeyMaterial(key).equals(key)).toBe(true);
  });
  it('rejects anything else', () => {
    expect(() => parseKeyMaterial(Buffer.from('too short'))).toThrow(VaultError);
    expect(() => parseKeyMaterial(randomBytes(31))).toThrow(VaultError);
  });
});

describe('file vault', () => {
  it('creates a dev key file (0600) on first use and persists records encrypted', async () => {
    const keyFile = join(dir, 'keys', 'vault.key');
    const path = join(dir, 'vault', 'vault.age');
    const v = createFileVault({ path, keys: [fileKeySource(keyFile)] });
    expect(v.sealed).toBe(true);
    await v.put('connection:abc', { app_token: 'ot_app_secret', values: { api_key: 'k-123' } });
    expect(v.sealed).toBe(false);
    expect(mode(keyFile)).toBe(0o600);
    expect(mode(path)).toBe(0o600);
    const raw = readFileSync(path);
    expect(raw.subarray(0, 21).toString()).toBe('age-encryption.org/v1');
    expect(raw.includes('ot_app_secret')).toBe(false);
    // The file is a standard age file for the key's X25519 identity.
    const key = parseKeyMaterial(readFileSync(keyFile));
    expect(JSON.parse(ageDecrypt(raw, key).toString()).records['connection:abc'].values.api_key).toBe('k-123');

    const reopened = createFileVault({ path, keys: [fileKeySource(keyFile)] });
    expect(await reopened.get('connection:abc')).toEqual({
      app_token: 'ot_app_secret',
      values: { api_key: 'k-123' },
    });
    expect(await reopened.refs()).toEqual(['connection:abc']);
  });

  it('returns copies, deletes records and validates refs and values', async () => {
    const v = createFileVault({ path: join(dir, 'v.age'), keys: [staticKeySource(randomBytes(32))] });
    await v.put('a', { n: 1 });
    const got = (await v.get('a'))!;
    got.n = 2;
    expect(await v.get('a')).toEqual({ n: 1 });
    await v.delete('a');
    expect(await v.get('a')).toBeNull();
    await expect(v.get('../etc/passwd')).rejects.toThrow(VaultError);
    await expect(v.put('b', [] as unknown as Record<string, unknown>)).rejects.toThrow(/JSON objects/);
  });

  it('serialises concurrent writes', async () => {
    const v = createFileVault({ path: join(dir, 'v.age'), keys: [staticKeySource(randomBytes(32))] });
    await Promise.all(Array.from({ length: 25 }, (_, i) => v.put(`r${i}`, { i })));
    expect(await v.refs()).toHaveLength(25);
  });

  it('seal() forgets the key; unseal needs the right key', async () => {
    const key = randomBytes(32);
    const path = join(dir, 'v.age');
    const v = createFileVault({ path, keys: [staticKeySource(key)] });
    await v.put('x', { secret: 's' });
    v.seal();
    expect(v.sealed).toBe(true);
    expect(await v.get('x')).toEqual({ secret: 's' });

    const wrong = createFileVault({ path, keys: [staticKeySource(randomBytes(32))] });
    await expect(wrong.get('x')).rejects.toThrow(/cannot open the vault with the static key/);
    const none = createFileVault({ path, keys: [fileKeySource(join(dir, 'missing.key'))] });
    // An existing vault is never re-keyed by creating a fresh key.
    await expect(none.get('x')).rejects.toThrow(/vault is sealed: no key available/);
    expect(existsSync(join(dir, 'missing.key'))).toBe(false);
  });

  it('refuses to start without any key source that can create one', async () => {
    const v = createFileVault({ path: join(dir, 'v.age'), keys: [] });
    await expect(v.get('x')).rejects.toThrow(/no vault key/);
  });

  it('rekeys to a new key', async () => {
    const path = join(dir, 'v.age');
    const v = createFileVault({ path, keys: [staticKeySource(randomBytes(32))] });
    await v.put('x', { a: 1 });
    const next = randomBytes(32);
    await v.rekey(next);
    expect(await createFileVault({ path, keys: [staticKeySource(next)] }).get('x')).toEqual({ a: 1 });
  });

  it('reports corrupt contents', async () => {
    const path = join(dir, 'v.age');
    writeFileSync(path, 'not an age file');
    const v = createFileVault({ path, keys: [staticKeySource(randomBytes(32))] });
    await expect(v.get('x')).rejects.toThrow(VaultError);
  });
});

describe('systemd-creds key source', () => {
  const key = randomBytes(32);

  it('reads $CREDENTIALS_DIRECTORY/vault first (LoadCredentialEncrypted=)', async () => {
    const creds = join(dir, 'creds');
    mkdirSync(creds);
    writeFileSync(join(creds, 'vault'), `${key.toString('base64')}\n`);
    const calls: string[][] = [];
    const exec: Exec = async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };
    const src = systemdCredsKeySource({ credentialsDir: creds, credFile: join(dir, 'vault.cred'), exec });
    expect((await src.load())?.equals(key)).toBe(true);
    expect(calls).toEqual([]);
  });

  it('decrypts the sealed credential with systemd-creds when no credentials dir is set', async () => {
    const credFile = join(dir, 'vault.cred');
    writeFileSync(credFile, 'sealed blob');
    const calls: { args: string[]; o?: ExecOptions }[] = [];
    const exec: Exec = async (cmd, args, o) => {
      calls.push({ args: [cmd, ...args], ...(o ? { o } : {}) });
      return { code: 0, stdout: `${key.toString('base64')}\n`, stderr: '' };
    };
    const src = systemdCredsKeySource({ credentialsDir: join(dir, 'none'), credFile, exec });
    expect((await src.load())?.equals(key)).toBe(true);
    expect(calls[0]!.args).toEqual(['systemd-creds', 'decrypt', '--name=vault', credFile, '-']);
  });

  it('returns null without a credential and surfaces decrypt failures', async () => {
    const exec: Exec = async () => ({ code: 1, stdout: '', stderr: 'TPM2 unavailable' });
    expect(await systemdCredsKeySource({ credFile: join(dir, 'absent.cred'), exec }).load()).toBeNull();
    const credFile = join(dir, 'vault.cred');
    writeFileSync(credFile, 'x');
    await expect(systemdCredsKeySource({ credFile, exec }).load()).rejects.toThrow(/TPM2 unavailable/);
  });

  it('can seal a fresh key when allowed, and the file vault falls back to the dev key file', async () => {
    const credFile = join(dir, 'vault.cred');
    let sealedInput = '';
    const exec: Exec = async (_cmd, args, o) => {
      if (args[0] === 'encrypt') {
        sealedInput = String(o?.input);
        writeFileSync(credFile, 'sealed');
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 0, stdout: sealedInput, stderr: '' };
    };
    const src = systemdCredsKeySource({ credFile, exec, allowCreate: true });
    const created = await src.create!();
    expect(parseKeyMaterial(Buffer.from(sealedInput)).equals(created)).toBe(true);
    expect((await src.load())?.equals(created)).toBe(true);

    // Production order: systemd-creds first, the dev key file only when it has nothing.
    const noCreds = systemdCredsKeySource({ credFile: join(dir, 'absent.cred'), exec });
    const keyFile = join(dir, 'dev.key');
    const v = createFileVault({ path: join(dir, 'v.age'), keys: [noCreds, fileKeySource(keyFile)] });
    await v.put('a', { b: 1 });
    expect(existsSync(keyFile)).toBe(true);
  });
});

describe('memory vault', () => {
  it('stores copies', async () => {
    const v = createMemoryVault({ a: { x: 1 } });
    const got = (await v.get('a'))!;
    got.x = 2;
    expect(await v.get('a')).toEqual({ x: 1 });
    await v.delete('a');
    expect(await v.get('a')).toBeNull();
  });
});
