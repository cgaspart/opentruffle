import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { DEFAULT_RATE_RULES, RateLimiter, type RateRule } from '../src/ratelimit.js';

const rule: RateRule = { name: 'test', match: () => true, limit: 3, windowMs: 60_000 };

describe('RateLimiter', () => {
  it('allows the limit, then asks the client to wait until the window rolls', () => {
    let now = 1_000_000;
    const rl = new RateLimiter([rule], () => now);
    expect([rl.hit(rule, 'a'), rl.hit(rule, 'a'), rl.hit(rule, 'a')]).toEqual([0, 0, 0]);
    now += 10_000;
    expect(rl.hit(rule, 'a')).toBe(50);
    // Other clients have their own budget.
    expect(rl.hit(rule, 'b')).toBe(0);
  });

  it('weights the previous window by its remaining overlap', () => {
    let now = 0;
    const rl = new RateLimiter([rule], () => now);
    for (let i = 0; i < 3; i++) rl.hit(rule, 'a');
    // A third of the way into the next window, 2/3 of the 3 earlier hits still count (2).
    now = 60_000 + 20_000;
    expect(rl.hit(rule, 'a')).toBe(0);
    expect(rl.hit(rule, 'a')).toBeGreaterThan(0);
    // Two windows later the slate is clean.
    now = 200_000;
    expect(rl.hit(rule, 'a')).toBe(0);
  });

  it('answers 429 with Retry-After through the middleware, first matching rule wins', async () => {
    const now = 5_000;
    const tight: RateRule = {
      name: 'login',
      match: (m, p) => m === 'POST' && p === '/login',
      limit: 1,
      windowMs: 1000,
    };
    const rl = new RateLimiter([tight, rule], () => now);
    const app = new Hono();
    app.use(
      '*',
      rl.middleware(() => 'client'),
    );
    app.post('/login', (c) => c.text('ok'));
    app.get('/x', (c) => c.text('ok'));
    expect((await app.request('/login', { method: 'POST' })).status).toBe(200);
    const limited = await app.request('/login', { method: 'POST' });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('1');
    expect(await limited.json()).toMatchObject({ error: { code: 'rate_limited' } });
    expect((await app.request('/x')).status).toBe(200);
  });

  it('gives sign-in endpoints a tighter budget than the rest of the API', () => {
    const find = (m: string, p: string) => DEFAULT_RATE_RULES.find((r) => r.match(m, p))?.name;
    expect(find('POST', '/api/auth/login')).toBe('auth');
    expect(find('POST', '/api/auth/passkey/login/verify')).toBe('auth');
    expect(find('GET', '/api/auth/status')).toBe('api');
    expect(find('POST', '/api/shortcuts/ask')).toBe('shortcuts');
    expect(find('POST', '/v1/chat/completions')).toBe('api');
    expect(find('POST', '/mcp')).toBe('api');
    expect(find('GET', '/assets/index.js')).toBeUndefined();
  });
});
