import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DeclarativePushPayload } from '@opentruffle/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildDeclarativePayload,
  classicNotification,
  createNotifier,
  http,
  MAX_PUSH_PLAINTEXT,
  normaliseSubscription,
  pushTopic,
  resolveLink,
  SubscriptionError,
  truncateUtf8,
  VAPID_VAULT_REF,
} from '../src/index.js';
import {
  addDevice,
  type BrowserKeys,
  browserKeys,
  decryptAes128gcm,
  type Harness,
  harness,
  json,
  memoryVault,
  verifyVapid,
} from './helpers.js';

interface Captured {
  path: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

/** A local push service: accepts encrypted messages per path and answers with a scripted status. */
async function mockPushService() {
  const captured: Captured[] = [];
  const status = new Map<string, number>();
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const path = req.url ?? '/';
      captured.push({ path, headers: req.headers, body: Buffer.concat(chunks) });
      res.statusCode = status.get(path) ?? 201;
      res.end(res.statusCode === 201 ? '' : 'push service says no');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    captured,
    status,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const subscribe = async (h: Harness, deviceId: string, endpoint: string, keys: BrowserKeys) => {
  const app = http(h);
  return app.request(`/devices/${deviceId}/push`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint, expirationTime: null, keys: { p256dh: keys.p256dh, auth: keys.auth } }),
  });
};

describe('Web Push through a mock push service', () => {
  let push: Awaited<ReturnType<typeof mockPushService>>;
  let h: Harness;

  beforeEach(async () => {
    push = await mockPushService();
    h = harness();
    h.config = { ...h.config, dev: true };
  });
  afterEach(async () => {
    await push.close();
  });

  it('encrypts a Declarative Web Push payload the subscriber can decrypt, signed with VAPID', async () => {
    addDevice(h.db, 'phone');
    const keys = browserKeys();
    const res = await subscribe(h, 'phone', `${push.origin}/push/phone-sub`, keys);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: 'phone', has_push: true, notify: true });

    const vapidRes = await http(h).request('/push/vapid');
    const { public_key } = (await vapidRes.json()) as { public_key: string };
    expect(Buffer.from(public_key, 'base64url')).toHaveLength(65);

    const notifier = createNotifier(h);
    const out = await notifier.send({
      title: 'Table for two booked',
      body: 'Osteria Fina, Friday 8pm — confirmation #A1',
      urgency: 'high',
      link: '/convo?node=123',
      tag: 'card:abc',
      badge: 3,
    });
    expect(out).toMatchObject({ status: 'sent', deliveredVia: ['push'] });
    expect(push.captured).toHaveLength(1);
    const msg = push.captured[0]!;
    expect(msg.path).toBe('/push/phone-sub');

    // RFC 8030 headers derived from the urgency mapping and tag.
    expect(msg.headers['content-encoding']).toBe('aes128gcm');
    expect(msg.headers['content-type']).toBe('application/octet-stream');
    expect(msg.headers.urgency).toBe('high');
    expect(Number(msg.headers.ttl)).toBe(86400);
    expect(msg.headers.topic).toBe(pushTopic('card:abc'));
    expect(msg.headers.topic!.length).toBeLessThanOrEqual(32);

    // RFC 8292 VAPID: ES256 JWT for this push service's origin, signed by our key.
    const claims = verifyVapid(String(msg.headers.authorization), public_key);
    expect(claims.aud).toBe(push.origin);
    expect(claims.sub).toBe('https://box.example.ts.net');
    expect(Number(claims.exp)).toBeGreaterThan(Date.now() / 1000);

    // RFC 8291: decrypt with the browser's private key and auth secret.
    const payload = JSON.parse(decryptAes128gcm(msg.body, keys));
    expect(DeclarativePushPayload.parse(payload)).toEqual(payload);
    expect(payload).toEqual({
      web_push: 8030,
      notification: {
        title: 'Table for two booked',
        body: 'Osteria Fina, Friday 8pm — confirmation #A1',
        navigate: 'https://box.example.ts.net/convo?node=123',
        tag: 'card:abc',
      },
      app_badge: '3',
    });

    // Classic fallback: a non-declarative browser hands the same JSON to our service worker.
    expect(classicNotification(payload)).toEqual({
      title: 'Table for two booked',
      options: {
        body: 'Osteria Fina, Friday 8pm — confirmation #A1',
        tag: 'card:abc',
        data: { navigate: 'https://box.example.ts.net/convo?node=123' },
      },
      badge: 3,
    });

    const row = notifier.get(out.id)!;
    expect(row).toMatchObject({ status: 'sent', delivered_via: ['push'], attempts: 1 });
    expect(h.events.filter((e) => e.type === 'notification')).toHaveLength(1);
  });

  it('sends to every subscribed device with notify on and maps low urgency to a silent push', async () => {
    addDevice(h.db, 'phone', { createdAt: 1 });
    addDevice(h.db, 'laptop', { createdAt: 2 });
    addDevice(h.db, 'muted', { createdAt: 3, notify: false });
    const phone = browserKeys();
    const laptop = browserKeys();
    const muted = browserKeys();
    await subscribe(h, 'phone', `${push.origin}/p`, phone);
    await subscribe(h, 'laptop', `${push.origin}/l`, laptop);
    await subscribe(h, 'muted', `${push.origin}/m`, muted);

    await createNotifier(h).notify({ title: 'FYI', body: 'Weekly review is ready', urgency: 'low' });
    expect(push.captured.map((c) => c.path).sort()).toEqual(['/l', '/p']);
    const byPath = new Map(push.captured.map((c) => [c.path, c]));
    expect(byPath.get('/p')!.headers.urgency).toBe('low');
    expect(byPath.get('/p')!.headers.topic).toBeUndefined();
    const decoded = JSON.parse(decryptAes128gcm(byPath.get('/l')!.body, laptop));
    expect(decoded.notification).toEqual({
      title: 'FYI',
      body: 'Weekly review is ready',
      navigate: 'https://box.example.ts.net/',
      silent: true,
    });
    // Each device's message is encrypted to its own keys.
    expect(() => decryptAes128gcm(byPath.get('/p')!.body, laptop)).toThrow();
  });

  it('removes subscriptions the push service reports gone and falls back to Telegram', async () => {
    addDevice(h.db, 'phone');
    const keys = browserKeys();
    await subscribe(h, 'phone', `${push.origin}/gone`, keys);
    push.status.set('/gone', 410);
    h.settings.set('notify_channels', {
      ...h.settings.get('notify_channels'),
      telegram_chat_id: '42',
    });
    const telegram: unknown[] = [];
    const realFetch = globalThis.fetch;
    const notifier = createNotifier({
      ...h,
      telegramApiBase: 'https://telegram.test',
      secrets: { telegramToken: async () => 'bot-token' },
      fetch: async (input, init) => {
        if (String(input).startsWith('https://telegram.test/')) {
          telegram.push(JSON.parse(String(init?.body)));
          return json({ ok: true, result: { message_id: 1 } });
        }
        return realFetch(input, init);
      },
    });
    const out = await notifier.send({ title: 'Approval needed', body: 'Send the invoice?', urgency: 'high' });
    expect(out).toMatchObject({ status: 'sent', deliveredVia: ['telegram'] });
    expect(push.captured).toHaveLength(1);
    expect(telegram).toHaveLength(1);
    const device = h.db.prepare('SELECT push_endpoint, push_p256dh, push_auth FROM devices WHERE id = ?').get('phone');
    expect(device).toEqual({ push_endpoint: null, push_p256dh: null, push_auth: null });
    expect(notifier.get(out.id)!.reason).toMatch(/push\(phone\): push service answered 410/);
  });

  it('retries a transient push failure through the job queue', async () => {
    addDevice(h.db, 'phone');
    const keys = browserKeys();
    await subscribe(h, 'phone', `${push.origin}/flaky`, keys);
    push.status.set('/flaky', 503);
    const notifier = createNotifier(h);
    const out = await notifier.send({ title: 'Delivery update', body: 'Out for delivery', urgency: 'normal' });
    expect(out.status).toBe('pending');
    expect(out.deliverAt).toBe(h.clock.now() + 30_000);
    expect(h.jobs.list({ type: 'notify.deliver', state: 'queued' })).toHaveLength(1);

    push.status.delete('/flaky');
    h.clock.advance(30_000);
    await h.jobs.drain();
    expect(notifier.get(out.id)).toMatchObject({ status: 'sent', delivered_via: ['push'], attempts: 2 });
    expect(push.captured).toHaveLength(2);
    // The in-app event fires once, not per attempt.
    expect(h.events.filter((e) => e.type === 'notification')).toHaveLength(1);
  });
});

describe('VAPID keys', () => {
  it('are generated once, kept in the vault, and stable across notifier instances', async () => {
    const h = harness();
    const vault = memoryVault();
    const first = await createNotifier({ ...h, vault }).vapidPublicKey();
    expect(vault.data.get(VAPID_VAULT_REF)).toMatchObject({ public_key: first });
    expect(String(vault.data.get(VAPID_VAULT_REF)?.private_key)).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // A fresh vault handle over the same store (a new process) reads the stored pair back.
    const reopened = memoryVault(Object.fromEntries(vault.data));
    const h2 = harness();
    expect(await createNotifier({ ...h2, vault: reopened }).vapidPublicKey()).toBe(first);
    expect(await (await http({ ...h2, vault: reopened }).request('/push/vapid')).json()).toEqual({
      public_key: first,
    });
  });

  it('fall back to the database without a vault and migrate into one later', async () => {
    const h = harness();
    const n1 = createNotifier(h);
    const key = await n1.vapidPublicKey();
    expect(await n1.vapidPublicKey()).toBe(key);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM notify_keys').get()).toEqual({ n: 1 });

    // Same database, new process, vault now wired: the key survives and moves into the vault.
    const vault = memoryVault();
    const { jobs: _old, ...rest } = h;
    const h2 = harness();
    const key2 = await createNotifier({ ...rest, jobs: h2.jobs, vault }).vapidPublicKey();
    expect(key2).toBe(key);
    expect(vault.data.get(VAPID_VAULT_REF)).toMatchObject({ public_key: key });
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM notify_keys').get()).toEqual({ n: 0 });
  });
});

describe('push subscription route', () => {
  it('validates subscriptions and reports unknown devices', async () => {
    const h = harness();
    addDevice(h.db, 'phone');
    const app = http(h);
    const post = (id: string, body: unknown) =>
      app.request(`/devices/${id}/push`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      });
    const keys = browserKeys();
    const good = { endpoint: 'https://push.example/abc', keys: { p256dh: keys.p256dh, auth: keys.auth } };

    expect((await post('nope', good)).status).toBe(404);
    expect(await (await post('nope', good)).json()).toMatchObject({ error: { code: 'not_found' } });
    expect((await post('phone', '{')).status).toBe(400);
    expect(await (await post('phone', { endpoint: 'x' })).json()).toMatchObject({
      error: { code: 'validation_error' },
    });
    const insecure = await post('phone', { ...good, endpoint: 'http://push.example/abc' });
    expect(insecure.status).toBe(400);
    expect(await insecure.json()).toMatchObject({ error: { code: 'invalid_subscription' } });
    const badKey = await post('phone', { ...good, keys: { ...good.keys, p256dh: 'AAAA' } });
    expect(await badKey.json()).toMatchObject({ error: { code: 'invalid_subscription' } });

    const ok = await post('phone', good);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      id: 'phone',
      name: 'Device phone',
      user_agent: 'test-agent',
      has_push: true,
      notify: true,
      created_at: 1,
      last_seen_at: null,
    });

    // Re-registering the same endpoint on another device moves it.
    addDevice(h.db, 'tablet');
    await post('tablet', good);
    const rows = h.db.prepare('SELECT id, push_endpoint FROM devices ORDER BY id').all();
    expect(rows).toEqual([
      { id: 'phone', push_endpoint: null },
      { id: 'tablet', push_endpoint: 'https://push.example/abc' },
    ]);
  });

  it('normalises standard base64 keys to base64url', () => {
    const keys = browserKeys();
    const std = Buffer.from(keys.p256dh, 'base64url').toString('base64');
    const t = normaliseSubscription({
      endpoint: 'https://push.example/x',
      keys: { p256dh: std, auth: Buffer.from(keys.auth, 'base64url').toString('base64') },
    });
    expect(t.p256dh).toBe(keys.p256dh);
    expect(t.auth).toBe(keys.auth);
    expect(() =>
      normaliseSubscription({ endpoint: 'https://push.example/x', keys: { p256dh: keys.p256dh, auth: 'AAAA' } }),
    ).toThrow(SubscriptionError);
  });
});

describe('payload helpers', () => {
  it('resolves links against the public URL and rejects external origins or other schemes', () => {
    const base = 'https://box.ts.net';
    expect(resolveLink('/convo?node=1', base)).toBe('https://box.ts.net/convo?node=1');
    expect(resolveLink('https://box.ts.net/home', base)).toBe('https://box.ts.net/home');
    expect(resolveLink('https://other.example/x', base)).toBe('https://box.ts.net/');
    expect(resolveLink('javascript:alert(1)', base)).toBe('https://box.ts.net/');
    expect(resolveLink(undefined, base)).toBe('https://box.ts.net/');
  });

  it('rejects loopback and private push endpoints in production mode', () => {
    const keys = browserKeys();
    const mk = (endpoint: string) => ({ endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } });
    expect(() => normaliseSubscription(mk('http://127.0.0.1:7301/push'))).toThrow(SubscriptionError);
    expect(() => normaliseSubscription(mk('https://192.168.1.5/push'))).toThrow(SubscriptionError);
    expect(() => normaliseSubscription(mk('https://169.254.169.254/latest'))).toThrow(SubscriptionError);
    expect(() => normaliseSubscription(mk('https://user:pass@push.example/x'))).toThrow(SubscriptionError);
    expect(normaliseSubscription(mk('http://127.0.0.1:9999/push'), { allowLocalHttp: true }).endpoint).toBe(
      'http://127.0.0.1:9999/push',
    );
  });

  it('shrinks oversized notifications to fit one push record', () => {
    const body = `${'Résumé — '.repeat(1000)}end`;
    const p = buildDeclarativePayload({ title: 'Long', body, tag: 't' }, 'https://box.ts.net');
    expect(Buffer.byteLength(JSON.stringify(p))).toBeLessThanOrEqual(MAX_PUSH_PLAINTEXT);
    expect(p.notification.body!.endsWith('…')).toBe(true);
    expect(p.notification.body!.startsWith('Résumé — Résumé')).toBe(true);
    expect(truncateUtf8('ééé', 5)).toBe('é…');
    expect(truncateUtf8('ééé', 4)).toBe('…'); // never splits a code point
    expect(truncateUtf8('aééé', 6)).toBe('aé…');
    expect(truncateUtf8('short', 10)).toBe('short');
  });

  it('classic fallback renders legacy and malformed payloads safely', () => {
    expect(classicNotification({ title: 'Old', body: 'payload', url: '/x', tag: 'k' })).toEqual({
      title: 'Old',
      options: { body: 'payload', tag: 'k', data: { navigate: '/x' } },
      badge: null,
    });
    expect(classicNotification({ web_push: 8030, notification: { navigate: '/' } })).toBeNull();
    expect(classicNotification('nope')).toBeNull();
    expect(
      classicNotification({
        web_push: 8030,
        notification: { title: 'T', navigate: '/', silent: true },
        app_badge: '-1',
      }),
    ).toEqual({ title: 'T', options: { silent: true, data: { navigate: '/' } }, badge: null });
  });
});
