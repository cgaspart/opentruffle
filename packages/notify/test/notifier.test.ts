import type { ToolCtx } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import { createNotifier, NOTIFY_DELIVER_JOB, type NotifyOptions, TELEGRAM_VAULT_REF, tools } from '../src/index.js';
import { addDevice, browserKeys, fakeFetch, type Harness, harness, json, memoryVault } from './helpers.js';

const night = Date.UTC(2026, 11, 8, 23, 30); // 23:30 UTC
const quietEnd = Date.UTC(2026, 11, 9, 7, 30);

/** Telegram + ntfy configured; push subscriptions added per test. */
function setup(start?: number, opts: NotifyOptions = {}) {
  const h = harness(start);
  h.settings.set('notify_channels', {
    telegram_chat_id: '1234',
    ntfy_url: 'https://ntfy.example',
    ntfy_topic: 'ot-alerts',
    min_urgency_outside_push: 'high',
  });
  const f = fakeFetch({
    'https://api.telegram.org/': () => json({ ok: true, result: { message_id: 7 } }),
    'https://ntfy.example/': () => json({ id: 'n1' }),
    'https://push.example/': () => new Response(null, { status: 201 }),
  });
  const notifier = createNotifier({
    ...h,
    fetch: f,
    secrets: { telegramToken: async () => 'T0K3N' },
    ...opts,
  });
  return { h, f, notifier };
}

const subscribeDirect = (h: Harness, id: string) => {
  addDevice(h.db, id);
  const k = browserKeys();
  h.db
    .prepare('UPDATE devices SET push_endpoint = ?, push_p256dh = ?, push_auth = ? WHERE id = ?')
    .run(`https://push.example/${id}`, k.p256dh, k.auth, id);
};

const hosts = (f: ReturnType<typeof fakeFetch>) => f.calls.map((c) => new URL(c.url).host);

describe('quiet hours policy end to end', () => {
  it('holds normal and high until 07:30, drops low, and lets urgent through', async () => {
    const { h, f, notifier } = setup(night);
    subscribeDirect(h, 'phone');

    const normal = await notifier.send({ title: 'Morning digest ready', urgency: 'normal' });
    const high = await notifier.send({ title: 'Flight delayed', urgency: 'high', tag: 'flight' });
    const low = await notifier.send({ title: 'New article', urgency: 'low' });
    const urgent = await notifier.send({ title: 'Smoke alarm', urgency: 'urgent' });

    expect(normal).toMatchObject({ status: 'deferred', reason: 'quiet_hours', deliverAt: quietEnd });
    expect(high).toMatchObject({ status: 'deferred', deliverAt: quietEnd });
    expect(low).toMatchObject({ status: 'dropped', reason: 'quiet_hours' });
    expect(urgent).toMatchObject({ status: 'sent', deliveredVia: ['push'] });
    expect(f.calls).toHaveLength(1);
    expect(h.events.filter((e) => e.type === 'notification').map((e) => e.payload)).toEqual([
      { title: 'Smoke alarm', body: '', urgency: 'urgent' },
    ]);

    const queued = h.jobs.list({ type: NOTIFY_DELIVER_JOB, state: 'queued' });
    expect(queued.map((j) => j.run_at)).toEqual([quietEnd, quietEnd]);

    // Nothing is due before the end of quiet hours…
    h.clock.set(quietEnd - 60_000);
    await h.jobs.drain();
    expect(f.calls).toHaveLength(1);
    // …and both go out at 07:30.
    h.clock.set(quietEnd);
    await h.jobs.drain();
    expect(notifier.get(normal.id)).toMatchObject({ status: 'sent', delivered_via: ['push'] });
    expect(notifier.get(high.id)).toMatchObject({ status: 'sent', delivered_via: ['push'] });
    expect(f.calls).toHaveLength(3);
  });

  it('re-checks the policy at delivery time (quiet hours moved meanwhile)', async () => {
    const { h, f, notifier } = setup(night);
    subscribeDirect(h, 'phone');
    const held = await notifier.send({ title: 'Package delivered', urgency: 'normal' });
    h.settings.set('quiet_hours', { enabled: true, start: '23:00', end: '09:00' });
    h.clock.set(quietEnd);
    await h.jobs.drain();
    const later = Date.UTC(2026, 11, 9, 9, 0);
    expect(notifier.get(held.id)).toMatchObject({ status: 'deferred', deliver_at: later });
    h.clock.set(later);
    await h.jobs.drain();
    expect(notifier.get(held.id)?.status).toBe('sent');
    expect(f.calls).toHaveLength(1);
  });

  it('uses the user timezone', async () => {
    // 23:30 UTC is 08:30 in Tokyo: not quiet.
    const { h, notifier } = setup(night);
    h.settings.set('timezone', 'Asia/Tokyo');
    subscribeDirect(h, 'phone');
    expect((await notifier.send({ title: 'Hi', urgency: 'normal' })).status).toBe('sent');
  });

  it('a newer notification with the same tag replaces one held for quiet hours', async () => {
    const { h, f, notifier } = setup(night);
    subscribeDirect(h, 'phone');
    const first = await notifier.send({ title: 'Delivery: 3 stops away', urgency: 'normal', tag: 'delivery:9' });
    const second = await notifier.send({ title: 'Delivery: arriving', urgency: 'normal', tag: 'delivery:9' });
    expect(notifier.get(first.id)).toMatchObject({ status: 'superseded', reason: `superseded by ${second.id}` });
    h.clock.set(quietEnd);
    await h.jobs.drain();
    expect(notifier.get(first.id)?.status).toBe('superseded');
    expect(notifier.get(second.id)?.status).toBe('sent');
    expect(f.calls).toHaveLength(1);
  });
});

describe('dedupe window', () => {
  it('drops the same tag for 10 minutes after delivery', async () => {
    const { h, f, notifier } = setup();
    subscribeDirect(h, 'phone');
    expect((await notifier.send({ title: 'Approve payment?', urgency: 'high', tag: 'approval:1' })).status).toBe(
      'sent',
    );
    h.clock.advance(9 * 60_000);
    expect(await notifier.send({ title: 'Approve payment?', urgency: 'urgent', tag: 'approval:1' })).toMatchObject({
      status: 'dropped',
      reason: 'deduped',
    });
    expect((await notifier.send({ title: 'Other', urgency: 'high', tag: 'approval:2' })).status).toBe('sent');
    h.clock.advance(60_000);
    expect((await notifier.send({ title: 'Approve payment?', urgency: 'high', tag: 'approval:1' })).status).toBe(
      'sent',
    );
    expect(f.calls).toHaveLength(3);
    expect(notifier.history({ limit: 10 }).map((r) => r.status)).toEqual(['sent', 'sent', 'dropped', 'sent']);
  });
});

describe('fallback channels', () => {
  it('uses Telegram and ntfy only when no push subscription exists', async () => {
    const { f, notifier } = setup();
    const out = await notifier.send({
      title: 'Payment due',
      body: 'Rent <today> & tomorrow',
      urgency: 'high',
      link: '/home',
    });
    expect(out).toMatchObject({ status: 'sent', deliveredVia: ['telegram', 'ntfy'] });
    const [tg, nt] = f.calls;
    expect(tg!.url).toBe('https://api.telegram.org/botT0K3N/sendMessage');
    expect(tg!.json()).toEqual({
      chat_id: '1234',
      text: '<b>Payment due</b>\nRent &lt;today&gt; &amp; tomorrow\n\n<a href="https://box.example.ts.net/home">Open</a>',
      parse_mode: 'HTML',
      disable_notification: false,
      link_preview_options: { is_disabled: true },
    });
    expect(nt!.url).toBe('https://ntfy.example/');
    expect(nt!.json()).toEqual({
      topic: 'ot-alerts',
      title: 'Payment due',
      message: 'Rent <today> & tomorrow',
      priority: 4,
      tags: ['bell'],
      click: 'https://box.example.ts.net/home',
    });
  });

  it('skips fallbacks below min_urgency_outside_push unless explicitly requested', async () => {
    const { f, notifier } = setup();
    expect(await notifier.send({ title: 'FYI', urgency: 'normal' })).toMatchObject({
      status: 'dropped',
      reason: 'below_min_urgency',
    });
    expect(f.calls).toHaveLength(0);
    expect(await notifier.send({ title: 'FYI', urgency: 'normal', channels: ['ntfy'] })).toMatchObject({
      status: 'sent',
      deliveredVia: ['ntfy'],
    });
    expect(hosts(f)).toEqual(['ntfy.example']);
  });

  it('does not use fallbacks when push delivered', async () => {
    const { h, f, notifier } = setup();
    subscribeDirect(h, 'phone');
    expect(await notifier.send({ title: 'Hello', urgency: 'urgent' })).toMatchObject({ deliveredVia: ['push'] });
    expect(hosts(f)).toEqual(['push.example']);
  });

  it('reads the Telegram token from the vault, or from the Telegram connector connection', async () => {
    const h = harness();
    h.settings.set('notify_channels', { ...h.settings.get('notify_channels'), telegram_chat_id: '9' });
    const f = fakeFetch({ 'https://api.telegram.org/': () => json({ ok: true }) });
    const vault = memoryVault({ 'conn:tg': { bot_token: 'FROM-CONNECTOR' } });
    h.db
      .prepare(
        "INSERT INTO apps(id, name, version, source, manifest, installed_at, updated_at) VALUES ('telegram', 'Telegram', '1', 'builtin', '{}', 1, 1)",
      )
      .run();
    h.db
      .prepare(
        "INSERT INTO connections(id, app_id, label, vault_ref, created_at) VALUES ('c1', 'telegram', 'bot', 'conn:tg', 1)",
      )
      .run();
    const notifier = createNotifier({ ...h, vault, fetch: f });
    await notifier.send({ title: 'A', urgency: 'urgent' });
    expect(f.calls[0]!.url).toContain('/botFROM-CONNECTOR/');
    await vault.put(TELEGRAM_VAULT_REF, { bot_token: 'OWN' });
    await notifier.send({ title: 'B', urgency: 'urgent' });
    expect(f.calls[1]!.url).toContain('/botOWN/');
  });

  it('reports a failure when every channel rejects it permanently', async () => {
    const h = harness();
    h.settings.set('notify_channels', {
      ...h.settings.get('notify_channels'),
      ntfy_url: 'https://ntfy.example',
      ntfy_topic: 'x',
    });
    const f = fakeFetch({ 'https://ntfy.example/': () => json({ error: 'unauthorized' }, 401) });
    const out = await createNotifier({ ...h, fetch: f }).send({ title: 'A', urgency: 'urgent' });
    expect(out).toMatchObject({ status: 'failed', reason: 'ntfy: ntfy answered 401: unauthorized' });
    expect(h.jobs.list({ type: NOTIFY_DELIVER_JOB })).toHaveLength(0);
  });

  it('gives up after the last retry', async () => {
    const h = harness();
    h.settings.set('notify_channels', {
      ...h.settings.get('notify_channels'),
      ntfy_url: 'https://ntfy.example',
      ntfy_topic: 'x',
    });
    const f = fakeFetch({
      'https://ntfy.example/': () => new Response('busy', { status: 503, headers: { 'retry-after': '60' } }),
    });
    const notifier = createNotifier({ ...h, fetch: f });
    const out = await notifier.send({ title: 'A', urgency: 'urgent' });
    expect(out).toMatchObject({ status: 'pending', deliverAt: h.clock.now() + 60_000 });
    for (let i = 0; i < 6; i++) {
      h.clock.advance(10 * 60_000);
      await h.jobs.drain();
    }
    expect(notifier.get(out.id)).toMatchObject({ status: 'failed', attempts: 6 });
    expect(h.jobs.list({ type: NOTIFY_DELIVER_JOB })[0]).toMatchObject({ state: 'done' });
  });
});

describe('air-gap mode', () => {
  it('skips internet channels but keeps a LAN ntfy server', async () => {
    const { h, f, notifier } = setup();
    subscribeDirect(h, 'phone');
    h.settings.set('airgap', true);
    expect(await notifier.send({ title: 'A', urgency: 'urgent' })).toMatchObject({
      status: 'dropped',
      reason: 'airgap',
    });
    expect(f.calls).toHaveLength(0);
    // The in-app toast still appears.
    expect(h.events.filter((e) => e.type === 'notification')).toHaveLength(1);

    h.settings.set('notify_channels', { ...h.settings.get('notify_channels'), ntfy_url: 'http://192.168.1.20:8090' });
    const lan = fakeFetch({ 'http://192.168.1.20:8090/': () => json({ id: 'x' }) });
    const h2 = harness();
    h2.settings.set('notify_channels', h.settings.get('notify_channels'));
    h2.settings.set('airgap', true);
    const out = await createNotifier({ ...h2, fetch: lan, secrets: { telegramToken: async () => 'T' } }).send({
      title: 'B',
      urgency: 'urgent',
    });
    expect(out).toMatchObject({ status: 'sent', deliveredVia: ['ntfy'] });
  });
});

describe('notify_user tool', () => {
  const ctx = (o: Partial<ToolCtx> = {}): ToolCtx => ({
    runId: 'r1',
    threadId: -1,
    trigger: 'proactive',
    signal: new AbortController().signal,
    progress: () => {},
    ...o,
  });

  it('validates arguments and reports the outcome', async () => {
    const { h, notifier } = setup();
    subscribeDirect(h, 'phone');
    const provider = tools({ ...h, notifier });
    expect(provider.id).toBe('notify');
    const [tool] = provider.tools({ threadKind: 'bulletin' });
    expect(tool!.name).toBe('notify_user');
    expect(tool!.annotations.readOnlyHint).toBe(true);
    expect(tool!.inputSchema).toMatchObject({ type: 'object', required: ['title', 'body'] });

    const bad = await tool!.execute({ title: 'x' }, ctx());
    expect(bad.isError).toBe(true);

    const ok = await tool!.execute(
      { title: 'Your table is ready', body: 'Osteria', link: '/home' },
      ctx({ cardId: 'c9' }),
    );
    expect(ok).toMatchObject({ content: 'Notification delivered via push.', isError: false });
    expect(notifier.history({ limit: 1 })[0]).toMatchObject({ tag: 'card:c9', urgency: 'normal', link: '/home' });

    h.clock.set(Date.UTC(2026, 11, 9, 1, 0));
    const held = await tool!.execute({ title: 'Later', body: 'b', urgency: 'high' }, ctx());
    expect(held.content).toBe('Quiet hours: notification held until 2026-12-09T07:30:00.000Z.');
  });
});
