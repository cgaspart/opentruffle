import { describe, expect, it } from 'vitest';
import { createFakeClock, createIdGenerator, FAKE_EPOCH, sleep, systemClock } from '../src/index.js';

describe('FakeClock', () => {
  it('starts at the fake epoch and only moves when advanced', () => {
    const c = createFakeClock();
    expect(c.now()).toBe(FAKE_EPOCH);
    c.advance(1500);
    expect(c.now()).toBe(FAKE_EPOCH + 1500);
  });

  it('fires timers in time order, at their scheduled time, ties in insertion order', () => {
    const c = createFakeClock(0);
    const fired: [string, number][] = [];
    c.setTimeout(() => fired.push(['b', c.now()]), 200);
    c.setTimeout(() => fired.push(['a', c.now()]), 100);
    c.setTimeout(() => fired.push(['a2', c.now()]), 100);
    c.advance(150);
    expect(fired).toEqual([
      ['a', 100],
      ['a2', 100],
    ]);
    c.advance(100);
    expect(fired.at(-1)).toEqual(['b', 200]);
    expect(c.now()).toBe(250);
  });

  it('fires timers scheduled by timers within the same advance', () => {
    const c = createFakeClock(0);
    const ticks: number[] = [];
    const tick = () => {
      ticks.push(c.now());
      if (ticks.length < 5) c.setTimeout(tick, 10);
    };
    c.setTimeout(tick, 10);
    c.advance(100);
    expect(ticks).toEqual([10, 20, 30, 40, 50]);
  });

  it('supports cancellation and introspection', () => {
    const c = createFakeClock(0);
    let fired = false;
    const cancel = c.setTimeout(() => {
      fired = true;
    }, 10);
    expect(c.pendingTimers()).toBe(1);
    expect(c.nextTimerAt()).toBe(10);
    cancel();
    c.advance(20);
    expect(fired).toBe(false);
    expect(c.pendingTimers()).toBe(0);
    expect(c.nextTimerAt()).toBeNull();
  });

  it('set() jumps forward and refuses to go backwards', () => {
    const c = createFakeClock(1000);
    c.set(5000);
    expect(c.now()).toBe(5000);
    expect(() => c.set(10)).toThrow(/backwards/);
  });

  it('advanceAsync lets async work between timers settle', async () => {
    const c = createFakeClock(0);
    const log: string[] = [];
    const worker = async () => {
      await sleep(c, 100);
      log.push(`first@${c.now()}`);
      await sleep(c, 100);
      log.push(`second@${c.now()}`);
    };
    const done = worker();
    await c.advanceAsync(250);
    await done;
    expect(log).toEqual(['first@100', 'second@200']);
  });

  it('sleep rejects when aborted', async () => {
    const c = createFakeClock(0);
    const ac = new AbortController();
    const p = sleep(c, 1000, ac.signal);
    ac.abort(new Error('stop'));
    await expect(p).rejects.toThrow('stop');
    expect(c.pendingTimers()).toBe(0);
  });
});

describe('systemClock', () => {
  it('tracks wall time and supports cancel', async () => {
    const before = Date.now();
    expect(systemClock.now()).toBeGreaterThanOrEqual(before);
    let fired = false;
    const cancel = systemClock.setTimeout(() => {
      fired = true;
    }, 5);
    cancel();
    await new Promise((r) => setTimeout(r, 15));
    expect(fired).toBe(false);
  });
});

describe('createIdGenerator', () => {
  it('produces 26-char ids that sort by time and stay monotonic within a millisecond', () => {
    const c = createFakeClock(0);
    const id = createIdGenerator(c);
    const a = id();
    const b = id();
    c.advance(1);
    const d = id();
    expect(a).toHaveLength(26);
    expect(a < b).toBe(true);
    expect(b < d).toBe(true);
    const many = Array.from({ length: 200 }, () => id());
    expect([...many].sort()).toEqual(many);
    expect(new Set(many).size).toBe(200);
  });
});
