import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { migrate, openDb } from '@opentruffle/db';
import { createEventBus, createFakeClock, createMemoryLogger, createSettings, nullLogger } from '@opentruffle/kernel';
import { type CardStore, OtConfig, type SettingsRepo, SLOTS, type SqlDb } from '@opentruffle/shared';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  type AuthEnv,
  authMiddleware,
  authorize,
  createAuthServices,
  PasskeyService,
  PassphraseStore,
  RECENT_SIGN_IN_MS,
  readSessionCookie,
  SessionStore,
} from '../src/auth/index.js';
import { ExportDownloads } from '../src/backup.js';
import { migrationSources } from '../src/core.js';
import { HttpError, readJson } from '../src/http-util.js';
import { isAllowedUpgradeOrigin } from '../src/listen.js';
import { mcpRoutes } from '../src/mcp.js';
import { engineChatBody, validateChatImages } from '../src/openai.js';
import { clientAddress, RateLimiter, type RateRule } from '../src/ratelimit.js';
import { applyStagedRestore, stageRestore, validateExtrasArchive } from '../src/restore.js';
import { authRoutes } from '../src/routes/auth.js';
import { deviceRoutes } from '../src/routes/devices.js';
import { settingsRoutes } from '../src/routes/settings.js';
import { systemRoutes } from '../src/routes/system.js';
import { createSecrets } from '../src/secrets.js';
import { eventStream, sseRoutes } from '../src/sse.js';
import { createServerState } from '../src/state.js';
import { SHELL_CSP, serveStatic } from '../src/static.js';
import { airgapMarker, SystemError, SystemService } from '../src/system.js';
import { writeTarZst } from '../src/tar.js';
import { releaseAssetName, UpdateError, Updates, updateCheckSeed } from '../src/updates.js';
import { FAST_ARGON2, fakeRunner, fakeSupervisor, memoryVault } from './helpers.js';

function freshDb(clock = createFakeClock()): { db: SqlDb; clock: ReturnType<typeof createFakeClock> } {
  const db = openDb();
  migrate(db, { sources: migrationSources(), now: () => clock.now() });
  return { db, clock };
}

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('setup TOCTOU, CSRF on /auth/*, Content-Type enforcement & invalid timezone', () => {
  function setupAuthApp() {
    const { db, clock } = freshDb();
    const settings = createSettings({ db, clock });
    const state = createServerState(db, clock);
    const auth = createAuthServices(db, clock, state, { argon2: FAST_ARGON2, rpName: () => 'opentruffle' });
    const app = new Hono<AuthEnv>();
    app.onError((err, c) => {
      if (err instanceof HttpError) return c.json({ error: { code: err.code, message: err.message } }, err.status);
      return c.json({ error: { code: 'internal', message: err.message } }, 500);
    });
    app.use('/api/*', authMiddleware({ sessions: auth.sessions, apiKeys: auth.apiKeys, now: () => clock.now() }));
    app.route('/api', authRoutes({ db, auth, settings, now: () => clock.now() }));
    return { app, auth, settings, state, clock };
  }

  it('validates timezone before hashing so invalid timezone does not lock out setup', async () => {
    const { app, auth } = setupAuthApp();
    const bad = await app.request('http://127.0.0.1:7300/api/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        passphrase: 'long valid passphrase',
        device_name: 'Laptop',
        timezone: 'Mars/Olympus_Mons',
      }),
    });
    expect(bad.status).toBe(400);
    expect(auth.passphrase.exists()).toBe(false);

    // Retry with valid timezone succeeds cleanly.
    const ok = await app.request('http://127.0.0.1:7300/api/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ passphrase: 'long valid passphrase', device_name: 'Laptop', timezone: 'UTC' }),
    });
    expect(ok.status).toBe(201);
    expect(auth.passphrase.exists()).toBe(true);
  });

  it('handles concurrent POST /api/auth/setup atomically: one 201, one 409, first passphrase kept', async () => {
    const { app, auth } = setupAuthApp();
    const mk = (passphrase: string) =>
      app.request('http://127.0.0.1:7300/api/auth/setup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ passphrase, device_name: 'Laptop', timezone: 'UTC' }),
      });

    const [r1, r2] = await Promise.all([mk('first caller passphrase'), mk('second caller passphrase')]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);
    const winner = r1.status === 201 ? 'first caller passphrase' : 'second caller passphrase';
    const loser = winner === 'first caller passphrase' ? 'second caller passphrase' : 'first caller passphrase';
    expect(await auth.passphrase.verify(winner)).toBe(true);
    expect(await auth.passphrase.verify(loser)).toBe(false);
  });

  it('rejects cross-origin Origin / Sec-Fetch-Site and non-JSON Content-Type on /api/auth/*', async () => {
    const { app } = setupAuthApp();

    // Non-JSON Content-Type -> 415.
    const plain = await app.request('http://127.0.0.1:7300/api/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ passphrase: 'long valid passphrase', device_name: 'Laptop', timezone: 'UTC' }),
    });
    expect(plain.status).toBe(415);

    // Cross-origin Origin on setup, login, recovery, passkey login options -> 403.
    for (const path of [
      '/api/auth/setup',
      '/api/auth/login',
      '/api/auth/recovery',
      '/api/auth/passkey/login/options',
    ]) {
      const cross = await app.request(`http://127.0.0.1:7300${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
        body: JSON.stringify({ passphrase: 'long valid passphrase', device_name: 'Laptop' }),
      });
      expect(cross.status, `Origin on ${path}`).toBe(403);

      const fetchSite = await app.request(`http://127.0.0.1:7300${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
        body: JSON.stringify({ passphrase: 'long valid passphrase', device_name: 'Laptop' }),
      });
      expect(fetchSite.status, `Sec-Fetch-Site on ${path}`).toBe(403);
    }

    // No Origin / no Sec-Fetch-Site (CLI / curl) is allowed.
    const cli = await app.request('http://127.0.0.1:7300/api/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ passphrase: 'long valid passphrase', device_name: 'Laptop', timezone: 'UTC' }),
    });
    expect(cli.status).toBe(201);
  });
});

describe('method-aware API-key api vs admin scope enforcement', () => {
  const apiKey = { kind: 'api_key' as const, keyId: 'k1', scopes: ['api' as const] };
  const adminKey = { kind: 'api_key' as const, keyId: 'k2', scopes: ['admin' as const] };

  it('allows api keys on read-only status/settings routes and blocks privileged mutations with admin requirement', () => {
    for (const [method, path] of [
      ['GET', '/api/settings'],
      ['HEAD', '/api/settings'],
      ['GET', '/api/system/status'],
      ['GET', '/api/system/profile'],
      ['GET', '/api/system/remote'],
      ['GET', '/api/system/updates'],
      ['GET', '/api/system/backups'],
      ['GET', '/api/devices'],
      ['GET', '/api/apps'],
      ['GET', '/api/dreams'],
      ['GET', '/api/long-jobs'],
    ] as const) {
      expect(authorize(apiKey, 'session', path, method), `api ${method} ${path}`).toBe(true);
    }

    for (const [method, path] of [
      ['PUT', '/api/settings'],
      ['DELETE', '/api/devices/dev-1'],
      ['PUT', '/api/system/profile'],
      ['POST', '/api/system/airgap'],
      ['POST', '/api/system/remote'],
      ['POST', '/api/system/backup'],
      ['POST', '/api/system/export'],
      ['GET', '/api/system/logs'],
      ['GET', '/api/system/exports/tok'],
      ['POST', '/api/system/updates/check'],
      ['POST', '/api/system/restore'],
      ['POST', '/api/system/factory-reset'],
      ['POST', '/api/api-keys'],
      ['PUT', '/api/secrets/openai'],
      ['POST', '/api/apps/install'],
      ['POST', '/api/dreams/doctor'],
      ['POST', '/api/long-jobs'],
      ['PUT', '/api/permissions/global'],
      ['DELETE', '/api/browser/profiles/default'],
      ['PUT', '/api/browser/profiles/default/sites'],
      ['DELETE', '/api/sandbox/tools/my_tool'],
    ] as const) {
      expect(authorize(apiKey, 'session', path, method), `api denied ${method} ${path}`).toBe(false);
      expect(authorize(adminKey, 'session', path, method), `admin allowed ${method} ${path}`).toBe(true);
    }
  });
});

describe('rightmost X-Forwarded-For & bounded RateLimiter map', () => {
  it('uses rightmost X-Forwarded-For hop when behind loopback proxy (blocks leftmost spoof)', async () => {
    let seen = '';
    const app = new Hono();
    app.get('/t', (c) => {
      c.env = { incoming: { socket: { remoteAddress: '127.0.0.1' } } } as never;
      seen = clientAddress(c);
      return c.text(seen);
    });
    await app.request('http://127.0.0.1:7300/t', {
      headers: { 'x-forwarded-for': '1.2.3.4, 198.51.100.77', 'x-real-ip': '9.9.9.9' },
    });
    expect(seen).toBe('198.51.100.77');
  });

  it('evicts oldest keys past maxWindows so memory stays bounded', () => {
    const clock = createFakeClock();
    const rule: RateRule = {
      name: 'login',
      match: (m, p) => m === 'POST' && p === '/api/auth/login',
      limit: 5,
      windowMs: 60_000,
    };
    const rl = new RateLimiter([rule], () => clock.now(), 5);
    for (let i = 0; i < 20; i++) rl.hit(rule, `10.0.0.${i}`);
    expect(rl.size).toBeLessThanOrEqual(5);
  });
});

describe('body size caps & >1024-byte passphrase rejection', () => {
  it('rejects JSON bodies exceeding maxBytes with 413', async () => {
    const app = new Hono();
    app.onError((err, c) =>
      err instanceof HttpError ? c.json({ error: { code: err.code } }, err.status) : c.text('err', 500),
    );
    app.post('/tiny', async (c) => {
      await readJson(c, z.object({ x: z.string() }), 32);
      return c.json({ ok: true });
    });
    const res = await app.request('http://127.0.0.1/tiny', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: 'a'.repeat(128) }),
    });
    expect(res.status).toBe(413);
  });

  it('rejects passphrases > 1024 UTF-8 bytes in verify() without hashing', async () => {
    const { db, clock } = freshDb();
    const store = new PassphraseStore(db, clock, FAST_ARGON2);
    await store.set('correct horse battery staple');
    const huge = 'a'.repeat(50_000);
    const t0 = Date.now();
    expect(await store.verify(huge)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(100);
  });
});

describe('SSE replay bounds & concurrent stream cap', () => {
  it('caps replay events and concurrent streams (503 when saturated)', async () => {
    const { db, clock } = freshDb();
    const bus = createEventBus({ db, clock });
    for (let i = 0; i < 25; i++) {
      bus.emit('memory.changed', { entity: 'memory', op: 'create', id: `m${i}` });
    }

    // Replay capped to maxReplayEvents: 5; emits `: replay-limit` and closes cleanly.
    const ac = new AbortController();
    const stream = eventStream(bus, {
      cursor: 0,
      signal: ac.signal,
      heartbeatMs: 0,
      maxReplayEvents: 5,
    });
    const reader = stream.getReader();
    const chunks: string[] = [];
    const dec = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(dec.decode(value));
    }
    const text = chunks.join('');
    expect(text).toContain(': replay-limit');
    expect((text.match(/event: memory\.changed/g) ?? []).length).toBe(5);

    // Concurrent stream cap -> 503 on stream #3 when maxStreams is 2.
    const app = sseRoutes({ bus, maxStreams: 2, heartbeatMs: 0 });
    const c1 = new AbortController();
    const c2 = new AbortController();
    const r1 = await app.request('http://127.0.0.1/events', { signal: c1.signal });
    const r2 = await app.request('http://127.0.0.1/events', { signal: c2.signal });
    const r3 = await app.request('http://127.0.0.1/events');
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(503);
    c1.abort();
    c2.abort();
    await r1.body?.cancel();
    await r2.body?.cancel();
  });
});

describe('passkeys, recovery, recent session, malformed cookies & Bearer', () => {
  it('enforces userVerification=required on passkey registration and login, and isolates pending maps', async () => {
    const { db, clock } = freshDb();
    const state = createServerState(db, clock);
    const pk = new PasskeyService(db, clock, state, () => 'opentruffle');
    const rp = { rpID: 'localhost', origin: 'http://localhost:7300' };
    const reg = await pk.registrationOptions(rp, { deviceId: 'dev-1' });
    expect(reg.authenticatorSelection?.userVerification).toBe('required');
    const auth = await pk.authenticationOptions(rp);
    expect(auth.userVerification).toBe('required');

    // Flooding login options (80+) must NOT evict pendingRegister challenges.
    for (let i = 0; i < 80; i++) await pk.authenticationOptions(rp);
    const clientDataJSON = Buffer.from(
      JSON.stringify({ type: 'webauthn.create', challenge: reg.challenge, origin: rp.origin }),
    ).toString('base64url');
    await expect(
      pk.verifyRegistration(rp, { response: { clientDataJSON } } as never, { deviceId: 'dev-1' }),
    ).rejects.not.toThrow(/challenge/i);
  });

  it('catches URIError on malformed session cookie and treats invalid Bearer as anonymous on auth:none routes', async () => {
    expect(readSessionCookie('ot_session=%E0%A4%A')).toBeNull();

    const { db, clock } = freshDb();
    const settings = createSettings({ db, clock });
    const state = createServerState(db, clock);
    const auth = createAuthServices(db, clock, state, { argon2: FAST_ARGON2, rpName: () => 'opentruffle' });
    const app = new Hono<AuthEnv>();
    app.onError((err, c) =>
      err instanceof HttpError
        ? c.json({ error: { code: err.code, message: err.message } }, err.status)
        : c.text(err.message, 500),
    );
    app.use('/api/*', authMiddleware({ sessions: auth.sessions, apiKeys: auth.apiKeys, now: () => clock.now() }));
    app.route('/api', authRoutes({ db, auth, settings, now: () => clock.now() }));

    // Invalid Bearer token on GET /api/auth/status must return 200 { authenticated: false }, NOT 401.
    const status = await app.request('http://127.0.0.1:7300/api/auth/status', {
      headers: { authorization: 'Bearer otk_invalid_key' },
    });
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ authenticated: false });

    // Malformed Host header on passkey login options returns 400, not 500.
    const badHost = await app.request('http://127.0.0.1:7300/api/auth/passkey/login/options', {
      method: 'POST',
      headers: { host: 'bad host name!!', 'content-type': 'application/json' },
    });
    expect(badHost.status).toBe(400);
  });

  it('revokes passkeys on recovery and enforces requireRecentIfSession on sensitive mutations', async () => {
    const { db, clock } = freshDb();
    const settings = createSettings({ db, clock });
    const state = createServerState(db, clock);
    const auth = createAuthServices(db, clock, state, { argon2: FAST_ARGON2, rpName: () => 'opentruffle' });
    const dataDir = tempDir('ot-hi31-');
    const vault = memoryVault();
    const sys = new SystemService({
      config: OtConfig.parse({ data_dir: dataDir, dev: true }),
      db,
      version: '1.0.0',
      startedAt: clock.now(),
      settings,
      clock,
      log: nullLogger,
      supervisor: fakeSupervisor(),
      dream: () => undefined,
      run: fakeRunner(),
    });
    const now = () => clock.now();
    const app = new Hono<AuthEnv>();
    app.onError((err, c) =>
      err instanceof HttpError
        ? c.json({ error: { code: err.code, message: err.message } }, err.status)
        : c.text(err.message, 500),
    );
    app.use('/api/*', authMiddleware({ sessions: auth.sessions, apiKeys: auth.apiKeys, now }));
    app.route('/api', authRoutes({ db, auth, settings, now }));
    app.route('/api', deviceRoutes({ db, auth, agent: {} as never, dream: () => undefined, now }));
    app.route(
      '/api',
      settingsRoutes({
        db,
        settings,
        secrets: createSecrets(() => vault),
        system: sys,
        now,
      }),
    );
    app.route(
      '/api',
      systemRoutes({
        db,
        settings,
        system: sys,
        updates: {} as never,
        backup: async () => {
          throw new Error('unused');
        },
        exportData: async () => {
          throw new Error('unused');
        },
        downloads: new ExportDownloads(clock),
        listBackups: () => [],
        lastRestore: () => null,
        restore: async () => {
          throw new Error('unused');
        },
        now,
      }),
    );

    // Setup -> get recovery codes and fresh cookie session.
    const setupRes = await app.request('http://127.0.0.1:7300/api/auth/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ passphrase: 'long valid passphrase', device_name: 'Laptop', timezone: 'UTC' }),
    });
    expect(setupRes.status).toBe(201);
    const setupBody = (await setupRes.json()) as { recovery_codes: string[] };

    // Seed a passkey row directly and verify recovery revokes it.
    db.prepare(
      'INSERT INTO credentials(id, kind, label, device_id, public_key, sign_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('pk-1', 'passkey', 'Mac', 'dev-1', Buffer.from([1, 2, 3]), 0, clock.now());
    expect(auth.passkeys.list()).toHaveLength(1);

    const rec = await app.request('http://127.0.0.1:7300/api/auth/recovery', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: setupBody.recovery_codes[0], new_passphrase: 'new strong passphrase' }),
    });
    expect(rec.status).toBe(200);
    expect(auth.passkeys.list()).toHaveLength(0);

    // Mint an admin API key while session is fresh.
    const freshCookie = rec.headers.get('set-cookie')!.split(';')[0]!;
    const keyRes = await app.request('http://127.0.0.1:7300/api/api-keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: freshCookie },
      body: JSON.stringify({ label: 'admin-cli', scopes: ['admin'] }),
    });
    expect(keyRes.status).toBe(201);
    const adminKey = ((await keyRes.json()) as { key: string }).key;

    // Advance past RECENT_SIGN_IN_MS: stale cookie session is rejected with 403 reauth_required on sensitive routes.
    clock.advance(RECENT_SIGN_IN_MS + 1000);
    for (const [method, path, body] of [
      ['POST', '/api/api-keys', { label: 'late', scopes: ['api'] }],
      ['PUT', '/api/secrets/frontier.openai.api_key', { value: 'sk-123' }],
      ['POST', '/api/system/restore', { backup: 'opentruffle-2026-12-01.sqlite.zst', confirm: 'RESTORE' }],
      ['POST', '/api/system/factory-reset', { confirm: 'FACTORY RESET', mode: 'keep-models' }],
    ] as const) {
      const stale = await app.request(`http://127.0.0.1:7300${path}`, {
        method,
        headers: { 'content-type': 'application/json', cookie: freshCookie },
        body: JSON.stringify(body),
      });
      expect(stale.status, `stale session ${method} ${path}`).toBe(403);
      expect(((await stale.json()) as { error: { code: string } }).error.code).toBe('reauth_required');
    }

    // Admin API key is unaffected by recent sign-in window.
    const withAdmin = await app.request('http://127.0.0.1:7300/api/secrets/frontier.openai.api_key', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminKey}` },
      body: JSON.stringify({ value: 'sk-123' }),
    });
    expect(withAdmin.status).toBe(200);
  });
});

describe('noVNC WebSocket upgrade Origin check', () => {
  const req = (headers: Record<string, string>, remoteAddress = '127.0.0.1') =>
    ({ headers, socket: { remoteAddress } }) as unknown as IncomingMessage;

  it('requires exact scheme+host match, honors loopback X-Forwarded-* and trustedOrigins', () => {
    expect(isAllowedUpgradeOrigin(req({ host: '127.0.0.1:7300', origin: 'http://127.0.0.1:7300' }), false, [])).toBe(
      true,
    );
    // Rejects http: origin on TLS (wss:) even when host matches!
    expect(
      isAllowedUpgradeOrigin(
        req({ host: 'opentruffle.local:7443', origin: 'http://opentruffle.local:7443' }),
        true,
        [],
      ),
    ).toBe(false);
    expect(
      isAllowedUpgradeOrigin(
        req({ host: 'opentruffle.local:7443', origin: 'https://opentruffle.local:7443' }),
        true,
        [],
      ),
    ).toBe(true);
    // Loopback reverse proxy (tailscale serve)
    expect(
      isAllowedUpgradeOrigin(
        req({
          host: '127.0.0.1:7300',
          'x-forwarded-host': 'box.tail1234.ts.net',
          'x-forwarded-proto': 'https',
          origin: 'https://box.tail1234.ts.net',
        }),
        false,
        [],
      ),
    ).toBe(true);
    // Foreign origin rejected unless in trustedOrigins
    expect(isAllowedUpgradeOrigin(req({ host: '127.0.0.1:7300', origin: 'https://evil.example' }), false, [])).toBe(
      false,
    );
    expect(
      isAllowedUpgradeOrigin(req({ host: '127.0.0.1:7300', origin: 'https://ui.example' }), false, [
        'https://ui.example',
      ]),
    ).toBe(true);
  });
});

describe('/mcp Origin/Host DNS-rebinding defense, batch rejection & timeout bounds', () => {
  it('rejects DNS-rebinding Host+Origin, JSON-RPC batch arrays, and accepts valid 2025-06-18 initialize', async () => {
    const mcp = mcpRoutes({
      agent: {
        send: async () => ({ runId: 'r1', nodeId: 1 }),
        waitRun: async () => ({ run: { id: 'r1', status: 'ok' } as never, finalText: 'hi', nodes: [], approvals: [] }),
        callTool: async () => ({ content: 'ok' }),
      },
      history: () => ({ nodes: [], hasMore: false }),
      cards: () => ({ active: () => [] }) as unknown as CardStore,
      version: '1.0.0',
      log: nullLogger,
      allowedHosts: () => ['opentruffle.local'],
    });
    try {
      // DNS rebinding: Host: evil.com:7300 + matching Origin: http://evil.com:7300 -> 403!
      const rebind = await mcp.app.request('http://127.0.0.1:7300/mcp', {
        method: 'POST',
        headers: {
          host: 'evil.com:7300',
          origin: 'http://evil.com:7300',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(rebind.status).toBe(403);

      // JSON-RPC batch array -> 400!
      const batch = await mcp.app.request('http://127.0.0.1:7300/mcp', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:7300',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]),
      });
      expect(batch.status).toBe(400);

      // Valid MCP 2025-06-18 initialize succeeds.
      const init = await mcp.app.request('http://127.0.0.1:7300/mcp', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:7300',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-06-18',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'test', version: '1.0.0' },
          },
        }),
      });
      expect(init.status).toBe(200);
    } finally {
      await mcp.close();
    }
  });
});

describe('static CSP, HTTPS HSTS, symlink containment & /api security headers', () => {
  it('adds CSP, HSTS on HTTPS, and refuses symlinks escaping root', async () => {
    const root = tempDir('ot-static-root-');
    const outside = tempDir('ot-static-outside-');
    writeFileSync(join(root, 'index.html'), '<html>ok</html>');
    writeFileSync(join(outside, 'secret.txt'), 'TOP SECRET');
    symlinkSync(join(outside, 'secret.txt'), join(root, 'leak.txt'));

    const app = new Hono();
    app.use('*', serveStatic(root));

    const index = await app.request('https://opentruffle.local:7443/');
    expect(index.status).toBe(200);
    expect(index.headers.get('content-security-policy')).toBe(SHELL_CSP);
    // The shell opens no WebSocket: script that got into the page must not reach other hosts over one.
    const directives = Object.fromEntries(
      SHELL_CSP.split('; ').map((d) => [d.slice(0, d.indexOf(' ')), d.slice(d.indexOf(' ') + 1).split(' ')]),
    );
    expect(directives['connect-src']).toEqual(["'self'"]);
    expect(directives['default-src']).toEqual(["'self'"]);
    expect(directives['script-src']).toEqual(["'self'"]);
    for (const sources of Object.values(directives)) {
      expect(sources).not.toContain('ws:');
      expect(sources).not.toContain('wss:');
      expect(sources).not.toContain('*');
    }
    expect(index.headers.get('strict-transport-security')).toContain('max-age=31536000');

    // A tailnet name is shared with other ports, so no HSTS pin there (and an old one is lifted).
    const tailnet = await app.request('http://127.0.0.1:7300/', {
      headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'box.tail1234.ts.net' },
    });
    expect(tailnet.headers.get('strict-transport-security')).toBe('max-age=0');

    const leak = await app.request('https://opentruffle.local:7443/leak.txt');
    expect(leak.status).toBe(404);
    expect(await leak.text()).not.toContain('TOP SECRET');
  });
});

describe('SystemService airgap/remote mutex, rollback, settings & engineLock', () => {
  it('serializes setRemote + setAirgap under one mutex and preserves airgap rollback when marker did not exist', async () => {
    const { db, clock } = freshDb();
    const settings: SettingsRepo = createSettings({ db, clock });
    const dataDir = tempDir('ot-sys-race-');
    const run = fakeRunner();

    // Marker does not exist; stopping airgap unit fails -> must NOT create marker on rollback.
    run.on((cmd, args) => cmd === 'systemctl' && args[0] === 'stop', { code: 1, stderr: 'boom' });
    const sysFail = new SystemService({
      config: OtConfig.parse({ data_dir: dataDir, dev: true }),
      db,
      version: '1.0.0',
      startedAt: clock.now(),
      settings,
      clock,
      log: nullLogger,
      supervisor: fakeSupervisor(),
      dream: () => undefined,
      run,
      systemd: true,
    });
    await expect(sysFail.setAirgap(false)).rejects.toBeInstanceOf(SystemError);
    expect(existsSync(airgapMarker(dataDir))).toBe(false);

    // Concurrent setRemote(true) and setAirgap(true): airgap wins and removes the app route.
    const run2 = fakeRunner();
    run2.on((cmd) => cmd === 'systemctl', { code: 0 });
    run2.on((cmd, args) => cmd === 'tailscale' && args[0] === 'status', {
      code: 0,
      stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'box.ts.net.' } }),
    });
    run2.on((cmd, args) => cmd === 'tailscale' && args[0] === 'serve' && args[1] === 'status', {
      stdout: JSON.stringify({ Web: { 'box.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:7300' } } } } }),
    });
    run2.on((cmd, args) => cmd === 'tailscale' && args[0] === 'down', { code: 0 });
    run2.on((cmd, args) => cmd === 'tailscale' && args.at(-1) === 'off', { code: 0 });
    let airgapAborted = 0;
    const sys = new SystemService({
      config: OtConfig.parse({ data_dir: dataDir, dev: true }),
      db,
      version: '1.0.0',
      startedAt: clock.now(),
      settings,
      clock,
      log: nullLogger,
      supervisor: fakeSupervisor(),
      dream: () => undefined,
      run: run2,
      systemd: true,
      onAirgapEnable: () => {
        airgapAborted++;
      },
    });

    const [rem, ag] = await Promise.allSettled([sys.setRemote(true, 'https://hs.example'), sys.setAirgap(true)]);
    expect(ag.status).toBe('fulfilled');
    expect(rem.status).toBe('fulfilled');
    expect(settings.get('airgap')).toBe(true);
    expect(settings.get('remote').enabled).toBe(false);
    expect(airgapAborted).toBe(1);
    expect(
      run2.calls.some((c) => c.cmd === 'tailscale' && c.args.join(' ') === 'serve --https=443 --set-path=/ off'),
    ).toBe(true);

    // Clearing login_server with null works.
    await sys.setAirgap(false);
    await sys.setRemote(false, null);
    expect(settings.get('remote').login_server).toBeNull();
  });

  it('rejects { airgap: true, remote: { enabled: true } } atomically and strips read-only dream fields', async () => {
    const { db, clock } = freshDb();
    const settings = createSettings({ db, clock });
    const dataDir = tempDir('ot-settings-route-');
    const sys = new SystemService({
      config: OtConfig.parse({ data_dir: dataDir, dev: true }),
      db,
      version: '1.0.0',
      startedAt: clock.now(),
      settings,
      clock,
      log: nullLogger,
      supervisor: fakeSupervisor(),
      dream: () => undefined,
      run: fakeRunner(),
    });
    const app = new Hono<AuthEnv>();
    app.onError((err, c) =>
      err instanceof HttpError
        ? c.json({ error: { code: err.code, message: err.message } }, err.status)
        : c.text(err.message, 500),
    );
    app.use('*', async (c, next) => {
      c.set('principal', { kind: 'api_key', keyId: 'k1', scopes: ['admin'] });
      await next();
    });
    app.route(
      '/api',
      settingsRoutes({
        db,
        settings,
        secrets: createSecrets(() => memoryVault()),
        system: sys,
        now: () => clock.now(),
      }),
    );

    const conflict = await app.request('http://127.0.0.1/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ user_name: 'ShouldNotWrite', airgap: true, remote: { enabled: true } }),
    });
    expect(conflict.status).toBe(409);
    expect(settings.get('user_name')).toBe('');

    const dreamBefore = settings.get('dream');
    const dreamPut = await app.request('http://127.0.0.1/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        dream: { ...dreamBefore, mode: 'insights_only', mode_reason: 'spoofed' },
      }),
    });
    expect(dreamPut.status).toBe(200);
    expect(settings.get('dream').mode).toBe(dreamBefore.mode);
    expect(settings.get('dream').mode_reason).toBe(dreamBefore.mode_reason);
  });

  it('serializes setProfile() through engineLock and rejects when engineBusy', async () => {
    const { db, clock } = freshDb();
    const settings = createSettings({ db, clock });
    const dataDir = tempDir('ot-lock-');
    let locked = 0;
    let busy: string | null = 'Dream smoke test';
    const sys = new SystemService({
      config: OtConfig.parse({ data_dir: dataDir, dev: true }),
      db,
      version: '1.0.0',
      startedAt: clock.now(),
      settings,
      clock,
      log: nullLogger,
      supervisor: fakeSupervisor('standard'),
      dream: () => undefined,
      run: fakeRunner(),
      engineBusy: () => busy,
      engineLock: async (_label, fn) => {
        locked++;
        return await fn();
      },
    });
    expect(() => sys.setProfile('lean')).toThrowError(expect.objectContaining({ status: 409, code: 'engine_busy' }));
    busy = null;
    const sw = sys.setProfile('lean');
    expect(sw.started).toBe(true);
    await sw.done;
    expect(locked).toBe(1);
    expect(sys.profile()).toBe('lean');
  });
});

describe('Updates SSRF, redirects, caps, air-gap abort & single-flight', () => {
  it('rejects non-HTTPS and private/loopback download URLs and redirects, and blocks on airgap', async () => {
    const dataDir = tempDir('ot-upd-sec-');
    const { db, clock } = freshDb();
    const config = OtConfig.parse({ data_dir: dataDir, updates: { check: true, channel: 'stable' } });
    const settings = createSettings({ db, clock, seed: updateCheckSeed(config) });
    const asset = releaseAssetName('2.0.0');

    let badAssets = [
      { name: asset, browser_download_url: `http://dl.example/${asset}` },
      { name: `${asset}.minisig`, browser_download_url: `https://dl.example/${asset}.minisig` },
    ];
    let redirectTo: string | null = null;
    let downloadCalls = 0;

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/releases/latest')) {
        return Response.json({ tag_name: 'v2.0.0', body: 'hi', assets: badAssets });
      }
      if (redirectTo) {
        return new Response(null, { status: 302, headers: { location: redirectTo } });
      }
      if (url.startsWith('https://dl.example/')) {
        downloadCalls++;
        if (init?.signal?.aborted) throw new Error('aborted');
        return new Response('x'.repeat(100));
      }
      return new Response('nope', { status: 404 });
    }) as typeof fetch;

    const u = new Updates({
      dataDir,
      version: '1.0.0',
      config,
      settings,
      state: createServerState(db, clock),
      clock,
      log: createMemoryLogger('error').log,
      run: fakeRunner(),
      fetch: fakeFetch,
      download: true,
      apiBase: 'https://api.example',
    });

    // HTTP asset URL rejected during check (throws & records download_error, does not stage).
    await expect(u.check()).rejects.toThrow(/https:/i);
    expect(u.status().downloaded).toBe(false);
    expect(u.status().download_error).toMatch(/https:/i);

    // Loopback/private redirect rejected.
    badAssets = [
      { name: asset, browser_download_url: `https://dl.example/${asset}` },
      { name: `${asset}.minisig`, browser_download_url: `https://dl.example/${asset}.minisig` },
    ];
    redirectTo = 'https://127.0.0.1:7300/secret';
    await expect(u.check()).rejects.toThrow(/private|loopback/i);
    expect(u.status().downloaded).toBe(false);

    // Air-gap enabled blocks startDownload().
    redirectTo = null;
    settings.set('airgap', true);
    await expect(u.startDownload()).rejects.toBeInstanceOf(UpdateError);
    expect(downloadCalls).toBe(1);
  });
});

describe('/v1/chat/completions image_url validation & engineChatBody hardening', () => {
  it('rejects non-data image_url values, strips internal llama-server parameters & guards chat_template_kwargs', () => {
    expect(() =>
      validateChatImages({
        messages: [
          {
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: 'http://127.0.0.1:7300/api/auth/status' } }],
          },
        ],
      }),
    ).toThrow(HttpError);
    expect(() =>
      validateChatImages({
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'file:///etc/passwd' } }] }],
      }),
    ).toThrow(HttpError);
    expect(() =>
      validateChatImages({
        messages: [
          {
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }],
          },
        ],
      }),
    ).not.toThrow();

    // Non-plain-object chat_template_kwargs (e.g. string) is ignored instead of spreading indices!
    const badKwargs = engineChatBody(
      { messages: [], chat_template_kwargs: 'bad', reasoning: { enabled: true } },
      { engine: 'llamacpp', model: 'model' },
    );
    expect(badKwargs.chat_template_kwargs).toEqual({ enable_thinking: true });

    const out = engineChatBody(
      {
        messages: [],
        slot_id: 0,
        id_slot: 0,
        chat_template: '{{ evil }}',
        lora: [{ id: 0, scale: 9 }],
        loras: [],
        reasoning: { enabled: false },
      },
      { engine: 'llamacpp', model: 'model' },
    );
    expect(out.slot_id).toBeUndefined();
    expect(out.id_slot).toBe(SLOTS.worker);
    expect(out.chat_template).toBeUndefined();
    expect(out.lora).toBeUndefined();
    expect(out.loras).toBeUndefined();
    expect(out.chat_template_kwargs).toEqual({ enable_thinking: false });
  });
});

describe('restore extras archive validation & safe staged restore', () => {
  function makeZstTar(roots: string[], files: (dir: string) => void): string {
    const src = tempDir('ot-tar-src-');
    const out = join(tempDir('ot-tar-out-'), 'extras.tar.zst');
    files(src);
    const r = spawnSync('tar', ['--zstd', '-cf', out, '-C', src, ...roots], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    return out;
  }

  it('rejects symlinks and out-of-scope entries, and allows clean adapters/ + vault/ archives', async () => {
    // 1. Symlink inside adapters/ -> rejected!
    const symArchive = makeZstTar(['adapters'], (d) => {
      mkdirSync(join(d, 'adapters'), { recursive: true });
      symlinkSync('/etc/passwd', join(d, 'adapters', 'evil'));
    });
    expect(validateExtrasArchive(symArchive)).toMatch(/disallowed archive member type/i);

    // 2. Entry outside adapters/ and vault/ -> rejected!
    const outsideArchive = makeZstTar(['db'], (d) => {
      mkdirSync(join(d, 'db'), { recursive: true });
      writeFileSync(join(d, 'db', 'pwn.txt'), 'x');
    });
    expect(validateExtrasArchive(outsideArchive)).toMatch(/outside adapters/i);

    // 3. Valid adapters/ + vault/ archive -> accepted and applied by applyStagedRestore!
    const goodArchive = makeZstTar(['adapters', 'vault'], (d) => {
      mkdirSync(join(d, 'adapters'), { recursive: true });
      mkdirSync(join(d, 'vault'), { recursive: true });
      writeFileSync(join(d, 'adapters', 'a.txt'), 'adapter-v2');
      writeFileSync(join(d, 'vault', 'v.txt'), 'vault-v2');
    });
    expect(validateExtrasArchive(goodArchive)).toBeNull();

    // End-to-end stageRestore + applyStagedRestore with valid backup & extras.
    const dataDir = tempDir('ot-restore-e2e-');
    mkdirSync(join(dataDir, 'db'), { recursive: true });
    mkdirSync(join(dataDir, 'backups'), { recursive: true });
    mkdirSync(join(dataDir, 'adapters'), { recursive: true });
    writeFileSync(join(dataDir, 'adapters', 'old.txt'), 'old');
    const srcDbPath = join(dataDir, 'seed.sqlite');
    const db = openDb(srcDbPath);
    db.exec("CREATE TABLE t(x TEXT); INSERT INTO t VALUES ('restored');");
    db.close();
    const bakName = 'opentruffle-2026-12-01.sqlite.zst';
    writeFileSync(join(dataDir, 'backups', bakName), zstdCompressSync(readFileSync(srcDbPath)));
    writeFileSync(join(dataDir, 'backups', 'opentruffle-2026-12-01.extras.tar.zst'), readFileSync(goodArchive));
    writeFileSync(join(dataDir, 'db', 'opentruffle.sqlite'), 'old-db');

    const clock = createFakeClock();
    await stageRestore(
      { dataDir, now: () => clock.now(), log: nullLogger },
      { backup: bakName, confirm: 'RESTORE', extras: true },
    );
    const applied = applyStagedRestore(dataDir, nullLogger, 123456);
    expect(applied).toBe(bakName);
    expect(readFileSync(join(dataDir, 'adapters', 'a.txt'), 'utf8')).toBe('adapter-v2');
    expect(readFileSync(join(dataDir, 'vault', 'v.txt'), 'utf8')).toBe('vault-v2');
    expect(existsSync(join(dataDir, 'adapters', 'old.txt'))).toBe(false);
  });
});

describe('tar.ts UTF-8 prefix split and SessionStore lastTouch cleanup', () => {
  it('writes valid ustar archive for >100-byte multibyte UTF-8 paths and prunes sessions cleanly', async () => {
    const out = join(tempDir('ot-tar-utf8-'), 'utf8.tar.zst');
    const longName = `adapters/${'é'.repeat(35)}/${'a'.repeat(50)}.txt`;
    await writeTarZst(out, [{ name: longName, data: Buffer.from('hello'), mtime: Date.now() }]);
    const listed = spawnSync('tar', ['--zstd', '-tf', out], { encoding: 'utf8' });
    expect(listed.status, listed.stderr).toBe(0);
    expect(listed.stdout.trim()).toBe(longName);

    const { db, clock } = freshDb();
    const sessions = new SessionStore(db, clock);
    const dev = sessions.createDevice('Laptop', 'UA');
    const { token } = sessions.create(dev.id);
    expect(sessions.resolve(token)).not.toBeNull();
    expect(sessions.deleteDevice(dev.id)).toBe(true);
    expect(sessions.resolve(token)).toBeNull();
    expect(sessions.prune()).toBe(0);
  });
});
