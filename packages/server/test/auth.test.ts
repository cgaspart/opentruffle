import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { migrate, openDb } from '@opentruffle/db';
import { createFakeClock, createSettings, type FakeClock } from '@opentruffle/kernel';
import type { SqlDb } from '@opentruffle/shared';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  ApiKeyStore,
  type AuthEnv,
  authMiddleware,
  authorize,
  authRequirement,
  createAuthServices,
  deviceNameFromUserAgent,
  generateRecoveryCode,
  hashPassphrase,
  identify,
  normalizeRecoveryCode,
  PassphraseStore,
  type Principal,
  RECENT_SIGN_IN_MS,
  RecoveryCodes,
  readSessionCookie,
  SESSION_TTL_MS,
  SessionStore,
  sessionCookie,
} from '../src/auth/index.js';
import { migrationSources } from '../src/core.js';
import { HttpError } from '../src/http-util.js';
import { authRoutes } from '../src/routes/auth.js';
import { createServerState } from '../src/state.js';
import { FAST_ARGON2 } from './helpers.js';

function freshDb(clock: FakeClock): SqlDb {
  const db = openDb();
  migrate(db, { sources: migrationSources(), now: () => clock.now() });
  return db;
}

describe('passphrase (argon2id)', () => {
  let clock: FakeClock;
  let store: PassphraseStore;
  beforeEach(() => {
    clock = createFakeClock();
    store = new PassphraseStore(freshDb(clock), clock, FAST_ARGON2);
  });

  it('hashes with argon2id', async () => {
    expect(await hashPassphrase('x', FAST_ARGON2)).toMatch(/^\$argon2id\$/);
  });

  it('verifies only the current passphrase and treats NFKC forms as equal', async () => {
    expect(store.exists()).toBe(false);
    expect(await store.verify('anything')).toBe(false);
    await store.set('ﬁsh and chips');
    expect(store.exists()).toBe(true);
    expect(await store.verify('fish and chips')).toBe(true);
    expect(await store.verify('fish and chip')).toBe(false);
    await store.set('second one');
    expect(await store.verify('fish and chips')).toBe(false);
    expect(await store.verify('second one')).toBe(true);
  });
});

describe('recovery codes', () => {
  let codes: RecoveryCodes;
  beforeEach(() => {
    const clock = createFakeClock();
    codes = new RecoveryCodes(freshDb(clock), clock);
  });

  it('generates readable 12-symbol codes', () => {
    const c = generateRecoveryCode();
    expect(c).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(normalizeRecoveryCode(' ab-cd o il ')).toBe('ABCD011');
  });

  it('each code works exactly once, regardless of case and dashes', () => {
    const list = codes.regenerate();
    expect(list).toHaveLength(10);
    expect(new Set(list).size).toBe(10);
    expect(codes.remaining()).toBe(10);
    const first = list[0]!;
    expect(codes.consume(first.toLowerCase().replace(/-/g, ' '))).toBe(true);
    expect(codes.consume(first)).toBe(false);
    expect(codes.remaining()).toBe(9);
    expect(codes.consume('0000-0000-0000')).toBe(false);
    expect(codes.consume('short')).toBe(false);
  });

  it('regenerating revokes the old set', () => {
    const old = codes.regenerate();
    codes.regenerate();
    expect(codes.consume(old[1]!)).toBe(false);
    expect(codes.remaining()).toBe(10);
  });
});

describe('sessions', () => {
  let clock: FakeClock;
  let sessions: SessionStore;
  beforeEach(() => {
    clock = createFakeClock();
    sessions = new SessionStore(freshDb(clock), clock);
  });

  it('resolves, slides forward after half its life, and expires', () => {
    const dev = sessions.createDevice('Phone', 'UA');
    const { token, info } = sessions.create(dev.id);
    expect(info.expires_at).toBe(clock.now() + SESSION_TTL_MS);
    expect(sessions.resolve(token)).toMatchObject({ deviceId: dev.id, refreshed: false });
    clock.advance(SESSION_TTL_MS / 2 + 1000);
    const slid = sessions.resolve(token)!;
    expect(slid.refreshed).toBe(true);
    expect(slid.expiresAt).toBe(clock.now() + SESSION_TTL_MS);
    clock.advance(SESSION_TTL_MS + 1);
    expect(sessions.resolve(token)).toBeNull();
    expect(sessions.resolve('nope')).toBeNull();
  });

  it('revokes one, all but one, and every session of a deleted device', () => {
    const a = sessions.createDevice('A', null);
    const b = sessions.createDevice('B', null);
    const s1 = sessions.create(a.id);
    const s2 = sessions.create(a.id);
    const s3 = sessions.create(b.id);
    sessions.revoke(s1.token);
    expect(sessions.resolve(s1.token)).toBeNull();
    const keep = sessions.resolve(s2.token)!;
    expect(sessions.revokeAllExcept(keep.id)).toBe(1);
    expect(sessions.resolve(s3.token)).toBeNull();
    expect(sessions.resolve(s2.token)).not.toBeNull();
    expect(sessions.deleteDevice(a.id)).toBe(true);
    expect(sessions.resolve(s2.token)).toBeNull();
    expect(sessions.devices().map((d) => d.name)).toEqual(['B']);
  });

  it('serialises and reads the cookie', () => {
    const c = sessionCookie('tok', { expiresAt: 61_000, now: 1000, secure: true });
    expect(c).toBe('ot_session=tok; Path=/; HttpOnly; SameSite=Lax; Max-Age=60; Secure');
    expect(readSessionCookie('a=1; ot_session=tok; b=2')).toBe('tok');
    expect(readSessionCookie('a=1')).toBeNull();
  });

  it('names devices from the user agent', () => {
    expect(
      deviceNameFromUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit Safari'),
    ).toMatch(/iPhone/);
    expect(deviceNameFromUserAgent(null)).toBeTruthy();
  });
});

describe('API keys', () => {
  let keys: ApiKeyStore;
  beforeEach(() => {
    const clock = createFakeClock();
    keys = new ApiKeyStore(freshDb(clock), clock);
  });

  it('stores only a hash, verifies the full key and honours revocation', () => {
    const k = keys.create('ot cli', ['api', 'api', 'infer']);
    expect(k.key.startsWith(`${k.prefix}_`)).toBe(true);
    expect(k.scopes).toEqual(['api', 'infer']);
    expect(keys.verify(k.key)).toEqual({ id: k.id, scopes: ['api', 'infer'] });
    expect(keys.verify(`${k.key}x`)).toBeNull();
    expect(keys.verify(`${k.prefix}_${'A'.repeat(43)}`)).toBeNull();
    expect(keys.verify('garbage')).toBeNull();
    expect(keys.list()[0]).not.toHaveProperty('key');
    expect(keys.revoke(k.id)).toBe(true);
    expect(keys.revoke(k.id)).toBe(false);
    expect(keys.verify(k.key)).toBeNull();
  });
});

describe('auth requirements', () => {
  it('maps contract routes, extras, /v1, /if2 and /mcp', () => {
    expect(authRequirement('GET', '/api/auth/status')).toBe('none');
    expect(authRequirement('POST', '/api/auth/login')).toBe('none');
    expect(authRequirement('GET', '/api/system/status')).toBe('session');
    expect(authRequirement('HEAD', '/api/system/status')).toBe('session');
    expect(authRequirement('GET', '/api/browser/profiles/abc')).toBe('session');
    // The OAuth client ID metadata document is fetched anonymously by authorization servers.
    expect(authRequirement('GET', '/api/oauth/client-metadata.json')).toBe('none');
    expect(authRequirement('HEAD', '/api/oauth/client-metadata.json')).toBe('none');
    expect(authRequirement('POST', '/api/oauth/client-metadata.json')).toBe('session');
    expect(authRequirement('GET', '/api/oauth/client-metadataXjson')).toBe('session');
    expect(authRequirement('POST', '/v1/chat/completions')).toBe('scope:infer');
    expect(authRequirement('POST', '/if2/v1/chat/completions')).toBe('scope:infer');
    expect(authRequirement('POST', '/mcp')).toBe('scope:mcp');
    expect(authRequirement('POST', '/api/shortcuts/ask')).toBe('scope:shortcuts');
    expect(authRequirement('GET', '/index.html')).toBe('none');
    expect(authRequirement('GET', '/assets/app.js')).toBe('none');
  });

  it('authorizes sessions everywhere and keys by scope; credential routes need admin', () => {
    const anon: Principal = { kind: 'anonymous' };
    const session: Principal = {
      kind: 'session',
      sessionId: 's',
      deviceId: 'd',
      token: 't',
      expiresAt: 0,
      createdAt: 0,
      refreshed: false,
    };
    const api: Principal = { kind: 'api_key', keyId: 'k', scopes: ['api'] };
    const shortcuts: Principal = { kind: 'api_key', keyId: 'k', scopes: ['shortcuts'] };
    const admin: Principal = { kind: 'api_key', keyId: 'k', scopes: ['admin'] };

    expect(authorize(anon, 'none', '/api/auth/status')).toBe(true);
    expect(authorize(anon, 'session', '/api/system/status')).toBe(false);
    expect(authorize(session, 'scope:mcp', '/mcp')).toBe(true);
    expect(authorize(api, 'session', '/api/system/status')).toBe(true);
    expect(authorize(api, 'session', '/api/api-keys')).toBe(false);
    expect(authorize(api, 'session', '/api/secrets/brave_api_key')).toBe(false);
    expect(authorize(admin, 'session', '/api/api-keys')).toBe(true);
    expect(authorize(api, 'scope:shortcuts', '/api/shortcuts/ask')).toBe(false);
    expect(authorize(shortcuts, 'scope:shortcuts', '/api/shortcuts/ask')).toBe(true);
    expect(authorize(shortcuts, 'session', '/api/system/status')).toBe(false);
    expect(authorize(admin, 'scope:infer', '/v1/models')).toBe(true);
  });
});

describe('auth middleware', () => {
  let clock: FakeClock;
  let app: Hono<AuthEnv>;
  let services: ReturnType<typeof createAuthServices>;
  let apiKeyHits: string[];

  beforeEach(() => {
    clock = createFakeClock();
    const db = freshDb(clock);
    services = createAuthServices(db, clock, createServerState(db, clock), {
      argon2: FAST_ARGON2,
      rpName: () => 'opentruffle',
    });
    apiKeyHits = [];
    app = new Hono<AuthEnv>();
    app.use(
      '*',
      authMiddleware({
        sessions: services.sessions,
        apiKeys: services.apiKeys,
        trustedOrigins: () => ['https://box.example.ts.net'],
        onApiKey: (path) => apiKeyHits.push(path),
        now: () => clock.now(),
      }),
    );
    app.get('/api/system/status', (c) => c.json({ who: c.get('principal').kind }));
    app.post('/api/system/backup', (c) => c.json({ ok: true }));
    app.get('/api/auth/status', (c) => c.json({ who: c.get('principal').kind }));
    app.post('/api/apps/context', (c) =>
      c.json({ who: c.get('principal').kind, auth: c.req.header('authorization') ?? null }, 202),
    );
  });

  const session = () => {
    const dev = services.sessions.createDevice('Phone', null);
    return services.sessions.create(dev.id).token;
  };

  it('identifies bearer keys before cookies and rejects bad keys outright', () => {
    const token = session();
    const key = services.apiKeys.create('k', ['api']).key;
    expect(identify(services, { cookie: `ot_session=${token}` })).toMatchObject({ kind: 'session' });
    expect(identify(services, { authorization: `Bearer ${key}`, cookie: `ot_session=${token}` })).toMatchObject({
      kind: 'api_key',
    });
    expect(identify(services, { authorization: 'Bearer otk_nope' })).toBe('invalid_key');
    expect(identify(services, {})).toEqual({ kind: 'anonymous' });
  });

  it('401 anonymous, 403 wrong scope, passes public routes', async () => {
    expect((await app.request('/api/system/status')).status).toBe(401);
    expect(await (await app.request('/api/auth/status')).json()).toEqual({ who: 'anonymous' });
    const bad = await app.request('/api/system/status', { headers: { authorization: 'Bearer otk_nope' } });
    expect(bad.status).toBe(401);
    expect(bad.headers.get('www-authenticate')).toBe('Bearer');
    const shortcuts = services.apiKeys.create('s', ['shortcuts']).key;
    const forbidden = await app.request('/api/system/status', { headers: { authorization: `Bearer ${shortcuts}` } });
    expect(forbidden.status).toBe(403);
    const api = services.apiKeys.create('a', ['api']).key;
    const ok = await app.request('/api/system/status', { headers: { authorization: `Bearer ${api}` } });
    expect(await ok.json()).toEqual({ who: 'api_key' });
    expect(apiKeyHits).toEqual(['/api/system/status']);
  });

  it('refuses cross-origin cookie writes but allows same-origin and trusted origins', async () => {
    const cookie = `ot_session=${session()}`;
    const post = (headers: Record<string, string>) =>
      app.request('http://127.0.0.1:7300/api/system/backup', { method: 'POST', headers: { cookie, ...headers } });
    expect((await post({ origin: 'https://evil.example' })).status).toBe(403);
    expect((await post({ 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await post({ origin: 'http://127.0.0.1:7300' })).status).toBe(200);
    expect((await post({ origin: 'https://box.example.ts.net' })).status).toBe(200);
    expect((await post({ 'sec-fetch-site': 'same-origin' })).status).toBe(200);
  });

  it('re-issues the cookie once the session slid forward', async () => {
    const token = session();
    const fresh = await app.request('/api/system/status', { headers: { cookie: `ot_session=${token}` } });
    expect(fresh.headers.get('set-cookie')).toBeNull();
    clock.advance(SESSION_TTL_MS / 2 + 1);
    const slid = await app.request('/api/system/status', { headers: { cookie: `ot_session=${token}` } });
    expect(slid.status).toBe(200);
    expect(slid.headers.get('set-cookie')).toMatch(
      new RegExp(`^ot_session=${token};.*Max-Age=${SESSION_TTL_MS / 1000}`),
    );
  });

  it('leaves app tokens on POST /api/apps/context to the apps router', async () => {
    const res = await app.request('/api/apps/context', {
      method: 'POST',
      headers: { authorization: 'Bearer ot_app_abc123', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ who: 'anonymous', auth: 'Bearer ot_app_abc123' });
    expect(apiKeyHits).toEqual([]);
    // Still only that route: the same token anywhere else is an invalid API key.
    const elsewhere = await app.request('/api/system/status', { headers: { authorization: 'Bearer ot_app_abc123' } });
    expect(elsewhere.status).toBe(401);
  });
});

describe('recent sign-in for recovery credentials', () => {
  let clock: FakeClock;
  let app: Hono<AuthEnv>;
  let services: ReturnType<typeof createAuthServices>;

  beforeEach(() => {
    clock = createFakeClock();
    const db = freshDb(clock);
    services = createAuthServices(db, clock, createServerState(db, clock), {
      argon2: FAST_ARGON2,
      rpName: () => 'opentruffle',
    });
    const now = () => clock.now();
    app = new Hono<AuthEnv>();
    app.onError((err) => {
      if (err instanceof HttpError) return err.toResponse();
      throw err;
    });
    app.use('*', authMiddleware({ sessions: services.sessions, apiKeys: services.apiKeys, now }));
    app.route('/api', authRoutes({ db, auth: services, settings: createSettings({ db, clock }), now }));
  });

  const post = (path: string, cookie: string, body?: unknown, origin = 'http://localhost:7300') =>
    app.request(`${origin}/api${path}`, {
      method: 'POST',
      headers: { ...(cookie ? { cookie } : {}), origin, 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  it('regenerates recovery codes and registers passkeys only right after signing in', async () => {
    const dev = services.sessions.createDevice('Phone', null);
    const cookie = `ot_session=${services.sessions.create(dev.id).token}`;
    const fresh = await post('/auth/recovery-codes', cookie);
    expect(fresh.status).toBe(200);
    expect(((await fresh.json()) as { recovery_codes: string[] }).recovery_codes).toHaveLength(10);
    expect((await post('/auth/passkey/register/options', cookie, {})).status).toBe(200);

    clock.advance(RECENT_SIGN_IN_MS + 1);
    const stale = await post('/auth/recovery-codes', cookie);
    expect(stale.status).toBe(403);
    expect(((await stale.json()) as { error: { code: string } }).error.code).toBe('reauth_required');
    expect((await post('/auth/passkey/register/options', cookie, {})).status).toBe(403);
    expect((await post('/auth/passkey/register/verify', cookie, { response: {} })).status).toBe(403);

    // Signing in again (here: a new session) unlocks them.
    const again = `ot_session=${services.sessions.create(dev.id).token}`;
    expect((await post('/auth/recovery-codes', again)).status).toBe(200);
  });

  it('rejects IP hosts for passkeys with an actionable localhost hint', async () => {
    const dev = services.sessions.createDevice('Desktop', null);
    const cookie = `ot_session=${services.sessions.create(dev.id).token}`;
    const ipRes = await post('/auth/passkey/register/options', cookie, {}, 'http://127.0.0.1:7300');
    expect(ipRes.status).toBe(400);
    expect(await ipRes.json()).toMatchObject({
      error: { code: 'passkey_invalid_host', message: expect.stringContaining('http://localhost:7300') },
    });

    const lanIpRes = await post('/auth/passkey/login/options', '', {}, 'https://192.168.1.50:7443');
    expect(lanIpRes.status).toBe(400);
    expect(await lanIpRes.json()).toMatchObject({
      error: { code: 'passkey_invalid_host', message: expect.stringContaining('domain name') },
    });
  });

  it('registers an ES256 credential and reauthenticates another device with the synced passkey', async () => {
    const rpID = 'box.example.test';
    const origin = `https://${rpID}`;
    const call = (path: string, cookie: string, body: object = {}) =>
      post(`/auth/passkey/${path}`, cookie, body, origin);
    const cookieOf = (res: Response) => res.headers.get('set-cookie')!.split(';')[0]!;
    const passphrase = 'a very long passphrase';
    const setup = await post('/auth/setup', '', { passphrase, device_name: 'Phone' }, origin);
    expect(setup.status).toBe(201);
    const phone = cookieOf(setup);
    clock.advance(RECENT_SIGN_IN_MS - 1000);
    const options = await call('register/options', phone);
    const reg = (await options.json()) as { challenge: string; pubKeyCredParams: { alg: number }[] };
    expect(reg.pubKeyCredParams.map((p) => p.alg)).toEqual([-7, -257, -8]);

    // A user-verified platform authenticator with a P-256 key and no transport hints.
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    const cose = isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x!, 'base64url')],
        [-3, Buffer.from(jwk.y!, 'base64url')],
      ]),
    );
    const sha256 = (b: string | Buffer) => createHash('sha256').update(b).digest();
    const clientData = (type: string, challenge: string) => Buffer.from(JSON.stringify({ type, challenge, origin }));
    const raw = Buffer.from('test-credential');
    const id = raw.toString('base64url');
    const credential = { id, rawId: id, type: 'public-key', clientExtensionResults: {} };
    // Flags, counter, AAGUID and two-byte credential length, followed by the ID and COSE key.
    const authData = Buffer.concat([
      sha256(rpID),
      Buffer.from([0x45]),
      Buffer.alloc(20),
      Buffer.from([0, raw.length]),
      raw,
      cose,
    ]);
    const attestation = isoCBOR.encode(new Map(Object.entries({ fmt: 'none', attStmt: new Map(), authData })));
    const registration = {
      ...credential,
      response: {
        clientDataJSON: clientData('webauthn.create', reg.challenge).toString('base64url'),
        attestationObject: Buffer.from(attestation).toString('base64url'),
        transports: [],
      },
    };

    // The session ages out during creation. Reauthentication must preserve the pending challenge.
    clock.advance(2000);
    const verify = (cookie: string) => call('register/verify', cookie, { response: registration });
    expect((await verify(phone)).status).toBe(403);
    const refreshed = await post('/auth/login', phone, { passphrase }, origin);
    expect(await (await verify(cookieOf(refreshed))).json()).toEqual({ verified: true, credential_id: id });

    const desktop = services.sessions.createDevice('Desktop', null);
    const cookie = `ot_session=${services.sessions.create(desktop.id).token}`;
    clock.advance(RECENT_SIGN_IN_MS + 1);
    expect((await call('register/options', cookie)).status).toBe(403);
    const login = (await (await call('login/options', cookie)).json()) as {
      challenge: string;
      allowCredentials: unknown[];
    };
    expect(login.allowCredentials).toEqual([{ id, type: 'public-key' }]);

    const data = clientData('webauthn.get', login.challenge);
    const assertion = Buffer.concat([sha256(rpID), Buffer.from([0x05, 0, 0, 0, 1])]);
    const response = {
      clientDataJSON: data.toString('base64url'),
      authenticatorData: assertion.toString('base64url'),
      signature: sign('sha256', Buffer.concat([assertion, sha256(data)]), privateKey).toString('base64url'),
    };
    const reauth = await call('login/verify', cookie, { response: { ...credential, response } });
    expect(await reauth.json()).toMatchObject({ verified: true, session: { device_id: desktop.id } });
    expect((await call('register/options', cookieOf(reauth))).status).toBe(200);
  });
});
