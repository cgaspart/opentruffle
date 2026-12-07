import { createDecipheriv, createECDH, createHash, createPublicKey, hkdfSync, randomBytes, verify } from 'node:crypto';
import { type Db, dbMigrationSource, migrate, openDb } from '@opentruffle/db';
import {
  createEventBus,
  createFakeClock,
  createJobQueue,
  createMemoryLogger,
  createSettings,
  type EventBusControl,
  type FakeClock,
} from '@opentruffle/kernel';
import {
  type BusEvent,
  type JobQueueControl,
  type KernelDeps,
  OtConfig,
  type SettingsRepo,
  type Vault,
} from '@opentruffle/shared';
import { notifyMigrationSource } from '../src/index.js';

export interface Harness extends KernelDeps {
  db: Db;
  bus: EventBusControl;
  jobs: JobQueueControl;
  clock: FakeClock;
  settings: SettingsRepo;
  events: BusEvent[];
}

/** In-memory DB with the core schema plus notify's migrations, a fake clock and a real job queue. */
export function harness(start = Date.UTC(2026, 11, 8, 12, 0)): Harness {
  const db = openDb();
  migrate(db, { sources: [dbMigrationSource(), notifyMigrationSource()] });
  const clock = createFakeClock(start);
  const { log } = createMemoryLogger('silent');
  const bus = createEventBus({ db, clock });
  const jobs = createJobQueue({ db, clock, log });
  const settings = createSettings({ db, clock });
  const config = OtConfig.parse({ server: { public_url: 'https://box.example.ts.net' } });
  const events: BusEvent[] = [];
  bus.on('*', (e) => events.push(e));
  return { db, bus, jobs, clock, settings, config, log, events };
}

export function addDevice(db: Db, id: string, o: { notify?: boolean; createdAt?: number } = {}): void {
  db.prepare('INSERT INTO devices(id, name, user_agent, notify, created_at) VALUES (?, ?, ?, ?, ?)').run(
    id,
    `Device ${id}`,
    'test-agent',
    o.notify === false ? 0 : 1,
    o.createdAt ?? 1,
  );
}

/** A user agent's push keys, as a browser would generate for PushManager.subscribe(). */
export interface BrowserKeys {
  ecdh: ReturnType<typeof createECDH>;
  p256dh: string;
  auth: string;
  authSecret: Buffer;
}

export function browserKeys(): BrowserKeys {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const authSecret = randomBytes(16);
  return {
    ecdh,
    p256dh: ecdh.getPublicKey().toString('base64url'),
    auth: authSecret.toString('base64url'),
    authSecret,
  };
}

/**
 * Decrypt an RFC 8291 (`aes128gcm`, RFC 8188 framing) Web Push message with the user agent's
 * keys — independent of the library that encrypted it.
 */
export function decryptAes128gcm(body: Buffer, keys: BrowserKeys): string {
  const salt = body.subarray(0, 16);
  const rs = body.readUInt32BE(16);
  const idlen = body[20]!;
  const asPublic = body.subarray(21, 21 + idlen);
  const ciphertext = body.subarray(21 + idlen);
  if (ciphertext.length > rs) throw new Error('more than one record');
  const uaPublic = keys.ecdh.getPublicKey();
  const ecdhSecret = keys.ecdh.computeSecret(asPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', ecdhSecret, keys.authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const padded = Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - 16)), decipher.final()]);
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end--;
  if (padded[end] !== 0x02) throw new Error('missing last-record padding delimiter');
  return padded.subarray(0, end).toString('utf8');
}

/** Verify an RFC 8292 `Authorization: vapid t=<jwt>, k=<key>` header; returns the JWT claims. */
export function verifyVapid(header: string, expectedPublicKey: string): Record<string, unknown> {
  const m = /^vapid t=([^,\s]+),\s*k=([A-Za-z0-9_-]+)$/.exec(header);
  if (!m) throw new Error(`not a vapid authorization header: ${header}`);
  const [, jwt, k] = m;
  if (k !== expectedPublicKey) throw new Error('vapid k does not match the server public key');
  const [h, p, s] = jwt!.split('.');
  const raw = Buffer.from(k, 'base64url');
  const key = createPublicKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: raw.subarray(1, 33).toString('base64url'),
      y: raw.subarray(33).toString('base64url'),
    },
    format: 'jwk',
  });
  const ok = verify(
    'sha256',
    Buffer.from(`${h}.${p}`),
    { key, dsaEncoding: 'ieee-p1363' },
    Buffer.from(s!, 'base64url'),
  );
  if (!ok) throw new Error('vapid JWT signature invalid');
  const header0 = JSON.parse(Buffer.from(h!, 'base64url').toString()) as { alg: string };
  if (header0.alg !== 'ES256') throw new Error(`unexpected alg ${header0.alg}`);
  return JSON.parse(Buffer.from(p!, 'base64url').toString()) as Record<string, unknown>;
}

/** In-memory Vault. */
export function memoryVault(initial: Record<string, Record<string, unknown>> = {}): Vault & {
  data: Map<string, Record<string, unknown>>;
} {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get: async (ref) => data.get(ref) ?? null,
    put: async (ref, value) => {
      data.set(ref, value);
    },
    delete: async (ref) => {
      data.delete(ref);
    },
  };
}

export interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Buffer;
  json(): unknown;
}

export type FetchHandler = (call: FetchCall) => Response | Promise<Response>;

/** A fetch stub routing by URL prefix; records every call. Unrouted URLs throw (network error). */
export function fakeFetch(routes: Record<string, FetchHandler>): typeof fetch & { calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const body =
      init.body === undefined || init.body === null ? Buffer.alloc(0) : Buffer.from(init.body as Uint8Array | string);
    const call: FetchCall = {
      url,
      method: init.method ?? 'GET',
      headers,
      body,
      json: () => JSON.parse(body.toString('utf8')),
    };
    calls.push(call);
    const prefix = Object.keys(routes)
      .filter((p) => url.startsWith(p))
      .sort((a, b) => b.length - a.length)[0];
    if (!prefix) throw new TypeError(`fetch failed: no route for ${url}`);
    return routes[prefix]!(call);
  }) as typeof fetch & { calls: FetchCall[] };
  fn.calls = calls;
  return fn;
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

export const sha = (s: string) => createHash('sha256').update(s).digest('hex');
