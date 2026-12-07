import { describe, expect, it } from 'vitest';
import {
  formatTelegramText,
  isLocalUrl,
  ntfyAuthHeader,
  ntfyPublishBody,
  sendNtfy,
  sendTelegram,
  TELEGRAM_MAX_TEXT,
} from '../src/index.js';
import { fakeFetch, json } from './helpers.js';

describe('telegram channel', () => {
  const opts = (f: typeof fetch) => ({ token: '123:SECRET', chatId: '-100200', fetch: f, now: () => 0 });

  it('sends HTML-formatted messages; low urgency is silent', async () => {
    const f = fakeFetch({ 'https://api.telegram.org/': () => json({ ok: true, result: {} }) });
    expect(await sendTelegram({ title: 'A & B', body: '', urgency: 'low' }, opts(f))).toEqual({
      ok: true,
      status: 200,
    });
    expect(f.calls[0]!.url).toBe('https://api.telegram.org/bot123:SECRET/sendMessage');
    expect(f.calls[0]!.json()).toMatchObject({
      chat_id: '-100200',
      text: '<b>A &amp; B</b>',
      disable_notification: true,
    });
  });

  it('honours retry_after on 429 and never leaks the token', async () => {
    const f = fakeFetch({
      'https://api.telegram.org/': () =>
        json({ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 17 } }, 429),
    });
    expect(await sendTelegram({ title: 't', body: 'b', urgency: 'normal' }, opts(f))).toEqual({
      ok: false,
      transient: true,
      error: 'telegram answered 429: Too Many Requests',
      status: 429,
      retryAfterMs: 17_000,
    });
    const down = await sendTelegram({ title: 't', body: 'b', urgency: 'normal' }, opts(fakeFetch({})));
    expect(down).toMatchObject({ ok: false, transient: true });
    expect(JSON.stringify(down)).not.toContain('SECRET');
  });

  it('treats a rejected chat or token as permanent', async () => {
    const f = fakeFetch({
      'https://api.telegram.org/': () =>
        json({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }, 400),
    });
    expect(await sendTelegram({ title: 't', body: 'b', urgency: 'high' }, opts(f))).toMatchObject({
      ok: false,
      transient: false,
      error: 'telegram answered 400: Bad Request: chat not found',
    });
  });

  it('fits long bodies under the 4096-character limit without breaking entities', () => {
    const text = formatTelegramText({
      title: 'Report',
      body: '<&>'.repeat(3000),
      urgency: 'normal',
      link: 'https://box.ts.net/x?a=1&b=2',
    });
    expect(text.length).toBeLessThanOrEqual(TELEGRAM_MAX_TEXT);
    expect(text).toMatch(/…\n\n<a href="https:\/\/box\.ts\.net\/x\?a=1&amp;b=2">Open<\/a>$/);
    expect(text).not.toMatch(/&(?!amp;|lt;|gt;|quot;)/);
  });
});

describe('ntfy channel', () => {
  it('publishes JSON to the server root with auth and priority', async () => {
    const f = fakeFetch({ 'https://example.com/ntfy/': () => json({ id: 'abc' }) });
    const r = await sendNtfy(
      { title: 'Door', body: 'Front door opened', urgency: 'urgent', link: 'https://box.ts.net/' },
      { url: 'https://example.com/ntfy', topic: 'home_1', auth: { token: 'tk_abc' }, fetch: f },
    );
    expect(r).toEqual({ ok: true, status: 200 });
    expect(f.calls[0]!.url).toBe('https://example.com/ntfy/');
    expect(f.calls[0]!.headers.authorization).toBe('Bearer tk_abc');
    expect(f.calls[0]!.json()).toEqual({
      topic: 'home_1',
      title: 'Door',
      message: 'Front door opened',
      priority: 5,
      tags: ['rotating_light'],
      click: 'https://box.ts.net/',
    });
  });

  it('supports basic auth and uses the title when there is no body', () => {
    expect(ntfyAuthHeader({ username: 'me', password: 'pw' })).toBe(`Basic ${Buffer.from('me:pw').toString('base64')}`);
    expect(ntfyPublishBody({ title: 'Only title', body: '', urgency: 'normal' }, 't')).toEqual({
      topic: 't',
      title: 'Only title',
      message: 'Only title',
      priority: 3,
    });
  });

  it('rejects bad topics and URLs without a request, and classifies errors', async () => {
    const f = fakeFetch({
      'https://ntfy.sh/': () =>
        new Response(JSON.stringify({ error: 'limit reached' }), { status: 429, headers: { 'retry-after': '5' } }),
    });
    expect(
      await sendNtfy(
        { title: 't', body: '', urgency: 'normal' },
        { url: 'https://ntfy.sh', topic: 'bad topic!', fetch: f },
      ),
    ).toMatchObject({
      ok: false,
      transient: false,
    });
    expect(
      await sendNtfy({ title: 't', body: '', urgency: 'normal' }, { url: 'ftp://x', topic: 'ok', fetch: f }),
    ).toMatchObject({
      ok: false,
      transient: false,
    });
    expect(f.calls).toHaveLength(0);
    expect(
      await sendNtfy({ title: 't', body: '', urgency: 'normal' }, { url: 'https://ntfy.sh', topic: 'ok', fetch: f }),
    ).toEqual({
      ok: false,
      transient: true,
      error: 'ntfy answered 429: limit reached',
      status: 429,
      retryAfterMs: 5000,
    });
  });

  it('recognises LAN-local servers (usable in air-gap mode)', () => {
    for (const u of [
      'http://localhost:8090',
      'http://ntfy.local',
      'http://10.0.0.5',
      'http://192.168.1.2',
      'http://172.20.1.1',
      'http://[::1]:80',
      'http://[fd12::1]',
      'http://box.home.arpa',
    ]) {
      expect(isLocalUrl(u), u).toBe(true);
    }
    for (const u of ['https://ntfy.sh', 'http://172.32.0.1', 'http://8.8.8.8', 'not a url']) {
      expect(isLocalUrl(u), u).toBe(false);
    }
  });
});
