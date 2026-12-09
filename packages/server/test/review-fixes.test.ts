import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { migrate, openDb } from '@opentruffle/db';
import { createEventBus, createFakeClock, createSettings, nullLogger } from '@opentruffle/kernel';
import { pushTargets } from '@opentruffle/notify';
import { OtConfig, type SqlDb } from '@opentruffle/shared';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ServerApp } from '../src/app.js';
import { type AuthEnv, authMiddleware, createAuthServices } from '../src/auth/index.js';
import { runBackup } from '../src/backup.js';
import { type Core, migrationSources } from '../src/core.js';
import { HttpError } from '../src/http-util.js';
import { listen, type RunningServer } from '../src/listen.js';
import { applyStagedRestore, stageRestore } from '../src/restore.js';
import { authRoutes } from '../src/routes/auth.js';
import { eventStream } from '../src/sse.js';
import { createServerState } from '../src/state.js';
import { type Booted, boot, Client, FAST_ARGON2, PASSPHRASE, signedIn, until } from './helpers.js';

const memory = (id: string) => ({ entity: 'memory', op: 'create', id }) as const;

/** An open `GET /api/events` connection: the text received so far and whether the server ended it. */
async function openEvents(
  url: string,
  headers: Record<string, string>,
): Promise<{ status: number; text(): string; ended(): boolean; close(): void }> {
  const ctrl = new AbortController();
  const res = await fetch(`${url}/api/events?types=memory.changed`, {
    headers: { accept: 'text/event-stream', ...headers },
    signal: ctrl.signal,
  });
  let text = '';
  let ended = false;
  if (res.body) {
    void (async () => {
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          text += value;
        }
        ended = true;
      } catch {
        // aborted by close()
      }
    })();
  }
  return { status: res.status, text: () => text, ended: () => ended, close: () => ctrl.abort() };
}

describe('event streams end with the credential that opened them', () => {
  it('sends nothing more once the credential stops being valid', async () => {
    const bus = createEventBus();
    let valid = true;
    const stream = eventStream(bus, { cursor: null, heartbeatMs: 0, alive: () => valid });
    bus.emit('memory.changed', memory('while-signed-in'));
    valid = false;
    bus.emit('memory.changed', memory('after-sign-out'));
    // The stream is closed, so reading it to the end returns instead of waiting for more events.
    const text = await Promise.race([
      new Response(stream).text(),
      new Promise<string>((resolve) => setTimeout(() => resolve('stream still open'), 2000)),
    ]);
    expect(text).toContain('while-signed-in');
    expect(text).not.toContain('after-sign-out');
    expect(text).not.toBe('stream still open');
  });

  it('closes an idle stream on the next heartbeat', async () => {
    const bus = createEventBus();
    let valid = true;
    const stream = eventStream(bus, { cursor: null, heartbeatMs: 20, alive: () => valid });
    valid = false;
    const text = await Promise.race([
      new Response(stream).text(),
      new Promise<string>((resolve) => setTimeout(() => resolve('stream still open'), 2000)),
    ]);
    expect(text).not.toBe('stream still open');
    expect(text).not.toContain('keep-alive');
  });

  describe('GET /api/events on a running server', () => {
    let b: Booted;
    let owner: Client;

    beforeAll(async () => {
      b = await boot();
      owner = await signedIn(b.url);
    }, 60_000);

    afterAll(async () => {
      await b?.close();
    });

    const emit = (id: string) => b.ot.core.bus.emit('memory.changed', memory(id));

    async function secondDevice(): Promise<Client> {
      const c = new Client(b.url);
      const r = await c.req('POST', '/api/auth/login', { passphrase: PASSPHRASE, device_name: 'Old laptop' });
      expect(r.status).toBe(200);
      return c;
    }

    it('signing out ends the stream of that session and leaves the others open', async () => {
      const other = await secondDevice();
      const mine = await openEvents(b.url, owner.headers());
      const theirs = await openEvents(b.url, other.headers());
      try {
        expect(mine.status).toBe(200);
        expect(theirs.status).toBe(200);
        emit('logout-before');
        await until(() => theirs.text().includes('logout-before') && mine.text().includes('logout-before'));

        expect((await other.req('POST', '/api/auth/logout')).status).toBe(200);
        emit('logout-after');
        await until(() => mine.text().includes('logout-after'), 5000, 'the owner stream to carry on');
        await until(() => theirs.ended(), 5000, 'the signed-out stream to end');
        expect(theirs.text()).not.toContain('logout-after');
        expect(mine.ended()).toBe(false);
      } finally {
        mine.close();
        theirs.close();
      }
    }, 20_000);

    it('signing out tells the browser to drop its HTTP cache, where attachments sit for a year', async () => {
      // Signing out, and removing the device you are on.
      const a = await secondDevice();
      const out = await a.req('POST', '/api/auth/logout');
      expect(out.status).toBe(200);
      expect(out.headers.get('clear-site-data')).toBe('"cache"');

      const b2 = await secondDevice();
      const me = (await b2.req<{ device_id: string }>('GET', '/api/auth/status')).body.device_id;
      const gone = await b2.req('DELETE', `/api/devices/${me}`);
      expect(gone.status).toBe(200);
      expect(gone.headers.get('clear-site-data')).toBe('"cache"');

      // Not on anything else: removing another device leaves this browser's cache alone, and the
      // offline shell (CacheStorage, cleared by "storage") is never named.
      const c = await secondDevice();
      const theirs = (await c.req<{ device_id: string }>('GET', '/api/auth/status')).body.device_id;
      const other = await owner.req('DELETE', `/api/devices/${theirs}`);
      expect(other.status).toBe(200);
      expect(other.headers.get('clear-site-data')).toBeNull();
      expect((await owner.req('GET', '/api/auth/status')).headers.get('clear-site-data')).toBeNull();
    }, 20_000);

    it('removing a device ends its stream', async () => {
      const other = await secondDevice();
      const status = await other.req<{ device_id: string }>('GET', '/api/auth/status');
      const theirs = await openEvents(b.url, other.headers());
      try {
        emit('remove-before');
        await until(() => theirs.text().includes('remove-before'));
        expect((await owner.req('DELETE', `/api/devices/${status.body.device_id}`)).status).toBe(200);
        emit('remove-after');
        await until(() => theirs.ended(), 5000, 'the removed device stream to end');
        expect(theirs.text()).not.toContain('remove-after');
      } finally {
        theirs.close();
      }
    }, 20_000);

    it('revoking an API key ends the streams opened with it', async () => {
      const created = await owner.req<{ id: string; key: string }>('POST', '/api/api-keys', {
        label: 'dashboard',
        scopes: ['api'],
      });
      expect(created.status).toBe(201);
      const stream = await openEvents(b.url, { authorization: `Bearer ${created.body.key}` });
      try {
        expect(stream.status).toBe(200);
        emit('key-before');
        await until(() => stream.text().includes('key-before'));
        expect((await owner.req('DELETE', `/api/api-keys/${created.body.id}`)).status).toBe(200);
        emit('key-after');
        await until(() => stream.ended(), 5000, 'the revoked key stream to end');
        expect(stream.text()).not.toContain('key-after');
      } finally {
        stream.close();
      }
    }, 20_000);

    it('changing the passphrase ends the stream of every other session', async () => {
      const other = await secondDevice();
      const mine = await openEvents(b.url, owner.headers());
      const theirs = await openEvents(b.url, other.headers());
      try {
        emit('passphrase-before');
        await until(() => theirs.text().includes('passphrase-before') && mine.text().includes('passphrase-before'));
        const changed = await owner.req('POST', '/api/auth/passphrase', {
          current: PASSPHRASE,
          new: 'a different long passphrase',
        });
        expect(changed.status).toBe(200);
        emit('passphrase-after');
        await until(() => mine.text().includes('passphrase-after'), 5000, 'the owner stream to carry on');
        await until(() => theirs.ended(), 5000, 'the other session stream to end');
        expect(theirs.text()).not.toContain('passphrase-after');
        expect(mine.ended()).toBe(false);
      } finally {
        mine.close();
        theirs.close();
      }
    }, 20_000);
  });
});

const BASE = 'http://127.0.0.1:7300';

/** The auth routes behind the auth middleware over a fresh database, as a browser would call them. */
function authApp() {
  const clock = createFakeClock();
  const db: SqlDb = openDb();
  migrate(db, { sources: migrationSources(), now: () => clock.now() });
  const settings = createSettings({ db, clock });
  const auth = createAuthServices(db, clock, createServerState(db, clock), {
    argon2: FAST_ARGON2,
    rpName: () => 'opentruffle',
  });
  const app = new Hono<AuthEnv>();
  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: { code: err.code, message: err.message } }, err.status);
    return c.json({ error: { code: 'internal', message: err.message } }, 500);
  });
  app.use('/api/*', authMiddleware({ sessions: auth.sessions, apiKeys: auth.apiKeys, now: () => clock.now() }));
  app.route('/api', authRoutes({ db, auth, settings, now: () => clock.now() }));

  /** POST as a browser would; returns the status, the body and the session it left the browser with. */
  const post = async (path: string, body: unknown, cookie = '') => {
    const res = await app.request(`${BASE}/api${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE, ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body ?? {}),
    });
    const set = /ot_session=([^;]*)/.exec(res.headers.get('set-cookie') ?? '');
    const json = (await res.json()) as {
      session?: { device_id: string };
      recovery_codes?: string[];
    };
    return { status: res.status, json, cookie: set ? (set[1] ? `ot_session=${set[1]}` : '') : cookie };
  };
  /** What the browser's PushManager subscription looks like once notify has stored it. */
  const subscribe = (deviceId: string) => {
    db.prepare('UPDATE devices SET push_endpoint = ?, push_p256dh = ?, push_auth = ? WHERE id = ?').run(
      `https://push.example.com/send/${deviceId}`,
      'p256dh',
      'auth',
      deviceId,
    );
  };
  const targets = () => pushTargets(db).map((t) => t.deviceId);
  return { post, subscribe, targets };
}

/** The owner's phone (from setup) and a second browser signed in with the passphrase, both subscribed. */
async function twoDevices() {
  const t = authApp();
  const phone = await t.post('/auth/setup', { passphrase: PASSPHRASE, device_name: 'Phone' });
  expect(phone.status).toBe(201);
  const laptop = await t.post('/auth/login', { passphrase: PASSPHRASE, device_name: 'Shared laptop' });
  expect(laptop.status).toBe(200);
  const phoneId = phone.json.session!.device_id;
  const laptopId = laptop.json.session!.device_id;
  t.subscribe(phoneId);
  t.subscribe(laptopId);
  expect(t.targets().sort()).toEqual([phoneId, laptopId].sort());
  return { ...t, phone, laptop, phoneId, laptopId, codes: phone.json.recovery_codes! };
}

describe('a signed-out device stops receiving push notifications', () => {
  it('signing out forgets the subscription of that device only', async () => {
    const t = await twoDevices();
    expect((await t.post('/auth/logout', {}, t.laptop.cookie)).status).toBe(200);
    expect(t.targets()).toEqual([t.phoneId]);
  });

  it('signing in again on a device that is already signed in keeps its subscription', async () => {
    const t = await twoDevices();
    const again = await t.post('/auth/login', { passphrase: PASSPHRASE }, t.laptop.cookie);
    expect(again.status).toBe(200);
    expect(again.json.session!.device_id).toBe(t.laptopId);
    expect(t.targets().sort()).toEqual([t.phoneId, t.laptopId].sort());
  });

  it('changing the passphrase forgets the subscription of every device it signs out', async () => {
    const t = await twoDevices();
    const changed = await t.post(
      '/auth/passphrase',
      { current: PASSPHRASE, new: 'a different long passphrase' },
      t.phone.cookie,
    );
    expect(changed.status).toBe(200);
    expect(t.targets()).toEqual([t.phoneId]);
  });

  it('a recovery code forgets the subscription of every device from before', async () => {
    const t = await twoDevices();
    const recovered = await t.post('/auth/recovery', {
      code: t.codes[0],
      new_passphrase: 'a different long passphrase',
      device_name: 'New phone',
    });
    expect(recovered.status).toBe(200);
    expect(t.targets()).toEqual([]);
  });
});

describe('the passphrase limit is the one the hasher has', () => {
  it('a passphrase too long to hash is refused before the recovery code is spent', async () => {
    const t = await twoDevices();
    // Under 1024 characters, so it passed the request schema, but over the 1024 bytes the hasher takes.
    const tooLong = await t.post('/auth/recovery', { code: t.codes[0], new_passphrase: 'é'.repeat(600) });
    expect(tooLong.status).toBe(400);
    const retry = await t.post('/auth/recovery', { code: t.codes[0], new_passphrase: 'a different long passphrase' });
    expect(retry.status).toBe(200);
  });

  it('setup and a passphrase change answer 400, not 500', async () => {
    const fresh = authApp();
    const setup = await fresh.post('/auth/setup', { passphrase: 'é'.repeat(600), device_name: 'Phone' });
    expect(setup.status).toBe(400);
    const t = await twoDevices();
    const changed = await t.post('/auth/passphrase', { current: PASSPHRASE, new: 'é'.repeat(600) }, t.phone.cookie);
    expect(changed.status).toBe(400);
  });
});

describe('WebSockets end with the session that opened them and with the server', () => {
  let running: RunningServer | null = null;
  const clients: Socket[] = [];

  afterEach(async () => {
    for (const c of clients.splice(0)) c.destroy();
    await running?.close();
    running = null;
  });

  /** The listeners over a real session store, with a browser module that accepts any authorised upgrade. */
  async function setup() {
    const clock = createFakeClock();
    const db: SqlDb = openDb();
    migrate(db, { sources: migrationSources(), now: () => clock.now() });
    const auth = createAuthServices(db, clock, createServerState(db, clock), {
      argon2: FAST_ARGON2,
      rpName: () => 'opentruffle',
    });
    const browser = {
      upgradeHandler:
        (u: { authorize: (req: IncomingMessage) => boolean | Promise<boolean> }) =>
        (req: IncomingMessage, socket: Duplex) => {
          void Promise.resolve(u.authorize(req)).then((ok) => {
            if (ok)
              socket.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n');
            else socket.end('HTTP/1.1 401 Unauthorized\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
          });
          return true;
        },
    };
    const core = { config: OtConfig.parse({}), log: nullLogger, auth, browser } as unknown as Core;
    const app = { app: new Hono<AuthEnv>(), close: async () => {} } satisfies ServerApp;
    running = await listen(core, app, {
      host: '127.0.0.1',
      port: 0,
      lan: false,
      controlSocket: null,
      upgradeRecheckMs: 20,
    });
    const token = auth.sessions.create(auth.sessions.createDevice('Laptop', null).id).token;

    /** Open a WebSocket the way the noVNC page does; resolves once the server has switched protocols. */
    const open = async (): Promise<{ closed: () => boolean }> => {
      const { host, port } = new URL(running!.url);
      const socket = connect(Number(port), host.split(':')[0]!);
      clients.push(socket);
      let closed = false;
      socket.on('close', () => {
        closed = true;
      });
      socket.on('error', () => {});
      const head = await new Promise<string>((resolve) => {
        socket.once('data', (d) => resolve(d.toString('latin1')));
        socket.write(
          [
            'GET /api/browser/vnc/websockify HTTP/1.1',
            `host: ${host}`,
            `origin: ${running!.url}`,
            `cookie: ot_session=${token}`,
            'connection: Upgrade',
            'upgrade: websocket',
            '',
            '',
          ].join('\r\n'),
        );
      });
      expect(head).toContain('101 Switching Protocols');
      return { closed: () => closed };
    };
    return { auth, token, open };
  }

  it('drops an open WebSocket once its session is signed out', async () => {
    const t = await setup();
    const ws = await t.open();
    await new Promise((r) => setTimeout(r, 100));
    expect(ws.closed()).toBe(false);
    t.auth.sessions.revoke(t.token);
    await until(() => ws.closed(), 3000, 'the signed-out WebSocket to be dropped');
  });

  it('closing the server does not wait for an open WebSocket', async () => {
    const t = await setup();
    const ws = await t.open();
    const server = running!;
    running = null;
    const closed = await Promise.race([
      server.close().then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
    ]);
    expect(closed).toBe(true);
    await until(() => ws.closed(), 3000, 'the WebSocket to be closed with the server');
  });
});

describe('a restore does not bring revoked access back', () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'ot-review-restore-'));
  });
  afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

  it('keeps sessions, API keys, passkeys and push subscriptions revoked since the backup revoked', async () => {
    const clock = createFakeClock(Date.UTC(2026, 11, 1, 3, 30));
    const dbPath = join(dataDir, 'db', 'opentruffle.sqlite');
    const services = (db: SqlDb) =>
      createAuthServices(db, clock, createServerState(db, clock), { argon2: FAST_ARGON2, rpName: () => 'opentruffle' });
    const subscribe = (db: SqlDb, deviceId: string) =>
      db
        .prepare('UPDATE devices SET push_endpoint = ?, push_p256dh = ?, push_auth = ? WHERE id = ?')
        .run(`https://push.example.com/send/${deviceId}`, 'p256dh', 'auth', deviceId);
    const passkey = (db: SqlDb, id: string) =>
      db
        .prepare(
          "INSERT INTO credentials(id, kind, label, public_key, sign_count, created_at) VALUES (?, 'passkey', ?, x'00', 0, 1)",
        )
        .run(id, id);

    mkdirSync(join(dataDir, 'db'), { recursive: true });
    const db = openDb(dbPath);
    migrate(db, { sources: migrationSources(), now: () => clock.now() });
    const auth = services(db);
    const phone = auth.sessions.createDevice('Phone', null);
    const laptop = auth.sessions.createDevice('Lost laptop', null);
    const phoneToken = auth.sessions.create(phone.id).token;
    const laptopToken = auth.sessions.create(laptop.id).token;
    subscribe(db, phone.id);
    subscribe(db, laptop.id);
    const kept = auth.apiKeys.create('home automation', ['api']);
    const leaked = auth.apiKeys.create('leaked', ['api']);
    passkey(db, 'passkey-kept');
    passkey(db, 'passkey-removed');
    await runBackup({ db, dataDir, clock, log: nullLogger });

    // After the backup the owner removes the laptop, revokes the leaked key and removes a passkey.
    clock.advance(3600_000);
    expect(auth.sessions.deleteDevice(laptop.id)).toBe(true);
    expect(auth.apiKeys.revoke(leaked.id)).toBe(true);
    expect(auth.passkeys.remove('passkey-removed')).toBe(true);

    await stageRestore(
      { dataDir, log: nullLogger, now: () => clock.now(), live: db },
      { backup: 'latest', confirm: 'RESTORE' },
    );
    db.close();
    expect(readdirSync(join(dataDir, 'restore')).sort()).toEqual(['pending.json', 'staged.sqlite']);
    expect(applyStagedRestore(dataDir, nullLogger, clock.now())).toBe('opentruffle-2026-12-01.sqlite.zst');

    const restored = openDb(dbPath);
    try {
      const after = services(restored);
      expect(after.sessions.resolve(laptopToken)).toBeNull();
      expect(after.sessions.resolve(phoneToken)?.deviceId).toBe(phone.id);
      expect(after.apiKeys.verify(leaked.key)).toBeNull();
      expect(after.apiKeys.verify(kept.key)?.id).toBe(kept.id);
      expect(after.passkeys.list().map((p) => p.id)).toEqual(['passkey-kept']);
      expect(pushTargets(restored).map((t) => t.deviceId)).toEqual([phone.id]);
    } finally {
      restored.close();
    }
  });
});
