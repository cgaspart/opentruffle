import type { Context, MiddlewareHandler } from 'hono';
import { errorResponse, fromLoopback, peerAddress } from './http-util.js';

/** A limit applied to requests it matches, counted per client address. */
export interface RateRule {
  name: string;
  match(method: string, path: string): boolean;
  limit: number;
  windowMs: number;
}

/** Sign-in endpoints get a tight budget (passphrase guessing); everything else a generous one. */
export const DEFAULT_RATE_RULES: RateRule[] = [
  {
    name: 'auth',
    match: (m, p) =>
      m === 'POST' && /^\/api\/auth\/(login|setup|recovery|passkey\/login\/(options|verify)|passphrase)\/?$/.test(p),
    limit: 10,
    windowMs: 60_000,
  },
  {
    name: 'shortcuts',
    match: (_m, p) => p.startsWith('/api/shortcuts/'),
    limit: 60,
    windowMs: 60_000,
  },
  {
    name: 'api',
    match: (_m, p) => p.startsWith('/api/') || p.startsWith('/v1/') || p.startsWith('/if2/') || p === '/mcp',
    limit: 1200,
    windowMs: 60_000,
  },
];

/** Maximum tracked `(rule, client)` windows before oldest entries are evicted. */
export const MAX_RATE_WINDOWS = 10_000;

/**
 * Sliding-window limiter (the previous window's count weighted by its remaining overlap). First
 * matching rule wins. Over the limit: 429 with Retry-After.
 */
export class RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number; prev: number }>();
  private lastSweep = 0;

  constructor(
    private readonly rules: RateRule[],
    private readonly now: () => number,
    private readonly maxWindows: number = MAX_RATE_WINDOWS,
  ) {}

  /** Number of currently tracked client windows (exposed for diagnostics/tests). */
  get size(): number {
    return this.windows.size;
  }

  /** Count a hit; returns the seconds to wait when it is over the limit, else 0. */
  hit(rule: RateRule, client: string): number {
    const now = this.now();
    this.sweep(now);
    const key = `${rule.name}|${client}`;
    let w = this.windows.get(key);
    if (w !== undefined) {
      // Refresh LRU position.
      this.windows.delete(key);
    } else if (this.windows.size >= this.maxWindows) {
      this.sweep(now, true);
      while (this.windows.size >= this.maxWindows) {
        const oldest = this.windows.keys().next().value;
        if (oldest === undefined) break;
        this.windows.delete(oldest);
      }
    }
    if (!w || now - w.start >= 2 * rule.windowMs) w = { start: now, count: 0, prev: 0 };
    else if (now - w.start >= rule.windowMs) w = { start: w.start + rule.windowMs, count: 0, prev: w.count };
    const elapsed = (now - w.start) / rule.windowMs;
    const estimate = w.prev * (1 - elapsed) + w.count;
    if (estimate >= rule.limit) {
      this.windows.set(key, w);
      return Math.max(1, Math.ceil((w.start + rule.windowMs - now) / 1000));
    }
    w.count += 1;
    this.windows.set(key, w);
    return 0;
  }

  private sweep(now: number, force = false) {
    if (!force && now - this.lastSweep < 60_000) return;
    this.lastSweep = now;
    const longest = Math.max(...this.rules.map((r) => r.windowMs));
    for (const [k, w] of this.windows) if (now - w.start >= 2 * longest) this.windows.delete(k);
  }

  middleware(clientOf: (c: Context) => string): MiddlewareHandler {
    return async (c, next) => {
      const rule = this.rules.find((r) => r.match(c.req.method, c.req.path));
      if (rule) {
        const wait = this.hit(rule, clientOf(c));
        if (wait > 0) {
          return errorResponse(429, 'rate_limited', 'too many requests; slow down', undefined, {
            'retry-after': String(wait),
          });
        }
      }
      await next();
    };
  }
}

/**
 * The client's address. Requests from loopback come through a local proxy (`tailscale serve`,
 * the Vite dev server), which appends the real client as the rightmost hop of `X-Forwarded-For`
 * (or sets `X-Real-Ip`). Taking the rightmost hop prevents clients from spoofing the leftmost
 * entry to bypass the rate limiter.
 */
export function clientAddress(c: Context): string {
  const peer = peerAddress(c) ?? 'local';
  if (fromLoopback(c)) {
    const xff = c.req.header('x-forwarded-for');
    if (xff) {
      const hops = xff
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const rightmost = hops.at(-1);
      if (rightmost) return rightmost;
    }
    const realIp = c.req.header('x-real-ip')?.trim();
    if (realIp) return realIp;
  }
  return peer;
}
