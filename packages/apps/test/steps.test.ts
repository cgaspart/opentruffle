import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BuiltinApp } from '@opentruffle/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StoredSecrets } from '../src/connections.js';
import { type AppsModule, createProcessRunner, DEVICE_EXPIRED_ERROR, planUnits } from '../src/index.js';
import { parseManifest } from '../src/manifest.js';
import { pollDeviceToken, startDeviceAuthorization } from '../src/oauth.js';
import { apps, type Harness, harness, json } from './helpers.js';

describe('planUnits', () => {
  it('groups consecutive text/secret steps into one form and moves welcome steps to the end', () => {
    const { manifest } = parseManifest({
      manifest_version: 1,
      bundle_id: 'a.b',
      name: 'X',
      background: { command: ['x'], default_schedule: { kind: 'interval', every: '1h' } },
      install_steps: [
        { type: 'welcome', id: 'w1', markdown: 'Hi' },
        { type: 'text', id: 'a', label: 'A' },
        { type: 'secret', id: 'b', label: 'B' },
        { type: 'files', id: 'f', label: 'F', dest: 'in' },
        { type: 'text', id: 'c', label: 'C' },
        { type: 'welcome', id: 'w2', markdown: 'Bye' },
      ],
    });
    const { units, welcome } = planUnits(manifest.install_steps);
    expect(units.map((u) => [u.type, u.steps.map((s) => s.id)])).toEqual([
      ['form', ['a', 'b']],
      ['files', ['f']],
      ['form', ['c']],
    ]);
    expect(welcome).toEqual(['Hi', 'Bye']);
  });
});

const deviceApp: BuiltinApp = {
  manifest: {
    manifest_version: 1,
    bundle_id: 'dev.opentruffle.test.tv',
    name: 'TV',
    foreground: { mcp: { port: 0, path: '/' } },
    requires_internet: true,
  },
  foreground: () => [],
  installSteps: [
    {
      type: 'device_code',
      provider: {
        device_authorization_url: 'https://tv.test/device',
        token_url: 'https://tv.test/token',
        client_id: 'tv-client',
        scopes: ['watch'],
      },
    },
    { type: 'files', id: 'cert', label: 'Certificate', dest: 'certs', accept: ['.pem'] },
    { type: 'browser_login', url: 'https://tv.test/login', profile: 'tv' },
    { type: 'welcome', markdown: 'All set.' },
  ],
};

describe('device code, files and browser login steps', () => {
  let h: Harness;
  let m: AppsModule;
  let polls = 0;
  let pollResponses: Response[] = [];

  beforeEach(() => {
    polls = 0;
    h = harness({ builtinApps: [deviceApp] });
    const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const form = new URLSearchParams(String(init?.body ?? ''));
      if (url === 'https://tv.test/device') {
        expect(Object.fromEntries(form)).toEqual({ client_id: 'tv-client', scope: 'watch' });
        return json({
          device_code: 'dev-1',
          user_code: 'WDJB-MJHT',
          verification_uri: 'https://tv.test/activate',
          expires_in: 600,
          interval: 5,
        });
      }
      if (url === 'https://tv.test/token') {
        expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:device_code');
        polls++;
        return pollResponses.shift() ?? json({ error: 'authorization_pending' }, 400);
      }
      throw new TypeError(`unexpected fetch ${url}`);
    };
    m = apps(h, { fetch: fetchFn as typeof fetch });
  });
  afterEach(async () => {
    await m.close();
    h.cleanup();
  });

  it('polls the token endpoint at the server interval, honours slow_down and stores the tokens', async () => {
    pollResponses = [
      json({ error: 'authorization_pending' }, 400),
      json({ error: 'slow_down' }, 400),
      json({ access_token: 'tv-at', refresh_token: 'tv-rt', expires_in: 3600, token_type: 'Bearer' }),
    ];
    const s = await m.install({ source: 'dev.opentruffle.test.tv' });
    let cur = (await m.installer.settled(s.id))!;
    expect(cur.prompt).toEqual({
      type: 'device_code',
      verification_uri: 'https://tv.test/activate',
      user_code: 'WDJB-MJHT',
      expires_at: h.clock.now() + 600_000,
    });
    await h.clock.advanceAsync(4_999);
    expect(polls).toBe(0);
    await h.clock.advanceAsync(1);
    await m.installer.settled(s.id);
    expect(polls).toBe(1);
    await h.clock.advanceAsync(5_000);
    await m.installer.settled(s.id);
    expect(polls).toBe(2);
    // slow_down adds 5 s to the interval.
    await h.clock.advanceAsync(5_000);
    await m.installer.settled(s.id);
    expect(polls).toBe(2);
    await h.clock.advanceAsync(5_000);
    cur = (await m.installer.settled(s.id))!;
    expect(polls).toBe(3);
    expect(cur).toMatchObject({ status: 'awaiting_user', step_type: 'files' });
    expect(cur.prompt).toEqual({ type: 'files', id: 'cert', label: 'Certificate', accept: ['.pem'] });

    await m.installer.answer(s.id, { cert: [{ name: 'evil.exe', data: 'AA==' }] });
    expect((await m.installer.settled(s.id))!.error).toBe('evil.exe: not an accepted file type');
    await m.installer.answer(s.id, { cert: [{ name: '../../ca.pem', data: Buffer.from('PEM').toString('base64') }] });
    cur = (await m.installer.settled(s.id))!;
    // Path components are stripped: files land under the app's /data volume only.
    const certPath = join(h.dataDir, 'apps', 'dev.opentruffle.test.tv', 'data', 'certs', 'ca.pem');
    expect(readFileSync(certPath, 'utf8')).toBe('PEM');
    expect(cur.prompt).toEqual({
      type: 'browser_login',
      vnc_url: '/api/browser/vnc?profile=tv&url=https%3A%2F%2Ftv.test%2Flogin',
      profile: 'tv',
    });
    await m.installer.answer(s.id, {});
    expect((await m.installer.settled(s.id))!.error).toBe('finish signing in, then press Done');
    await m.installer.answer(s.id, { done: true });
    cur = (await m.installer.settled(s.id))!;
    expect(cur).toMatchObject({ status: 'done', prompt: { type: 'welcome', markdown: 'All set.' } });
    const conn = m.repo.connection(cur.connection_id!)!;
    const secrets = (await m.vault.get(conn.vault_ref!)) as unknown as StoredSecrets;
    expect(secrets.oauth).toMatchObject({ access_token: 'tv-at', refresh_token: 'tv-rt' });
    expect(secrets.client).toMatchObject({
      client_id: 'tv-client',
      registration: { tokenUrl: 'https://tv.test/token' },
    });
    expect(m.repo.state(conn.id)?.config).toEqual({ browser_profile_browser_login: 'tv' });
  });

  it('cancelling stops polling and forgets collected secrets', async () => {
    const s = await m.install({ source: 'dev.opentruffle.test.tv' });
    await m.installer.settled(s.id);
    await m.installer.cancel(s.id);
    await h.clock.advanceAsync(60_000);
    expect(polls).toBe(0);
    expect(m.installer.get(s.id)).toMatchObject({ status: 'cancelled', prompt: null });
    expect(m.apps()).toEqual([]);
  });

  it('a denied authorization fails the session', async () => {
    pollResponses = [json({ error: 'access_denied' }, 400)];
    const s = await m.install({ source: 'dev.opentruffle.test.tv' });
    await m.installer.settled(s.id);
    await h.clock.advanceAsync(5_000);
    const cur = (await m.installer.settled(s.id))!;
    expect(cur.status).toBe('error');
    expect(cur.error).toMatch(/access_denied/);
  });
});

describe('device authorization responses', () => {
  const start = (body: Record<string, unknown>) =>
    startDeviceAuthorization(
      { url: 'https://tv.test/device', clientId: 'c', scopes: [] },
      {
        fetch: (async () =>
          json({
            device_code: 'd',
            user_code: 'U',
            verification_uri: 'https://tv.test/activate',
            ...body,
          })) as typeof fetch,
        now: () => 1000,
        dev: false,
      },
    );

  it('uses the RFC 8628 defaults and the values a server sends', async () => {
    expect(await start({})).toMatchObject({ interval_ms: 5000, expires_at: 1000 + 900_000 });
    expect(await start({ interval: 10, expires_in: 600 })).toMatchObject({ interval_ms: 10_000, expires_at: 601_000 });
  });

  it('keeps the poll interval and the expiry finite and bounded whatever the server sends', async () => {
    // NaN or a delay past 2^31 ms makes a timer fire at once: a tight poll loop that never expires.
    for (const bad of [
      { interval: 'soon', expires_in: 'never' },
      { interval: 0, expires_in: 0 },
      { interval: 1e12, expires_in: 1e300 },
      { interval: -3, expires_in: -5 },
      { interval: {}, expires_in: [] },
    ]) {
      const d = await start(bad);
      expect(d.interval_ms, JSON.stringify(bad)).toBeGreaterThanOrEqual(1000);
      expect(d.interval_ms, JSON.stringify(bad)).toBeLessThanOrEqual(600_000);
      expect(d.expires_at, JSON.stringify(bad)).toBeGreaterThan(1000);
      expect(d.expires_at, JSON.stringify(bad)).toBeLessThanOrEqual(1000 + 86_400_000);
    }
  });

  it('parses form-encoded device responses and includes error_description in failures', async () => {
    const formRes = await startDeviceAuthorization(
      { url: 'https://github.com/login/device/code', clientId: 'Ov23liTest', scopes: ['repo'] },
      {
        fetch: (async () =>
          new Response(
            'device_code=gh-dev&user_code=GH12-3456&verification_uri=https%3A%2F%2Fgithub.com%2Flogin%2Fdevice&expires_in=900&interval=5',
            { status: 200, headers: { 'content-type': 'application/x-www-form-urlencoded' } },
          )) as typeof fetch,
        now: () => 2000,
        dev: false,
      },
    );
    expect(formRes).toEqual({
      device_code: 'gh-dev',
      user_code: 'GH12-3456',
      verification_uri: 'https://github.com/login/device',
      expires_at: 2000 + 900_000,
      interval_ms: 5000,
    });

    await expect(
      startDeviceAuthorization(
        { url: 'https://github.com/login/device/code', clientId: 'Ov23liBad', scopes: [] },
        {
          fetch: (async () =>
            json(
              { error: 'unauthorized_client', error_description: 'The device flow is not enabled for this app.' },
              400,
            )) as typeof fetch,
          now: () => 0,
          dev: false,
        },
      ),
    ).rejects.toThrow(/unauthorized_client.*device flow is not enabled/);

    // pollDeviceToken surfaces slow_down intervalSec and expired_token distinctly on HTTP 200 (GitHub).
    const slow = await pollDeviceToken(
      { tokenUrl: 'https://github.com/login/oauth/access_token', clientId: 'Ov23li', deviceCode: 'd' },
      {
        fetch: (async () => json({ error: 'slow_down', interval: 15 }, 200)) as typeof fetch,
        now: () => 0,
        dev: false,
      },
    );
    expect(slow).toEqual({ pending: true, slowDown: true, intervalSec: 15 });

    const exp = await pollDeviceToken(
      { tokenUrl: 'https://github.com/login/oauth/access_token', clientId: 'Ov23li', deviceCode: 'd' },
      {
        fetch: (async () =>
          json({ error: 'expired_token', error_description: 'This device_code has expired.' }, 200)) as typeof fetch,
        now: () => 0,
        dev: false,
      },
    );
    expect(exp).toEqual({ expired: true });
  });
});

describe('device_code optional client_id, GitHub HTTP 200, expiry/restart, transient errors & upgrade', () => {
  let h: Harness;
  let m: AppsModule;

  afterEach(async () => {
    await m?.close();
    h?.cleanup();
  });

  const makeDeviceApp = (clientId?: string): BuiltinApp => ({
    manifest: {
      manifest_version: 1,
      bundle_id: 'dev.opentruffle.test.gh',
      name: 'GitHub Test',
      connections: 'multi',
      foreground: { mcp: { port: 0, path: '/' } },
      requires_internet: true,
      install_steps: [
        {
          type: 'device_code',
          scope: 'connection',
          provider: {
            device_authorization_url: 'https://github.com/login/device/code',
            token_url: 'https://github.com/login/oauth/access_token',
            ...(clientId ? { client_id: clientId } : {}),
            scopes: ['repo', 'notifications'],
          },
        },
        { type: 'welcome', markdown: 'Connected.' },
      ],
    },
    foreground: () => [],
  });

  it('prompts a 1-field client_id form when omitted, saves deviceClientId, and starts Device Flow', async () => {
    const seenClientIds: string[] = [];
    const pollResponses: Response[] = [
      json({ error: 'authorization_pending' }, 200),
      json({ access_token: 'gho_abc', token_type: 'bearer', scope: 'repo,notifications' }, 200),
    ];
    h = harness({ builtinApps: [makeDeviceApp()] });
    m = apps(h, {
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        const form = new URLSearchParams(String(init?.body ?? ''));
        if (url === 'https://github.com/login/device/code') {
          seenClientIds.push(form.get('client_id') ?? '');
          return json({
            device_code: 'gh-dev-1',
            user_code: 'ABCD-1234',
            verification_uri: 'https://github.com/login/device',
            expires_in: 900,
            interval: 5,
          });
        }
        if (url === 'https://github.com/login/oauth/access_token') {
          expect(form.get('client_id')).toBe('Ov23liUser123');
          return pollResponses.shift() ?? json({ error: 'authorization_pending' }, 200);
        }
        throw new TypeError(`unexpected fetch ${url}`);
      }) as typeof fetch,
    });

    const s = await m.install({ source: 'dev.opentruffle.test.gh' });
    let cur = (await m.installer.settled(s.id))!;
    expect(cur.status).toBe('awaiting_user');
    expect(cur.prompt?.type).toBe('form');
    if (cur.prompt?.type === 'form') {
      expect(cur.prompt.fields).toHaveLength(1);
      expect(cur.prompt.fields[0]).toMatchObject({ id: 'client_id', label: 'OAuth App Client ID', secret: false });
      expect(cur.prompt.fields[0]!.help).toMatch(/Device Flow/i);
    }

    // Blank client_id is rejected and keeps the 1-field form.
    await m.installer.answer(s.id, { client_id: '   ' });
    cur = (await m.installer.settled(s.id))!;
    expect(cur.status).toBe('awaiting_user');
    expect(cur.error).toBe('OAuth App Client ID is required');
    expect(cur.prompt?.type).toBe('form');

    // Submitting a client_id starts Device Flow immediately.
    await m.installer.answer(s.id, { client_id: '  Ov23liUser123  ' });
    cur = (await m.installer.settled(s.id))!;
    expect(seenClientIds).toEqual(['Ov23liUser123']);
    expect(cur.error).toBeNull();
    expect(cur.prompt).toMatchObject({
      type: 'device_code',
      verification_uri: 'https://github.com/login/device',
      user_code: 'ABCD-1234',
    });

    await h.clock.advanceAsync(5_000);
    await m.installer.settled(s.id);
    await h.clock.advanceAsync(5_000);
    cur = (await m.installer.settled(s.id))!;
    expect(cur.status).toBe('done');
    const conn = m.repo.connection(cur.connection_id!)!;
    const secrets = (await m.vault.get(conn.vault_ref!)) as unknown as StoredSecrets;
    expect(secrets.oauth).toMatchObject({ access_token: 'gho_abc' });
    expect(secrets.client).toMatchObject({ client_id: 'Ov23liUser123' });
  });

  it('honours GitHub HTTP 200 authorization_pending, slow_down interval, and expired_token + restart', async () => {
    let deviceSeq = 0;
    let pollCount = 0;
    const pollResponses: Response[] = [
      json({ error: 'authorization_pending' }, 200),
      json({ error: 'slow_down', interval: 15 }, 200),
      json({ error: 'expired_token', error_description: 'This device_code has expired.' }, 200),
      json({ access_token: 'gho_fresh', token_type: 'bearer', scope: 'repo,notifications' }, 200),
    ];
    h = harness({ builtinApps: [makeDeviceApp('Ov23liBuiltIn')] });
    m = apps(h, {
      fetch: (async (input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url === 'https://github.com/login/device/code') {
          deviceSeq++;
          return json({
            device_code: `dev-${deviceSeq}`,
            user_code: `CODE-000${deviceSeq}`,
            verification_uri: 'https://github.com/login/device',
            expires_in: 600,
            interval: 5,
          });
        }
        if (url === 'https://github.com/login/oauth/access_token') {
          pollCount++;
          return pollResponses.shift() ?? json({ error: 'authorization_pending' }, 200);
        }
        throw new TypeError(`unexpected fetch ${url}`);
      }) as typeof fetch,
    });

    const s = await m.install({ source: 'dev.opentruffle.test.gh' });
    let cur = (await m.installer.settled(s.id))!;
    expect(cur.prompt).toMatchObject({ type: 'device_code', user_code: 'CODE-0001' });

    // Poll 1: authorization_pending (5s).
    await h.clock.advanceAsync(5_000);
    await m.installer.settled(s.id);
    expect(pollCount).toBe(1);

    // Poll 2: slow_down with server interval=15 (15s > 5s+5s).
    await h.clock.advanceAsync(5_000);
    await m.installer.settled(s.id);
    expect(pollCount).toBe(2);

    // Must not poll after 10s or 14.999s — respects server interval of 15s.
    await h.clock.advanceAsync(14_999);
    await m.installer.settled(s.id);
    expect(pollCount).toBe(2);

    // Poll 3 at 15s: expired_token -> stops polling, keeps device_code prompt, sets error.
    await h.clock.advanceAsync(1);
    cur = (await m.installer.settled(s.id))!;
    expect(pollCount).toBe(3);
    expect(cur.status).toBe('awaiting_user');
    expect(cur.error).toBe(DEVICE_EXPIRED_ERROR);
    expect(cur.prompt).toMatchObject({ type: 'device_code', user_code: 'CODE-0001' });

    // Polling has stopped: advancing the clock makes no further token requests.
    await h.clock.advanceAsync(60_000);
    await m.installer.settled(s.id);
    expect(pollCount).toBe(3);

    // Restarting requests a fresh device code and resumes polling.
    await m.installer.answer(s.id, { restart: true });
    cur = (await m.installer.settled(s.id))!;
    expect(cur.status).toBe('awaiting_user');
    expect(cur.error).toBeNull();
    expect(cur.prompt).toMatchObject({ type: 'device_code', user_code: 'CODE-0002' });

    await h.clock.advanceAsync(5_000);
    cur = (await m.installer.settled(s.id))!;
    expect(pollCount).toBe(4);
    expect(cur.status).toBe('done');
  });

  it('handles local expiry cleanly and preserves user-supplied deviceClientId on restart', async () => {
    let deviceSeq = 0;
    let pollCount = 0;
    h = harness({ builtinApps: [makeDeviceApp()] });
    m = apps(h, {
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        const form = new URLSearchParams(String(init?.body ?? ''));
        if (url === 'https://github.com/login/device/code') {
          expect(form.get('client_id')).toBe('Ov23liSticky');
          deviceSeq++;
          return json({
            device_code: `dev-${deviceSeq}`,
            user_code: `LOC-000${deviceSeq}`,
            verification_uri: 'https://github.com/login/device',
            expires_in: 4,
            interval: 5,
          });
        }
        if (url === 'https://github.com/login/oauth/access_token') {
          pollCount++;
          return json({ access_token: 'gho_after_restart', token_type: 'bearer' }, 200);
        }
        throw new TypeError(`unexpected fetch ${url}`);
      }) as typeof fetch,
    });

    const s = await m.install({ source: 'dev.opentruffle.test.gh' });
    await m.installer.settled(s.id);
    await m.installer.answer(s.id, { client_id: 'Ov23liSticky' });
    let cur = (await m.installer.settled(s.id))!;
    expect(cur.prompt).toMatchObject({ type: 'device_code', user_code: 'LOC-0001' });

    // First poll fires at +5s, past expires_in=4s -> local expiry without calling token endpoint.
    await h.clock.advanceAsync(5_000);
    cur = (await m.installer.settled(s.id))!;
    expect(pollCount).toBe(0);
    expect(cur.status).toBe('awaiting_user');
    expect(cur.error).toBe(DEVICE_EXPIRED_ERROR);
    expect(cur.prompt).toMatchObject({ type: 'device_code', user_code: 'LOC-0001' });

    // Restarting reuses saved deviceClientId without re-showing the client_id form.
    await m.installer.answer(s.id, { restart: true });
    cur = (await m.installer.settled(s.id))!;
    expect(deviceSeq).toBe(2);
    expect(cur.error).toBeNull();
    expect(cur.prompt).toMatchObject({ type: 'device_code', user_code: 'LOC-0002' });
  });

  it('tolerates up to 5 consecutive transient 5xx/network errors and resets on pending', async () => {
    const outcomes: Array<() => Response | Promise<Response>> = [
      () => new Response('Bad Gateway', { status: 502 }),
      () => Promise.reject(new TypeError('fetch failed')),
      () => json({ error: 'server_error' }, 503),
      () => new Response('Gateway Timeout', { status: 504 }),
      () => new Response('Unavailable', { status: 503 }),
      // 5 consecutive transient errors tolerated; next pending resets the counter to 0.
      () => json({ error: 'authorization_pending' }, 200),
      // 2 more transient errors still tolerated because counter reset!
      () => new Response('Unavailable', { status: 503 }),
      () => Promise.reject(new TypeError('network reset')),
      () => json({ access_token: 'gho_resilient', token_type: 'bearer' }, 200),
    ];
    h = harness({ builtinApps: [makeDeviceApp('Ov23liBuiltIn')] });
    m = apps(h, {
      fetch: (async (input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url === 'https://github.com/login/device/code') {
          return json({
            device_code: 'dev-1',
            user_code: 'TRY-0001',
            verification_uri: 'https://github.com/login/device',
            expires_in: 600,
            interval: 5,
          });
        }
        if (url === 'https://github.com/login/oauth/access_token') {
          return (outcomes.shift() ?? (() => new Response('Unavailable', { status: 503 })))();
        }
        throw new TypeError(`unexpected fetch ${url}`);
      }) as typeof fetch,
    });

    const s = await m.install({ source: 'dev.opentruffle.test.gh' });
    await m.installer.settled(s.id);
    for (let i = 0; i < 8; i++) {
      await h.clock.advanceAsync(5_000);
      const mid = (await m.installer.settled(s.id))!;
      expect(mid.status).toBe('awaiting_user');
    }
    await h.clock.advanceAsync(5_000);
    const done = (await m.installer.settled(s.id))!;
    expect(done.status).toBe('done');

    // Now verify 6 consecutive transient errors surface an error.
    const s2 = await m.install({ source: 'dev.opentruffle.test.gh' });
    await m.installer.settled(s2.id);
    for (let i = 0; i < 5; i++) {
      await h.clock.advanceAsync(5_000);
      expect((await m.installer.settled(s2.id))!.status).toBe('awaiting_user');
    }
    await h.clock.advanceAsync(5_000);
    const failed = (await m.installer.settled(s2.id))!;
    expect(failed.status).toBe('error');
    expect(failed.error).toMatch(/503/);
  });

  it('fromInstalled prefers live built-in manifest steps over stale SQLite manifest on reconnect & addConnection', async () => {
    const liveBuiltin = makeDeviceApp('Ov23liLive');
    h = harness({ builtinApps: [liveBuiltin] });
    m = apps(h, {
      fetch: (async (input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url === 'https://github.com/login/device/code') {
          return json({
            device_code: 'dev-live',
            user_code: 'LIVE-9999',
            verification_uri: 'https://github.com/login/device',
            expires_in: 600,
            interval: 5,
          });
        }
        if (url === 'https://github.com/login/oauth/access_token') {
          return json({ error: 'authorization_pending' }, 200);
        }
        throw new TypeError(`unexpected fetch ${url}`);
      }) as typeof fetch,
    });

    // Seed an existing SQLite install whose persisted manifest still has the legacy `oauth` step.
    const staleManifest = {
      ...liveBuiltin.manifest,
      install_steps: [
        { type: 'oauth', scope: 'connection', provider: { discover: true, scopes: ['repo'] }, pkce: true },
      ],
    };
    m.repo.insertApp({
      id: liveBuiltin.manifest.bundle_id,
      name: liveBuiltin.manifest.name,
      version: '1.0.0',
      source: 'builtin',
      manifest: staleManifest as never,
      image_digest: null,
    });
    m.repo.upsertRuntime({
      app_id: liveBuiltin.manifest.bundle_id,
      runner: 'builtin',
      source_ref: liveBuiltin.manifest.bundle_id,
      image_ref: null,
      source_dir: null,
      install_config: {},
    });
    const vaultRef = 'connection:conn-legacy-gh';
    await m.vault.put(vaultRef, { values: {}, oauth: { access_token: 'old', token_type: 'Bearer' } });
    m.repo.insertConnection({
      id: 'conn-legacy-gh',
      app_id: liveBuiltin.manifest.bundle_id,
      label: 'default',
      permission: 'default',
      vault_ref: vaultRef,
    });

    // Reconnect upgrades to the live built-in's device_code step (not stale oauth!).
    const reconn = await m.installer.reconnect('conn-legacy-gh');
    const reconnSettled = (await m.installer.settled(reconn.id))!;
    expect(reconnSettled.status).toBe('awaiting_user');
    expect(reconnSettled.prompt).toMatchObject({
      type: 'device_code',
      verification_uri: 'https://github.com/login/device',
      user_code: 'LIVE-9999',
    });
    await m.installer.cancel(reconn.id);

    // Adding a second account also uses the live built-in's device_code step.
    const added = await m.installer.addConnection(liveBuiltin.manifest.bundle_id, 'work');
    const addedSettled = (await m.installer.settled(added.id))!;
    expect(addedSettled.status).toBe('awaiting_user');
    expect(addedSettled.prompt).toMatchObject({
      type: 'device_code',
      verification_uri: 'https://github.com/login/device',
      user_code: 'LIVE-9999',
    });
    await m.installer.cancel(added.id);
  });
});

describe('bash install steps and local apps', () => {
  let h: Harness;
  let m: AppsModule;
  let dir: string;
  beforeEach(() => {
    h = harness();
    m = apps(h, { processRunner: createProcessRunner({ log: h.log }) });
    dir = mkdtempSync(join(tmpdir(), 'ot-bash-app-'));
  });
  afterEach(async () => {
    await m.close();
    h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  });

  const manifest = (steps: string) =>
    writeFileSync(
      join(dir, 'opentruffle.app.yaml'),
      [
        'manifest_version: 1',
        'bundle_id: dev.example.setup',
        'name: Setup',
        'background: { command: ["true"], default_schedule: { kind: interval, every: 1h } }',
        'install_steps:',
        steps,
      ].join('\n'),
    );

  it('runs setup commands in the app directory with earlier answers in the environment', async () => {
    manifest(
      [
        '  - { type: text, id: region, label: Region, scope: install }',
        '  - { type: bash, run: \'echo "region=$OT_CONFIG_REGION" > "$OT_DATA_DIR/setup.txt"; pwd >> "$OT_DATA_DIR/setup.txt"\' }',
      ].join('\n'),
    );
    const s = await m.install({ source: dir });
    await m.installer.settled(s.id);
    await m.installer.answer(s.id, { region: 'eu' });
    const done = (await m.installer.settled(s.id))!;
    expect(done).toMatchObject({ status: 'done', error: null });
    const out = readFileSync(join(h.dataDir, 'apps', 'dev.example.setup', 'data', 'setup.txt'), 'utf8');
    expect(out.split('\n')[0]).toBe('region=eu');
    expect(out).toContain(dir.split('/').at(-1));
  });

  it('fails the session when a setup command fails and installs nothing', async () => {
    manifest("  - { type: bash, run: 'echo nope >&2; exit 7' }");
    const s = await m.install({ source: dir });
    const done = (await m.installer.settled(s.id))!;
    expect(done).toMatchObject({ status: 'error', error: 'setup step failed (exit 7)' });
    expect(m.apps()).toEqual([]);
    expect(existsSync(join(h.dataDir, 'apps', 'dev.example.setup', 'manifest.yaml'))).toBe(false);
  });

  it('bounds a setup command whose manifest sets timeout_s to 0', async () => {
    // 0 used to reach the runner as "no timeout": the command ran for as long as it liked.
    manifest("  - { type: bash, run: 'sleep 4', timeout_s: 0 }");
    const s = await m.install({ source: dir });
    const done = (await m.installer.settled(s.id))!;
    expect(done).toMatchObject({ status: 'error', error: 'setup step timed out after 1 s' });
  });

  it('does not kill a setup command at once when timeout_s is past what a timer can hold', async () => {
    manifest("  - { type: bash, run: 'sleep 0.4', timeout_s: 99999999999 }");
    const s = await m.install({ source: dir });
    expect((await m.installer.settled(s.id))!).toMatchObject({ status: 'done', error: null });
  });

  it('refuses a second connection to a single-connection app and a missing directory', async () => {
    manifest('  []');
    const s = await m.install({ source: dir });
    expect((await m.installer.settled(s.id))!.status).toBe('done');
    const again = await m.install({ source: dir });
    expect((await m.installer.settled(again.id))!).toMatchObject({
      status: 'error',
      error: 'Setup is already installed',
    });
    await expect(m.installer.addConnection('dev.example.setup')).rejects.toThrow(/single connection/);
    const missing = await m.install({ source: join(dir, 'nope') });
    expect((await m.installer.settled(missing.id))!.error).toMatch(/is not a directory/);
  });

  it('needs foreground.command to run a tools server without Podman', async () => {
    writeFileSync(
      join(dir, 'opentruffle.app.yaml'),
      'manifest_version: 1\nbundle_id: dev.example.fg\nname: Fg\nforeground: { mcp: { port: 8080 } }\n',
    );
    const s = await m.install({ source: dir });
    expect((await m.installer.settled(s.id))!.error).toMatch(/needs foreground.command/);
  });
});
