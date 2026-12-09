import type { Db } from '@opentruffle/db';
import type { JobCtx } from '@opentruffle/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  createFakeClock,
  createJobQueue,
  createMemoryLogger,
  exponentialBackoff,
  type FakeClock,
  flushPromises,
  NonRetryableError,
  RetryAfterError,
} from '../src/index.js';
import { deferred, testDb } from './helpers.js';

const LEASE = 30_000;
let db: Db;
let clock: FakeClock;
const makeQueue = (o: Partial<Parameters<typeof createJobQueue>[0]> = {}) =>
  createJobQueue({ db, clock, leaseMs: LEASE, pollMs: 1000, backoff: exponentialBackoff({ baseMs: 1000 }), ...o });

beforeEach(() => {
  db = testDb();
  clock = createFakeClock(1_000_000);
});

describe('JobQueue basics', () => {
  it('runs a job, passes the payload and stores the result', async () => {
    const q = makeQueue();
    q.register('echo', async (p: { n: number }) => ({ doubled: p.n * 2 }));
    const id = q.enqueue('echo', { n: 21 });
    expect(q.get(id)).toMatchObject({
      state: 'queued',
      attempts: 0,
      max_attempts: 3,
      priority: 50,
      run_at: clock.now(),
    });
    await q.drain();
    expect(q.get(id)).toMatchObject({
      state: 'done',
      attempts: 1,
      result: { doubled: 42 },
      error: null,
      locked_until: null,
    });
  });

  it('does not run jobs before run_at', async () => {
    const q = makeQueue();
    const ran: string[] = [];
    q.register('t', async (p: string) => {
      ran.push(p);
    });
    q.enqueue('t', 'later', { runAt: clock.now() + 5000 });
    q.enqueue('t', 'now');
    await q.drain();
    expect(ran).toEqual(['now']);
    clock.advance(5000);
    await q.drain();
    expect(ran).toEqual(['now', 'later']);
  });

  it('leaves jobs without a registered handler queued', async () => {
    const q = makeQueue();
    const id = q.enqueue('unknown', {});
    await q.drain();
    expect(q.get(id)?.state).toBe('queued');
  });

  it('runs higher priority first, then earlier run_at', async () => {
    const q = makeQueue();
    const order: string[] = [];
    q.register('t', async (p: string) => {
      order.push(p);
    });
    q.enqueue('t', 'low', { priority: 10 });
    q.enqueue('t', 'mid-old', { priority: 50, runAt: clock.now() - 10 });
    q.enqueue('t', 'mid-new', { priority: 50 });
    q.enqueue('t', 'high', { priority: 90 });
    await q.drain();
    expect(order).toEqual(['high', 'mid-old', 'mid-new', 'low']);
  });

  it('refuses duplicate handler registration', () => {
    const q = makeQueue();
    q.register('t', async () => {});
    expect(() => q.register('t', async () => {})).toThrow(/already registered/);
  });
});

describe('leases', () => {
  it('marks the job running with a lease while the handler executes', async () => {
    const q = makeQueue();
    const gate = deferred();
    let seenCtx: JobCtx | undefined;
    q.register('slow', async (_p, ctx) => {
      seenCtx = ctx;
      await gate.promise;
    });
    const id = q.enqueue('slow', {});
    const drained = q.drain();
    await flushPromises();
    expect(q.get(id)).toMatchObject({ state: 'running', attempts: 1, locked_until: clock.now() + LEASE });
    expect(seenCtx).toMatchObject({ jobId: id, type: 'slow', attempt: 1, maxAttempts: 3 });
    gate.resolve();
    await drained;
    expect(q.get(id)?.state).toBe('done');
  });

  it('renews the lease automatically while the handler runs', async () => {
    const q = makeQueue();
    const gate = deferred();
    q.register('slow', async () => gate.promise);
    const id = q.enqueue('slow', {});
    const drained = q.drain();
    await flushPromises();
    clock.advance(LEASE / 2);
    expect(q.get(id)?.locked_until).toBe(clock.now() + LEASE);
    clock.advance(LEASE * 3);
    expect(q.get(id)!.locked_until!).toBeGreaterThan(clock.now());
    gate.resolve();
    await drained;
  });

  it('extendLease() pushes locked_until', async () => {
    const q = makeQueue();
    const gate = deferred();
    q.register('slow', async (_p, ctx) => {
      ctx.extendLease(5 * LEASE);
      await gate.promise;
    });
    const id = q.enqueue('slow', {});
    const drained = q.drain();
    await flushPromises();
    expect(q.get(id)?.locked_until).toBe(clock.now() + 5 * LEASE);
    gate.resolve();
    await drained;
  });

  it('automatic renewal never shortens a lease set by extendLease()', async () => {
    const q = makeQueue();
    const gate = deferred();
    q.register('slow', async (_p, ctx) => {
      ctx.extendLease(20 * LEASE);
      await gate.promise;
    });
    const id = q.enqueue('slow', {});
    const t0 = clock.now();
    const drained = q.drain();
    await flushPromises();
    clock.advance(LEASE / 2);
    expect(q.get(id)?.locked_until).toBe(t0 + 20 * LEASE);
    clock.advance(LEASE * 2);
    expect(q.get(id)?.locked_until).toBe(t0 + 20 * LEASE);
    gate.resolve();
    await drained;
  });

  it('fences outcomes by attempt: a worker whose lease was taken over cannot finish the job', async () => {
    const a = makeQueue();
    const b = makeQueue();
    const gateA = deferred();
    const gateB = deferred();
    let signalA: AbortSignal | undefined;
    a.register('work', async (_p, ctx) => {
      signalA = ctx.signal;
      await gateA.promise;
      return 'A';
    });
    b.register('work', async () => {
      await gateB.promise;
      return 'B';
    });
    const id = a.enqueue('work', {});
    const drainedA = a.drain();
    await flushPromises();
    // A stalls past its lease; B re-leases the job as attempt 2.
    db.prepare('UPDATE jobs SET locked_until = ? WHERE id = ?').run(clock.now() - 1, id);
    const drainedB = b.drain();
    await flushPromises();
    expect(b.get(id)).toMatchObject({ state: 'running', attempts: 2 });
    gateA.resolve();
    await drainedA;
    expect(b.get(id)).toMatchObject({ state: 'running', attempts: 2, result: null });
    gateB.resolve();
    await drainedB;
    expect(b.get(id)).toMatchObject({ state: 'done', attempts: 2, result: 'B' });
    expect(signalA?.aborted).toBe(false);
  });

  it('aborts the handler when a renewal finds the lease lost', async () => {
    const a = makeQueue();
    let signal: AbortSignal | undefined;
    a.register('work', (_p, ctx) => {
      signal = ctx.signal;
      return new Promise((_r, reject) => ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason)));
    });
    const id = a.enqueue('work', {});
    const drained = a.drain();
    await flushPromises();
    // Another process re-leased the job (attempt 2) after A stalled.
    db.prepare('UPDATE jobs SET attempts = 2, locked_until = ? WHERE id = ?').run(clock.now() + LEASE, id);
    clock.advance(LEASE / 2);
    await drained;
    expect(signal?.aborted).toBe(true);
    expect((signal!.reason as Error).message).toBe('lease lost');
    expect(a.get(id)).toMatchObject({ state: 'running', attempts: 2, error: null });
  });

  it('aborts the handler when another process cancels the job', async () => {
    const a = makeQueue();
    let signal: AbortSignal | undefined;
    a.register('work', (_p, ctx) => {
      signal = ctx.signal;
      return new Promise((_r, reject) => ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason)));
    });
    const id = a.enqueue('work', {});
    const drained = a.drain();
    await flushPromises();
    makeQueue().cancel(id);
    clock.advance(LEASE / 2);
    await drained;
    expect(signal?.aborted).toBe(true);
    expect(a.get(id)?.state).toBe('cancelled');
  });

  it('re-leases a job whose lease expired (crashed worker) and counts the attempt', async () => {
    const crashed = makeQueue();
    const id = crashed.enqueue('work', { x: 1 });
    // Simulate another process leasing it and dying.
    db.prepare("UPDATE jobs SET state='running', attempts=1, locked_until=? WHERE id=?").run(clock.now() + LEASE, id);

    const q = makeQueue();
    const seen: number[] = [];
    q.register('work', async (_p, ctx) => {
      seen.push(ctx.attempt);
    });
    await q.drain();
    expect(seen).toEqual([]); // lease still valid
    clock.advance(LEASE + 1);
    await q.drain();
    expect(seen).toEqual([2]);
    expect(q.get(id)).toMatchObject({ state: 'done', attempts: 2 });
  });

  it('fails a job whose lease expired on its final attempt', async () => {
    const q = makeQueue();
    const id = q.enqueue('work', {}, { maxAttempts: 2 });
    db.prepare("UPDATE jobs SET state='running', attempts=2, locked_until=? WHERE id=?").run(clock.now() - 1, id);
    let ran = false;
    q.register('work', async () => {
      ran = true;
    });
    await q.drain();
    expect(ran).toBe(false);
    expect(q.get(id)).toMatchObject({ state: 'failed', error: 'lease expired after final attempt' });
  });
});

describe('retries', () => {
  it('retries with exponential backoff, then succeeds', async () => {
    const q = makeQueue();
    let calls = 0;
    q.register('flaky', async () => {
      calls++;
      if (calls < 3) throw new Error(`fail ${calls}`);
      return 'ok';
    });
    const id = q.enqueue('flaky', {});
    const t0 = clock.now();
    await q.drain();
    expect(q.get(id)).toMatchObject({ state: 'queued', attempts: 1, error: 'fail 1', run_at: t0 + 1000 });
    clock.advance(999);
    await q.drain();
    expect(calls).toBe(1);
    clock.advance(1);
    await q.drain();
    expect(q.get(id)).toMatchObject({ state: 'queued', attempts: 2, error: 'fail 2', run_at: t0 + 1000 + 2000 });
    clock.advance(2000);
    await q.drain();
    expect(q.get(id)).toMatchObject({ state: 'done', attempts: 3, result: 'ok', error: null });
  });

  it('fails after max_attempts', async () => {
    const q = makeQueue();
    q.register('bad', async () => {
      throw new Error('always');
    });
    const id = q.enqueue('bad', {}, { maxAttempts: 2 });
    await q.drain();
    clock.advance(1000);
    await q.drain();
    expect(q.get(id)).toMatchObject({ state: 'failed', attempts: 2, error: 'always' });
    clock.advance(60_000);
    await q.drain();
    expect(q.get(id)?.attempts).toBe(2);
  });

  it('NonRetryableError fails immediately', async () => {
    const q = makeQueue();
    q.register('bad', async () => {
      throw new NonRetryableError('invalid payload');
    });
    const id = q.enqueue('bad', {});
    await q.drain();
    expect(q.get(id)).toMatchObject({ state: 'failed', attempts: 1, error: 'invalid payload' });
  });

  it('RetryAfterError sets the delay', async () => {
    const q = makeQueue();
    let n = 0;
    q.register('rl', async () => {
      if (n++ === 0) throw new RetryAfterError('rate limited', 42_000);
    });
    const id = q.enqueue('rl', {});
    await q.drain();
    expect(q.get(id)?.run_at).toBe(clock.now() + 42_000);
  });

  it('exponentialBackoff caps and applies jitter bounds', () => {
    const b = exponentialBackoff({ baseMs: 100, factor: 3, maxMs: 1000 });
    expect([1, 2, 3, 4, 5].map(b)).toEqual([100, 300, 900, 1000, 1000]);
    const j = exponentialBackoff({ baseMs: 1000, jitter: 0.5 });
    for (let i = 0; i < 20; i++) {
      const d = j(1);
      expect(d).toBeGreaterThanOrEqual(500);
      expect(d).toBeLessThanOrEqual(1500);
    }
  });
});

describe('dedupe', () => {
  it('returns the queued job for the same dedupe key', () => {
    const q = makeQueue();
    const a = q.enqueue('reflect', { since: 1 }, { dedupeKey: 'reflect:0' });
    const b = q.enqueue('reflect', { since: 2 }, { dedupeKey: 'reflect:0' });
    const c = q.enqueue('reflect', { since: 3 }, { dedupeKey: 'reflect:1' });
    expect(b).toBe(a);
    expect(c).not.toBe(a);
    expect(q.list({ type: 'reflect' })).toHaveLength(2);
  });

  it('releases the key once leased so new work schedules one follow-up', async () => {
    const q = makeQueue();
    const gate = deferred();
    const runs: unknown[] = [];
    q.register('reflect', async (p) => {
      runs.push(p);
      if (runs.length === 1) await gate.promise;
    });
    const first = q.enqueue('reflect', 1, { dedupeKey: 'k' });
    const drained = q.drain();
    await flushPromises();
    expect(q.get(first)?.state).toBe('running');
    const second = q.enqueue('reflect', 2, { dedupeKey: 'k' });
    const third = q.enqueue('reflect', 3, { dedupeKey: 'k' });
    expect(second).not.toBe(first);
    expect(third).toBe(second);
    gate.resolve();
    await drained;
    expect(runs).toEqual([1, 2]);
  });

  it('keeps the key while a job waits to retry', async () => {
    const q = makeQueue();
    let calls = 0;
    q.register('t', async () => {
      if (++calls === 1) throw new Error('once');
    });
    const a = q.enqueue('t', 1, { dedupeKey: 'k' });
    await q.drain();
    expect(q.get(a)).toMatchObject({ state: 'queued', attempts: 1, dedupe_key: 'k' });
    expect(q.enqueue('t', 2, { dedupeKey: 'k' })).toBe(a);
    expect(q.list({ type: 't', state: 'queued' })).toHaveLength(1);
    clock.advance(1000);
    await q.drain();
    expect(q.get(a)).toMatchObject({ state: 'done', dedupe_key: null });
    expect(calls).toBe(2);
  });

  it('queues a retry without the key when a follow-up took it; both run', async () => {
    const q = makeQueue();
    const gate = deferred();
    const runs: unknown[] = [];
    q.register('t', async (p) => {
      runs.push(p);
      if (p === 1 && runs.length === 1) {
        await gate.promise;
        throw new Error('first attempt failed');
      }
    });
    const first = q.enqueue('t', 1, { dedupeKey: 'k' });
    const drained = q.drain();
    await flushPromises();
    const follow = q.enqueue('t', 2, { dedupeKey: 'k', runAt: clock.now() + 5000 });
    gate.resolve();
    await drained;
    expect(q.get(first)).toMatchObject({ state: 'queued', dedupe_key: null });
    expect(q.enqueue('t', 3, { dedupeKey: 'k' })).toBe(follow);
    expect(q.list({ type: 't', state: 'queued' })).toHaveLength(2);
    clock.advance(5000);
    await q.drain();
    expect(runs.sort()).toEqual([1, 1, 2]);
    expect(q.get(first)?.state).toBe('done');
    expect(q.get(follow)?.state).toBe('done');
  });

  it('allows reuse of a key after completion or cancellation', async () => {
    const q = makeQueue();
    q.register('t', async () => {});
    const a = q.enqueue('t', {}, { dedupeKey: 'k' });
    await q.drain();
    const b = q.enqueue('t', {}, { dedupeKey: 'k' });
    expect(b).not.toBe(a);
    q.cancel(b);
    const c = q.enqueue('t', {}, { dedupeKey: 'k' });
    expect(c).not.toBe(b);
  });
});

describe('concurrency', () => {
  it('limits concurrency per type (default 1)', async () => {
    const q = makeQueue();
    let active = 0;
    let peak = 0;
    const gates = [deferred(), deferred(), deferred()];
    let i = 0;
    q.register('serial', async () => {
      active++;
      peak = Math.max(peak, active);
      await gates[i++]!.promise;
      active--;
    });
    for (let n = 0; n < 3; n++) q.enqueue('serial', n);
    const drained = q.drain();
    for (const g of gates) {
      await flushPromises();
      g.resolve();
    }
    await drained;
    expect(peak).toBe(1);
  });

  it('runs up to the per-type concurrency in parallel', async () => {
    const q = makeQueue();
    let active = 0;
    let peak = 0;
    const gate = deferred();
    q.register(
      'par',
      async () => {
        active++;
        peak = Math.max(peak, active);
        await gate.promise;
        active--;
      },
      { concurrency: 3 },
    );
    for (let n = 0; n < 5; n++) q.enqueue('par', n);
    const drained = q.drain();
    await flushPromises();
    expect(active).toBe(3);
    expect(q.list({ state: 'running' })).toHaveLength(3);
    gate.resolve();
    await drained;
    expect(peak).toBe(3);
    expect(q.list({ state: 'done' })).toHaveLength(5);
  });

  it('respects the global concurrency cap across types', async () => {
    const q = makeQueue({ concurrency: 2 });
    let active = 0;
    let peak = 0;
    const gate = deferred();
    const h = async () => {
      active++;
      peak = Math.max(peak, active);
      await gate.promise;
      active--;
    };
    q.register('a', h, { concurrency: 5 });
    q.register('b', h, { concurrency: 5 });
    for (let n = 0; n < 3; n++) {
      q.enqueue('a', n);
      q.enqueue('b', n);
    }
    const drained = q.drain();
    await flushPromises();
    expect(active).toBe(2);
    gate.resolve();
    await drained;
    expect(peak).toBe(2);
  });
});

describe('cancel', () => {
  it('cancels a queued job', async () => {
    const q = makeQueue();
    let ran = false;
    q.register('t', async () => {
      ran = true;
    });
    const id = q.enqueue('t', {});
    q.cancel(id);
    await q.drain();
    expect(ran).toBe(false);
    expect(q.get(id)?.state).toBe('cancelled');
  });

  it('aborts a running job and keeps it cancelled', async () => {
    const q = makeQueue();
    let aborted = false;
    q.register('long', (_p, ctx) => {
      return new Promise((_resolve, reject) => {
        ctx.signal.addEventListener('abort', () => {
          aborted = true;
          reject(ctx.signal.reason);
        });
      });
    });
    const id = q.enqueue('long', {});
    const drained = q.drain();
    await flushPromises();
    q.cancel(id);
    await drained;
    expect(aborted).toBe(true);
    expect(q.get(id)).toMatchObject({ state: 'cancelled', attempts: 1 });
  });

  it('does not overwrite a cancelled state when the handler completes anyway', async () => {
    const q = makeQueue();
    const gate = deferred();
    q.register('stubborn', async () => {
      await gate.promise;
      return 'finished';
    });
    const id = q.enqueue('stubborn', {});
    const drained = q.drain();
    await flushPromises();
    q.cancel(id);
    gate.resolve();
    await drained;
    expect(q.get(id)?.state).toBe('cancelled');
  });

  it('is a no-op for finished jobs', async () => {
    const q = makeQueue();
    q.register('t', async () => 1);
    const id = q.enqueue('t', {});
    await q.drain();
    q.cancel(id);
    expect(q.get(id)?.state).toBe('done');
  });
});

describe('start/stop (polling worker)', () => {
  it('picks up jobs immediately and future jobs when the clock reaches them', async () => {
    const q = makeQueue();
    const ran: string[] = [];
    q.register('t', async (p: string) => {
      ran.push(p);
    });
    q.start();
    q.enqueue('t', 'now');
    q.enqueue('t', 'in5s', { runAt: clock.now() + 5000 });
    await clock.advanceAsync(0);
    expect(ran).toEqual(['now']);
    await clock.advanceAsync(5000);
    expect(ran).toEqual(['now', 'in5s']);
    await q.stop();
    expect(clock.pendingTimers()).toBe(0);
  });

  it('runs scheduled retries while started', async () => {
    const q = makeQueue();
    let calls = 0;
    q.register('flaky', async () => {
      if (++calls === 1) throw new Error('once');
    });
    q.start();
    const id = q.enqueue('flaky', {});
    await clock.advanceAsync(0);
    expect(q.get(id)?.state).toBe('queued');
    await clock.advanceAsync(1000);
    expect(q.get(id)?.state).toBe('done');
    await q.stop();
  });

  it('stop() aborts in-flight jobs and requeues them for a later retry', async () => {
    const q = makeQueue();
    q.register(
      'long',
      (_p, ctx) =>
        new Promise((_r, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('aborted')))),
    );
    q.start();
    const id = q.enqueue('long', {});
    await clock.advanceAsync(0);
    expect(q.get(id)?.state).toBe('running');
    await q.stop();
    expect(q.get(id)).toMatchObject({ state: 'queued', attempts: 0 });
    expect(q.get(id)?.error).toMatch(/interrupted/);
  });

  it('a graceful stop during the final attempt does not use it up', async () => {
    const q = makeQueue();
    let calls = 0;
    q.register('long', (_p, ctx) => {
      calls++;
      if (ctx.attempt < 3) return Promise.reject(new Error(`fail ${ctx.attempt}`));
      return new Promise((_r, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('aborted'))));
    });
    const id = q.enqueue('long', {});
    await q.drain();
    clock.advance(1000);
    await q.drain();
    q.start();
    clock.advance(2000);
    await clock.advanceAsync(0);
    expect(q.get(id)).toMatchObject({ state: 'running', attempts: 3 });
    await q.stop();
    expect(q.get(id)).toMatchObject({ state: 'queued', attempts: 2 });

    const restarted = makeQueue();
    let attempt = 0;
    restarted.register('long', async (_p, ctx) => {
      attempt = ctx.attempt;
      return 'ok';
    });
    await restarted.drain();
    expect(attempt).toBe(3);
    expect(restarted.get(id)).toMatchObject({ state: 'done', attempts: 3, result: 'ok' });
    expect(calls).toBe(3);
  });
});

describe('a failing database does not take the process down', () => {
  /**
   * The database with one kind of write made to fail on demand, the way SQLite reports a full disk
   * or a write lock it could not get. `failing` holds a fragment of the statement to break.
   */
  function flakyDb(): { db: Db; fail(fragment: string | null): void } {
    let failing: string | null = null;
    const boom = () => Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
    const wrapped = new Proxy(db, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            return new Proxy(stmt, {
              get(st, p) {
                const v = Reflect.get(st, p, st) as unknown;
                if (typeof v !== 'function') return v;
                return (...args: unknown[]) => {
                  if (failing !== null && sql.includes(failing) && (p === 'run' || p === 'get')) throw boom();
                  return (v as (...a: unknown[]) => unknown).apply(st, args);
                };
              },
            });
          };
        }
        const v = Reflect.get(target, prop, target) as unknown;
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    return {
      db: wrapped,
      fail(fragment) {
        failing = fragment;
      },
    };
  }

  it('logs a failed lease after an enqueue and picks the job up on the next poll', async () => {
    const flaky = flakyDb();
    const { log, records } = createMemoryLogger('warn');
    const q = makeQueue({ db: flaky.db, log });
    const ran: string[] = [];
    q.register('t', async (p: string) => {
      ran.push(p);
    });
    q.start();
    await flushPromises();

    flaky.fail("SET state = 'running'");
    q.enqueue('t', 'a');
    // The enqueue schedules a pump in a microtask, where nothing catches a throw.
    await flushPromises();
    expect(ran).toEqual([]);
    expect(records.some((r) => r.msg === 'job pump failed')).toBe(true);

    flaky.fail(null);
    await clock.advanceAsync(1000);
    expect(ran).toEqual(['a']);
    await q.stop();
  });

  it('logs a failed lease renewal and renews on the next tick', async () => {
    const flaky = flakyDb();
    const { log, records } = createMemoryLogger('warn');
    const q = makeQueue({ db: flaky.db, log });
    const gate = deferred();
    q.register('long', async () => {
      await gate.promise;
      return 'ok';
    });
    const id = q.enqueue('long', {});
    q.start();
    await flushPromises();
    expect(q.get(id)?.state).toBe('running');
    const leasedUntil = q.get(id)!.locked_until!;

    flaky.fail('SET locked_until = MAX');
    await clock.advanceAsync(LEASE / 2);
    expect(records.some((r) => r.msg === 'job lease renewal failed')).toBe(true);
    expect(q.get(id)!.locked_until).toBe(leasedUntil);

    flaky.fail(null);
    await clock.advanceAsync(LEASE / 2);
    expect(q.get(id)!.locked_until).toBeGreaterThan(leasedUntil);
    gate.resolve();
    await flushPromises();
    expect(q.get(id)).toMatchObject({ state: 'done', result: 'ok' });
    await q.stop();
  });
});
