import { X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  caFingerprint,
  isLanHost,
  normalizeBoxUrl,
  normalizeFingerprint,
  parseFetchedCa,
  plaintextWarning,
  prettyFingerprint,
} from '../src/commands/auth.js';
import { EXIT } from '../src/exit.js';
import { type FakeCore, ot, startFakeCore, type TestEnv, testEnv } from './helpers.js';

let core: FakeCore | undefined;
let t: TestEnv | undefined;
afterEach(async () => {
  await core?.close();
  t?.cleanup();
  core = undefined;
  t = undefined;
});

const key = (id: string, k: string) => ({
  id,
  label: 'ot CLI (testhost)',
  scopes: ['api', 'admin', 'infer', 'mcp'],
  prefix: k.slice(0, 8),
  created_at: 1,
  last_used_at: null,
  revoked_at: null,
  key: k,
});

async function box() {
  let minted = 0;
  core = await startFakeCore({
    apiKey: 'otk_minted_1',
    handlers: {
      'GET /auth/status': (r) => ({
        json: {
          setup_complete: true,
          authenticated: r.headers.authorization === 'Bearer otk_minted_1',
          device_id: null,
        },
      }),
      'POST /auth/login': (r) =>
        (r.body as { passphrase: string }).passphrase === 'correct horse'
          ? {
              json: { session: { device_id: 'dev-1', expires_at: 2_000_000_000_000 } },
              headers: { 'set-cookie': 'ot_session=abc; HttpOnly; Path=/' },
            }
          : { status: 401, json: { error: { code: 'bad_passphrase', message: 'wrong passphrase' } } },
      'POST /api-keys': () => ({ status: 201, json: key(`key-${++minted}`, 'otk_minted_1') }),
      'POST /auth/logout': () => ({ json: { ok: true } }),
      'DELETE /api-keys/:id': () => ({ json: { ok: true } }),
    },
  });
  return core;
}

describe('normalizeBoxUrl', () => {
  it('maps hosts to the LAN port and loopback to core', () => {
    expect(normalizeBoxUrl('opentruffle.local')).toBe('https://opentruffle.local:7443');
    expect(normalizeBoxUrl('box.tail1234.ts.net:443')).toBe('https://box.tail1234.ts.net:443');
    expect(normalizeBoxUrl('localhost')).toBe('http://localhost:7300');
    expect(normalizeBoxUrl('192.168.1.5:7300')).toBe('http://192.168.1.5:7300');
    expect(normalizeBoxUrl('https://x.example/')).toBe('https://x.example');
    expect(normalizeBoxUrl('unix:/run/ot.sock')).toBe('unix:/run/ot.sock');
    expect(() => normalizeBoxUrl('ftp://x')).toThrow(/scheme/);
  });

  it('only auto-trusts the local CA for LAN hosts', () => {
    for (const h of [
      'opentruffle.local',
      'localhost',
      '127.0.0.1',
      '10.0.0.4',
      '172.20.1.1',
      '192.168.1.5',
      '100.101.1.2',
      '[::1]',
      'fd12::1',
    ]) {
      expect(isLanHost(h), h).toBe(true);
    }
    for (const h of ['box.tail1234.ts.net', 'example.com', '8.8.8.8', '172.32.0.1', '2001:db8::1']) {
      expect(isLanHost(h), h).toBe(false);
    }
  });
});

describe('signing in over plain HTTP', () => {
  it('warns only when the passphrase would cross the network in clear text', () => {
    for (const url of ['http://192.168.1.5:7300', 'http://opentruffle.local:7300', 'http://[fd12::1]:7300']) {
      expect(plaintextWarning(url), url).toMatch(/not encrypted/);
    }
    for (const url of [
      'http://127.0.0.1:7300',
      'http://localhost:7300',
      'http://[::1]:7300',
      'https://192.168.1.5:7443',
      'unix:/run/ot.sock',
    ]) {
      expect(plaintextWarning(url), url).toBeNull();
    }
  });

  it('says so on stderr before it contacts the box, and stays quiet on loopback', async () => {
    // `.invalid` never resolves (RFC 6761), so nothing is sent: the warning must already be out.
    t = testEnv({ stdin: 'otk_whatever\n' });
    const remote = await ot(t, 'login', 'http://box.invalid:7300', '--api-key-stdin', '--json');
    expect(remote.code).not.toBe(0);
    expect(remote.err).toMatch(/http:\/\/box\.invalid:7300 is not encrypted/);
    expect(() => JSON.parse(remote.out)).not.toThrow();
    t.cleanup();

    const local = await box();
    t = testEnv({ env: { OT_URL: local.url }, answers: ['correct horse'] });
    const r = await ot(t, 'login', '--json');
    expect(r.code).toBe(0);
    expect(r.err).not.toMatch(/not encrypted/);
  });
});

describe('login token and CA fingerprints', () => {
  it('uses the session token from the login body when no cookie is set', async () => {
    core = await startFakeCore({
      apiKey: 'otk_minted_1',
      handlers: {
        'GET /auth/status': () => ({ json: { setup_complete: true, authenticated: false, device_id: null } }),
        'POST /auth/login': (r) => {
          expect((r.body as { return_token?: boolean }).return_token).toBe(true);
          return { json: { session: { device_id: 'dev-1', expires_at: 2_000_000_000_000 }, token: 'tok-xyz' } };
        },
        'POST /api-keys': () => ({ status: 201, json: key('key-1', 'otk_minted_1') }),
        'POST /auth/logout': () => ({ json: { ok: true } }),
      },
    });
    t = testEnv({ env: { OT_URL: core.url }, answers: ['correct horse'] });
    const r = await ot(t, 'login', '--json');
    expect(r.code).toBe(0);
    expect(core.callsTo('POST /api-keys')[0]!.headers.cookie).toBe('ot_session=tok-xyz');
  });

  it('normalizes fingerprints the way Settings and openssl print them', () => {
    const hex = 'ab'.repeat(32);
    expect(normalizeFingerprint(`SHA256:${'AB:'.repeat(31)}AB`)).toBe(hex);
    expect(normalizeFingerprint(hex.toUpperCase())).toBe(hex);
  });
});

describe('ot login / whoami / logout', () => {
  it('signs in, mints a key, stores it 0600 and signs the session out', async () => {
    const core = await box();
    t = testEnv({ env: { OT_URL: core.url }, answers: ['correct horse'] });
    const r = await ot(t, 'login', '--json');
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({ ok: true, url: core.url, key_id: 'key-1' });
    const file = join(t.dir, 'cli.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
      url: core.url,
      api_key: 'otk_minted_1',
      key_id: 'key-1',
    });
    expect(core.callsTo('POST /api-keys')[0]!.body).toEqual({
      label: 'ot CLI (testhost)',
      scopes: ['api', 'admin', 'infer', 'mcp'],
    });
    expect(core.callsTo('POST /api-keys')[0]!.headers.cookie).toBe('ot_session=abc');
    expect(core.callsTo('POST /auth/logout')).toHaveLength(1);
    expect(core.callsTo('POST /auth/login')[0]!.body).toMatchObject({ device_name: 'ot CLI on testhost' });

    // The stored key is used from now on, without OT_URL.
    const env2 = { ...t.deps.env };
    delete env2.OT_URL;
    t.deps.env = env2;
    const w = await ot(t, 'whoami', '--json');
    expect(w.code).toBe(0);
    expect(w.json()).toMatchObject({ url: core.url, authenticated: true, key_id: 'key-1' });

    const out = await ot(t, 'logout', '--json');
    expect(out.json()).toMatchObject({ ok: true, revoked: true });
    expect(core.callsTo('DELETE /api-keys/:id')[0]!.params.id).toBe('key-1');
    expect(existsSync(file)).toBe(false);
    expect((await ot(t, 'whoami')).code).toBe(EXIT.auth);
  });

  it('exits 3 on a wrong passphrase and 2 without a terminal', async () => {
    const core = await box();
    t = testEnv({ env: { OT_URL: core.url }, answers: ['wrong'] });
    const r = await ot(t, 'login');
    expect(r.code).toBe(EXIT.auth);
    expect(r.err).toMatch(/wrong passphrase/);
    const t2 = testEnv({ env: { OT_URL: core.url } });
    expect((await ot(t2, 'login')).code).toBe(EXIT.usage);
    t2.cleanup();
  });

  it('accepts an existing key on stdin', async () => {
    const core = await box();
    t = testEnv({ stdin: 'otk_minted_1\n' });
    const r = await ot(t, 'login', core.url, '--api-key-stdin');
    expect(r.code).toBe(0);
    expect(JSON.parse(readFileSync(join(t.dir, 'cli.json'), 'utf8'))).toMatchObject({ api_key: 'otk_minted_1' });
    expect(core.callsTo('POST /auth/login')).toHaveLength(0);

    const bad = testEnv({ stdin: 'nope' });
    expect((await ot(bad, 'login', core.url, '--api-key-stdin')).code).toBe(EXIT.auth);
    bad.cleanup();
  });

  it('never sends a stored key to another host', async () => {
    const core = await box();
    t = testEnv({ stdin: 'otk_minted_1' });
    await ot(t, 'login', core.url, '--api-key-stdin');
    const other = await startFakeCore({ handlers: {} });
    const r = await ot(t, 'convo', '--url', other.url, 'hello');
    expect(r.code).toBe(EXIT.auth);
    expect(other.calls).toHaveLength(0);
    await other.close();
  });

  it('connect probes the box first and reports an unreachable one as 75', async () => {
    t = testEnv({ answers: ['x'] });
    const r = await ot(t, 'connect', '127.0.0.1:1', '--json');
    expect(r.code).toBe(EXIT.tempfail);
  });
});

const tls = (f: string) => readFileSync(join(import.meta.dirname, 'fixtures', 'tls', f), 'utf8');

describe('LAN CA trust on first use (--ca-fingerprint / --fetch-ca)', () => {
  const boxCa = tls('box-ca.crt');
  const otherCa = tls('other-ca.crt');
  const boxFp = caFingerprint(boxCa);

  /** An HTTPS box whose certificate the box CA signed; `caBody` is what GET /system/lan/ca.crt sends. */
  async function tlsBox(caBody: string) {
    core = await startFakeCore({
      apiKey: 'otk_minted_1',
      tls: { key: tls('server.key'), cert: tls('server.crt') },
      handlers: {
        'GET /system/lan/ca.crt': () => ({ raw: caBody, contentType: 'application/x-pem-file' }),
        'GET /auth/status': () => ({ json: { setup_complete: true, authenticated: false, device_id: null } }),
        'POST /auth/login': () => ({
          json: { session: { device_id: 'dev-1', expires_at: 2_000_000_000_000 }, token: 'tok-1' },
        }),
        'POST /api-keys': () => ({ status: 201, json: key('key-1', 'otk_minted_1') }),
        'POST /auth/logout': () => ({ json: { ok: true } }),
      },
    });
    return core;
  }
  const savedCa = () => join(t!.dir, 'ca-127.0.0.1.crt');

  it('pins the CA when the fingerprint matches and saves only that certificate', async () => {
    const c = await tlsBox(boxCa);
    t = testEnv({ stdin: 'correct horse' });
    const r = await ot(t, 'login', c.url, '--ca-fingerprint', prettyFingerprint(boxFp), '--passphrase-stdin', '--json');
    expect(r.code, r.err).toBe(0);
    expect(readFileSync(savedCa(), 'utf8')).toBe(new X509Certificate(boxCa).toString());
    expect(JSON.parse(readFileSync(join(t.dir, 'cli.json'), 'utf8'))).toMatchObject({ ca_file: savedCa() });
    expect(c.callsTo('POST /api-keys')).toHaveLength(1);
  });

  it('refuses a CA whose fingerprint does not match', async () => {
    const c = await tlsBox(otherCa);
    t = testEnv({ stdin: 'correct horse' });
    const r = await ot(t, 'login', c.url, '--ca-fingerprint', boxFp, '--passphrase-stdin');
    expect(r.code).toBe(EXIT.auth);
    expect(r.err).toMatch(/not the one given/);
    expect(existsSync(savedCa())).toBe(false);
    expect(c.callsTo('POST /auth/login')).toHaveLength(0);
  });

  it('refuses a bundle that adds another CA behind the matching one', async () => {
    const c = await tlsBox(`${boxCa}${otherCa}`);
    t = testEnv({ stdin: 'correct horse' });
    const r = await ot(t, 'login', c.url, '--ca-fingerprint', boxFp, '--passphrase-stdin');
    expect(r.code).toBe(EXIT.auth);
    expect(r.err).toMatch(/more than one certificate/);
    expect(existsSync(savedCa())).toBe(false);
    expect(c.callsTo('POST /auth/login')).toHaveLength(0);
  });

  it('refuses the bundle with --fetch-ca too, before asking', async () => {
    const c = await tlsBox(`${boxCa}${otherCa}`);
    t = testEnv({ answers: ['y'], stdin: 'correct horse' });
    const r = await ot(t, 'login', c.url, '--fetch-ca', '--passphrase-stdin');
    expect(r.code).toBe(EXIT.auth);
    expect(t.io.asked).toEqual([]);
    expect(existsSync(savedCa())).toBe(false);
  });

  it('checks what the box sent: one certificate, a CA, nothing else', () => {
    expect(parseFetchedCa(boxCa).fp).toBe(boxFp);
    expect(() => parseFetchedCa(`${boxCa}${otherCa}`)).toThrow(/more than one/);
    expect(() => parseFetchedCa(`${boxCa}\n-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n`)).toThrow(
      /more than one/,
    );
    expect(() => parseFetchedCa(`junk before\n${boxCa}`)).toThrow(/more than one/);
    expect(() => parseFetchedCa(tls('server.crt'))).toThrow(/not a certificate authority/);
    expect(() => parseFetchedCa('not a certificate')).toThrow(/valid CA certificate/);
  });

  it('`ot status` on the box prints the CA fingerprint from disk without a login', async () => {
    core = await startFakeCore({
      handlers: {
        'GET /auth/status': () => ({ json: { setup_complete: true, authenticated: false, device_id: null } }),
      },
    });
    t = testEnv({ env: { OT_URL: core.url } });
    const dir = join(t.deps.sysRoot, 'etc', 'opentruffle', 'tls');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'ca.crt'), boxCa);
    const r = await ot(t, 'status');
    expect(r.code).toBe(0);
    expect(r.out).toContain(`lan ca       SHA-256 ${prettyFingerprint(boxFp)}`);
    const j = await ot(t, 'status', '--json');
    expect(j.json()).toMatchObject({ lan_ca_sha256: boxFp });
  });
});
