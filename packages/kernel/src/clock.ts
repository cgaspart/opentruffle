import { randomBytes } from 'node:crypto';
import type { Clock } from '@opentruffle/shared';

/** Real wall clock. */
export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout(fn, ms) {
    const t = setTimeout(fn, Math.max(0, ms));
    t.unref?.();
    return () => clearTimeout(t);
  },
};

/** Deterministic clock for tests: time only moves when advanced. */
export interface FakeClock extends Clock {
  /** Move time forward synchronously, firing due timers in order. */
  advance(ms: number): void;
  /** Like advance(), but lets promises settle before and after each timer (for async code under test). */
  advanceAsync(ms: number): Promise<void>;
  /** Jump to an absolute time (must not go backwards); fires due timers. */
  set(ts: number): void;
  /** Number of scheduled, unfired timers. */
  pendingTimers(): number;
  /** Time of the next scheduled timer, or null. */
  nextTimerAt(): number | null;
}

interface FakeTimer {
  id: number;
  at: number;
  fn: () => void;
}

/** Default fake epoch: 2026-12-08T00:00:00Z. */
export const FAKE_EPOCH = Date.UTC(2026, 11, 8);

/** Let queued microtasks and immediates run. */
export const flushPromises = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export function createFakeClock(start: number = FAKE_EPOCH): FakeClock {
  let now = start;
  let seq = 0;
  const timers: FakeTimer[] = [];

  const takeDue = (target: number): FakeTimer | undefined => {
    let best = -1;
    for (let i = 0; i < timers.length; i++) {
      const t = timers[i]!;
      if (
        t.at <= target &&
        (best < 0 || t.at < timers[best]!.at || (t.at === timers[best]!.at && t.id < timers[best]!.id))
      )
        best = i;
    }
    return best < 0 ? undefined : timers.splice(best, 1)[0];
  };

  const clock: FakeClock = {
    now: () => now,
    setTimeout(fn, ms) {
      const timer: FakeTimer = { id: ++seq, at: now + Math.max(0, ms), fn };
      timers.push(timer);
      return () => {
        const i = timers.indexOf(timer);
        if (i >= 0) timers.splice(i, 1);
      };
    },
    advance(ms) {
      if (ms < 0) throw new Error('FakeClock cannot go backwards');
      const target = now + ms;
      for (let t = takeDue(target); t; t = takeDue(target)) {
        now = t.at;
        t.fn();
      }
      now = target;
    },
    async advanceAsync(ms) {
      if (ms < 0) throw new Error('FakeClock cannot go backwards');
      const target = now + ms;
      await flushPromises();
      for (let t = takeDue(target); t; t = takeDue(target)) {
        now = t.at;
        t.fn();
        await flushPromises();
      }
      now = target;
      await flushPromises();
    },
    set(ts) {
      clock.advance(ts - now);
    },
    pendingTimers: () => timers.length,
    nextTimerAt: () => (timers.length ? Math.min(...timers.map((t) => t.at)) : null),
  };
  return clock;
}

/** Promise that resolves after `ms` on the given clock; rejects if the signal aborts. */
export function sleep(clock: Clock, ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const cancel = clock.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      cancel();
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/**
 * Time-sortable 26-char ids (ULID layout: 48-bit ms timestamp + 80 random bits).
 * Monotonic within the same millisecond.
 */
export function createIdGenerator(clock: Clock = systemClock): () => string {
  let lastTs = -1;
  let lastRand: number[] = [];
  return () => {
    const ts = clock.now();
    let rand: number[];
    if (ts === lastTs) {
      rand = lastRand.slice();
      for (let i = rand.length - 1; i >= 0; i--) {
        if (rand[i]! < 31) {
          rand[i]! += 1;
          break;
        }
        rand[i] = 0;
      }
    } else {
      rand = [...randomBytes(16)].map((b) => b & 31);
    }
    lastTs = ts;
    lastRand = rand;
    let t = ts;
    let time = '';
    for (let i = 0; i < 10; i++) {
      time = CROCKFORD[t % 32] + time;
      t = Math.floor(t / 32);
    }
    return time + rand.map((r) => CROCKFORD[r]).join('');
  };
}

/** Default id generator on the system clock. */
export const newId: () => string = createIdGenerator();
