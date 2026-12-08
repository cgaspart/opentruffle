import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AgeError,
  ageDecrypt,
  ageEncrypt,
  bech32Decode,
  bech32Encode,
  decodeIdentity,
  decodeRecipient,
  encodeIdentity,
  encodeRecipient,
  x25519Public,
} from '../src/age.js';

const hasAge = spawnSync('age', ['--version']).status === 0;

describe('age v1 (X25519)', () => {
  it('round-trips payloads across chunk boundaries', () => {
    const sk = randomBytes(32);
    for (const size of [0, 1, 65_535, 65_536, 65_537, 200_000]) {
      const pt = randomBytes(size);
      const ct = ageEncrypt(pt, [x25519Public(sk)]);
      expect(ct.subarray(0, 22).toString()).toBe('age-encryption.org/v1\n');
      expect(ageDecrypt(ct, sk).equals(pt)).toBe(true);
    }
  });

  it('supports several recipients and rejects other identities', () => {
    const a = randomBytes(32);
    const b = randomBytes(32);
    const ct = ageEncrypt(Buffer.from('hello'), [x25519Public(a), x25519Public(b)]);
    expect(ageDecrypt(ct, b).toString()).toBe('hello');
    expect(() => ageDecrypt(ct, randomBytes(32))).toThrow(AgeError);
  });

  it('detects tampering with the header and the payload', () => {
    const sk = randomBytes(32);
    const ct = ageEncrypt(Buffer.from('secret data'), [x25519Public(sk)]);
    const payload = Buffer.from(ct);
    payload[payload.length - 3]! ^= 1;
    expect(() => ageDecrypt(payload, sk)).toThrow(/decryption failed/);
    const text = ct.toString('latin1');
    const macAt = text.indexOf('--- ') + 6;
    const header = Buffer.from(ct);
    header[macAt] = header[macAt] === 0x41 ? 0x42 : 0x41;
    expect(() => ageDecrypt(header, sk)).toThrow(AgeError);
  });

  it('encodes identities and recipients as bech32 (BIP 173 vectors)', () => {
    // BIP 173 valid test vector.
    expect(bech32Decode('A12UEL5L').hrp).toBe('a');
    expect(bech32Encode('a', Buffer.alloc(0))).toBe('a12uel5l');
    expect(() => bech32Decode('a12uel5m')).toThrow(/checksum/);
    const sk = randomBytes(32);
    const id = encodeIdentity(sk);
    expect(id).toMatch(/^AGE-SECRET-KEY-1[0-9A-Z]{58}$/);
    expect(decodeIdentity(id).equals(sk)).toBe(true);
    expect(decodeRecipient(encodeRecipient(sk)).equals(x25519Public(sk))).toBe(true);
    expect(() => decodeIdentity(encodeRecipient(sk))).toThrow(AgeError);
  });

  it.runIf(hasAge)('interoperates with the age CLI', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ot-age-'));
    const sk = randomBytes(32);
    writeFileSync(join(dir, 'id.txt'), `${encodeIdentity(sk)}\n`);
    expect(
      execFileSync('age-keygen', ['-y', join(dir, 'id.txt')])
        .toString()
        .trim(),
    ).toBe(encodeRecipient(sk));
    for (const size of [0, 10, 65_536, 150_000]) {
      const pt = randomBytes(size);
      writeFileSync(join(dir, 'ours.age'), ageEncrypt(pt, [x25519Public(sk)]));
      expect(execFileSync('age', ['-d', '-i', join(dir, 'id.txt'), join(dir, 'ours.age')]).equals(pt)).toBe(true);
      writeFileSync(join(dir, 'p.bin'), pt);
      execFileSync('age', ['-r', encodeRecipient(sk), '-o', join(dir, 'theirs.age'), join(dir, 'p.bin')]);
      expect(ageDecrypt(readFileSync(join(dir, 'theirs.age')), sk).equals(pt)).toBe(true);
    }
  });
});
