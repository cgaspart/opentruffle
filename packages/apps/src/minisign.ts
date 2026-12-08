import { createHash, createPublicKey, verify } from 'node:crypto';

// ---------------------------------------------------------------------------
// minisign signature verification (https://jedisct1.github.io/minisign/), used for the App Store
// index (§4.9). Supports both the legacy `Ed` (pure Ed25519) and the default `ED` (Ed25519 over
// BLAKE2b-512 of the file) algorithms, and checks the trusted-comment global signature.
// ---------------------------------------------------------------------------

export class MinisignError extends Error {
  override name = 'MinisignError';
}

export interface MinisignPublicKey {
  keyId: Buffer;
  key: Buffer;
}

const ED25519_SPKI = Buffer.from('302a300506032b6570032100', 'hex');
const toKeyObject = (raw: Buffer) =>
  createPublicKey({ key: Buffer.concat([ED25519_SPKI, raw]), format: 'der', type: 'spki' });

/** Parse a public key: the base64 line, or a whole `minisign.pub` file. */
export function parseMinisignPublicKey(text: string): MinisignPublicKey {
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('untrusted comment:'))[0];
  if (!line) throw new MinisignError('empty minisign public key');
  const raw = Buffer.from(line, 'base64');
  if (raw.subarray(0, 2).toString('latin1') === 'SL') {
    throw new MinisignError(
      'minisign 2 SLH-DSA keys are not supported; sign the app index with an Ed25519 key (minisign -G -E)',
    );
  }
  if (raw.length !== 42 || raw.subarray(0, 2).toString('latin1') !== 'Ed') {
    throw new MinisignError('not a minisign Ed25519 public key');
  }
  return { keyId: raw.subarray(2, 10), key: raw.subarray(10, 42) };
}

export interface MinisignVerified {
  trustedComment: string;
  prehashed: boolean;
}

/** Verify `data` against a `.minisig` file's contents. Throws MinisignError on any mismatch. */
export function verifyMinisign(data: Buffer, sigFile: string, pub: MinisignPublicKey): MinisignVerified {
  const lines = sigFile.split('\n').map((l) => l.replace(/\r$/, ''));
  if (!lines[0]?.startsWith('untrusted comment:')) throw new MinisignError('malformed signature file');
  const sig = Buffer.from(lines[1] ?? '', 'base64');
  const tcLine = lines[2] ?? '';
  if (!tcLine.startsWith('trusted comment: ')) throw new MinisignError('signature file has no trusted comment');
  const trustedComment = tcLine.slice('trusted comment: '.length);
  const globalSig = Buffer.from(lines[3] ?? '', 'base64');
  if (sig.length !== 74 || globalSig.length !== 64) throw new MinisignError('malformed signature file');
  const alg = sig.subarray(0, 2).toString('latin1');
  if (alg !== 'Ed' && alg !== 'ED') throw new MinisignError(`unsupported signature algorithm ${alg}`);
  if (!sig.subarray(2, 10).equals(pub.keyId)) {
    throw new MinisignError(
      `signed by key ${sig.subarray(2, 10).toString('hex').toUpperCase()}, expected ${pub.keyId.toString('hex').toUpperCase()}`,
    );
  }
  const signature = sig.subarray(10);
  const key = toKeyObject(pub.key);
  const prehashed = alg === 'ED';
  const message = prehashed ? createHash('blake2b512').update(data).digest() : data;
  if (!verify(null, message, key, signature)) throw new MinisignError('signature verification failed');
  if (!verify(null, Buffer.concat([signature, Buffer.from(trustedComment, 'utf8')]), key, globalSig)) {
    throw new MinisignError('trusted comment signature verification failed');
  }
  return { trustedComment, prehashed };
}
