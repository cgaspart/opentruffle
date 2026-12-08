import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  hkdfSync,
  type KeyObject,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

// ---------------------------------------------------------------------------
// age v1 (https://age-encryption.org/v1) with X25519 recipients — just enough to read and write
// the vault file (`vault/vault.age`, §2.3) in a format the `age` CLI can also open:
//   age -d -i <(echo AGE-SECRET-KEY-1…) vault.age
// ---------------------------------------------------------------------------

const INTRO = 'age-encryption.org/v1';
const X25519_INFO = 'age-encryption.org/v1/X25519';
const CHUNK = 64 * 1024;
const TAG = 16;

export class AgeError extends Error {
  override name = 'AgeError';
}

// --- bech32 (BIP 173) --------------------------------------------------------------

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i]!;
  }
  return chk >>> 0;
}

const hrpExpand = (hrp: string) => [
  ...[...hrp].map((c) => c.charCodeAt(0) >> 5),
  0,
  ...[...hrp].map((c) => c.charCodeAt(0) & 31),
];

function convertBits(data: Uint8Array | number[], from: number, to: number, pad: boolean): number[] {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  const maxv = (1 << to) - 1;
  for (const value of data) {
    acc = (acc << from) | value;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & maxv);
    }
  }
  if (pad) {
    if (bits > 0) out.push((acc << (to - bits)) & maxv);
  } else if (bits >= from || ((acc << (to - bits)) & maxv) !== 0) {
    throw new AgeError('invalid bech32 padding');
  }
  return out;
}

export function bech32Encode(hrp: string, data: Uint8Array): string {
  const lower = hrp.toLowerCase();
  const words = convertBits(data, 8, 5, true);
  const mod = polymod([...hrpExpand(lower), ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = Array.from({ length: 6 }, (_, i) => (mod >>> (5 * (5 - i))) & 31);
  return `${lower}1${[...words, ...checksum].map((w) => CHARSET[w]).join('')}`;
}

export function bech32Decode(s: string): { hrp: string; data: Buffer } {
  if (s !== s.toLowerCase() && s !== s.toUpperCase()) throw new AgeError('mixed-case bech32 string');
  const str = s.toLowerCase();
  const pos = str.lastIndexOf('1');
  if (pos < 1 || pos + 7 > str.length) throw new AgeError('malformed bech32 string');
  const hrp = str.slice(0, pos);
  const words: number[] = [];
  for (const c of str.slice(pos + 1)) {
    const v = CHARSET.indexOf(c);
    if (v < 0) throw new AgeError('invalid bech32 character');
    words.push(v);
  }
  if (polymod([...hrpExpand(hrp), ...words]) !== 1) throw new AgeError('bad bech32 checksum');
  return { hrp, data: Buffer.from(convertBits(words.slice(0, -6), 5, 8, false)) };
}

// --- X25519 keys -------------------------------------------------------------------

const PKCS8_X25519 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SPKI_X25519 = Buffer.from('302a300506032b656e032100', 'hex');

const privateKeyObject = (secret: Buffer): KeyObject =>
  createPrivateKey({ key: Buffer.concat([PKCS8_X25519, secret]), format: 'der', type: 'pkcs8' });
const publicKeyObject = (pub: Buffer): KeyObject =>
  createPublicKey({ key: Buffer.concat([SPKI_X25519, pub]), format: 'der', type: 'spki' });
const rawPublic = (k: KeyObject): Buffer => (k.export({ format: 'der', type: 'spki' }) as Buffer).subarray(-32);

export function x25519Public(secret: Buffer): Buffer {
  if (secret.length !== 32) throw new AgeError('X25519 secret must be 32 bytes');
  return rawPublic(createPublicKey(privateKeyObject(secret)));
}

/** `AGE-SECRET-KEY-1…` for a 32-byte X25519 secret. */
export const encodeIdentity = (secret: Buffer): string => bech32Encode('age-secret-key-', secret).toUpperCase();
/** `age1…` recipient for a 32-byte X25519 secret. */
export const encodeRecipient = (secret: Buffer): string => bech32Encode('age', x25519Public(secret));

export function decodeIdentity(s: string): Buffer {
  const { hrp, data } = bech32Decode(s.trim());
  if (hrp !== 'age-secret-key-' || data.length !== 32) throw new AgeError('not an age X25519 identity');
  return data;
}

export function decodeRecipient(s: string): Buffer {
  const { hrp, data } = bech32Decode(s.trim());
  if (hrp !== 'age' || data.length !== 32) throw new AgeError('not an age X25519 recipient');
  return data;
}

// --- helpers -----------------------------------------------------------------------

const b64 = (b: Buffer) => b.toString('base64').replace(/=+$/, '');
function unb64(s: string): Buffer {
  if (!/^[A-Za-z0-9+/]*$/.test(s)) throw new AgeError('invalid base64 in header');
  const b = Buffer.from(s, 'base64');
  if (b64(b) !== s) throw new AgeError('non-canonical base64 in header');
  return b;
}
const hkdf = (ikm: Buffer, salt: Buffer, info: string, len = 32) =>
  Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from(info), len));

function aead(key: Buffer, nonce: Buffer, data: Buffer): Buffer {
  const c = createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: TAG });
  return Buffer.concat([c.update(data), c.final(), c.getAuthTag()]);
}

function unaead(key: Buffer, nonce: Buffer, data: Buffer): Buffer {
  if (data.length < TAG) throw new AgeError('ciphertext too short');
  const d = createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: TAG });
  d.setAuthTag(data.subarray(data.length - TAG));
  try {
    return Buffer.concat([d.update(data.subarray(0, data.length - TAG)), d.final()]);
  } catch {
    throw new AgeError('decryption failed (wrong key or corrupted file)');
  }
}

/** Stanza body: base64 wrapped at 64 columns; the last line is always shorter than 64. */
function wrapBody(body: Buffer): string {
  const s = b64(body);
  const lines: string[] = [];
  for (let i = 0; i < s.length; i += 64) lines.push(s.slice(i, i + 64));
  if (s.length % 64 === 0) lines.push('');
  return lines.join('\n');
}

const streamNonce = (counter: number, last: boolean) => {
  const n = Buffer.alloc(12);
  n.writeUIntBE(counter, 5, 6);
  n[11] = last ? 1 : 0;
  return n;
};

// --- encrypt / decrypt -------------------------------------------------------------

/** Encrypt to one or more X25519 recipients (32-byte public keys). */
export function ageEncrypt(plaintext: Buffer, recipients: Buffer[]): Buffer {
  if (!recipients.length) throw new AgeError('no recipients');
  const fileKey = randomBytes(16);
  const stanzas = recipients.map((pub) => {
    const eph = randomBytes(32);
    const ephShare = x25519Public(eph);
    let shared: Buffer;
    try {
      shared = diffieHellman({ privateKey: privateKeyObject(eph), publicKey: publicKeyObject(pub) });
    } catch {
      throw new AgeError('invalid or low-order recipient key');
    }
    if (shared.every((b) => b === 0)) throw new AgeError('low-order recipient key');
    const wrapKey = hkdf(shared, Buffer.concat([ephShare, pub]), X25519_INFO);
    return `-> X25519 ${b64(ephShare)}\n${wrapBody(aead(wrapKey, Buffer.alloc(12), fileKey))}`;
  });
  const headerNoMac = `${INTRO}\n${stanzas.join('\n')}\n---`;
  const mac = createHmac('sha256', hkdf(fileKey, Buffer.alloc(0), 'header'))
    .update(headerNoMac)
    .digest();
  const header = Buffer.from(`${headerNoMac} ${b64(mac)}\n`);

  const nonce = randomBytes(16);
  const payloadKey = hkdf(fileKey, nonce, 'payload');
  const chunks: Buffer[] = [header, nonce];
  const n = Math.max(1, Math.ceil(plaintext.length / CHUNK));
  for (let i = 0; i < n; i++) {
    chunks.push(aead(payloadKey, streamNonce(i, i === n - 1), plaintext.subarray(i * CHUNK, (i + 1) * CHUNK)));
  }
  return Buffer.concat(chunks);
}

/** Decrypt with an X25519 identity (32-byte secret). */
export function ageDecrypt(file: Buffer, secret: Buffer): Buffer {
  // Parse the text header line by line.
  let off = 0;
  const readLine = (): string => {
    const nl = file.indexOf(0x0a, off);
    if (nl < 0) throw new AgeError('truncated header');
    const line = file.subarray(off, nl).toString('latin1');
    off = nl + 1;
    return line;
  };
  if (readLine() !== INTRO) throw new AgeError('not an age v1 file');
  const stanzas: { type: string; args: string[]; body: Buffer }[] = [];
  let macLine = '';
  for (;;) {
    const line = readLine();
    if (line.startsWith('--- ')) {
      macLine = line;
      break;
    }
    if (!line.startsWith('-> ')) throw new AgeError('malformed header');
    const [type, ...args] = line.slice(3).split(' ');
    const bodyParts: string[] = [];
    for (;;) {
      const b = readLine();
      bodyParts.push(b);
      if (b.length < 64) break;
    }
    stanzas.push({ type: type!, args, body: unb64(bodyParts.join('')) });
  }
  const headerNoMac = file.subarray(0, off - macLine.length - 1 + 3);
  const mac = unb64(macLine.slice(4));

  const pub = x25519Public(secret);
  let fileKey: Buffer | undefined;
  for (const s of stanzas) {
    if (s.type !== 'X25519') continue;
    if (s.args.length !== 1 || s.body.length !== 32) throw new AgeError('malformed X25519 stanza');
    const ephShare = unb64(s.args[0]!);
    if (ephShare.length !== 32) throw new AgeError('malformed X25519 stanza');
    let shared: Buffer;
    try {
      shared = diffieHellman({ privateKey: privateKeyObject(secret), publicKey: publicKeyObject(ephShare) });
    } catch {
      throw new AgeError('invalid or low-order X25519 share');
    }
    if (shared.every((b) => b === 0)) throw new AgeError('low-order X25519 share');
    const wrapKey = hkdf(shared, Buffer.concat([ephShare, pub]), X25519_INFO);
    try {
      fileKey = unaead(wrapKey, Buffer.alloc(12), s.body);
      break;
    } catch {
      // Not for this identity; try the next stanza.
    }
  }
  if (!fileKey) throw new AgeError('no identity matched any of the file recipients');
  const expected = createHmac('sha256', hkdf(fileKey, Buffer.alloc(0), 'header'))
    .update(headerNoMac)
    .digest();
  if (expected.length !== mac.length || !timingSafeEqual(expected, mac)) throw new AgeError('header MAC mismatch');

  const nonce = file.subarray(off, off + 16);
  if (nonce.length !== 16) throw new AgeError('truncated payload');
  off += 16;
  const payloadKey = hkdf(fileKey, nonce, 'payload');
  const body = file.subarray(off);
  const out: Buffer[] = [];
  const step = CHUNK + TAG;
  const n = Math.max(1, Math.ceil(body.length / step));
  for (let i = 0; i < n; i++) {
    const last = i === n - 1;
    const chunk = body.subarray(i * step, (i + 1) * step);
    const pt = unaead(payloadKey, streamNonce(i, last), chunk);
    if (last && pt.length === 0 && i > 0) throw new AgeError('empty final chunk');
    out.push(pt);
  }
  return Buffer.concat(out);
}
