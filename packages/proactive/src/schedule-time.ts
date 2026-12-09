import type { ScheduleSpec, Weekday } from '@opentruffle/shared';
import { Cron } from 'croner';
import { addDays, durationMs, localParts, MINUTE, minutesOf, zonedTime } from './util.js';

/**
 * Wall-clock schedule maths (§1.5 A3, §4.8): intervals with `daily_window` and
 * `allowed_days`/`forbidden_days`, daily `run_times`, one-shot `at`, and cron expressions (croner),
 * all in the user's timezone. Pure functions of (spec, instant, tz) so they are testable without
 * timers.
 */

/** Guard against pathological specs (e.g. every day forbidden): give up after this many steps. */
const MAX_STEPS = 800;

type DayFiltered = Extract<ScheduleSpec, { allowed_days?: Weekday[] }>;

function hasDayFilters(spec: ScheduleSpec): spec is DayFiltered {
  return spec.kind === 'interval' || spec.kind === 'times' || spec.kind === 'cron';
}

/** Whether `weekday` passes the spec's allowed/forbidden day filters. */
export function dayAllowed(spec: ScheduleSpec, weekday: Weekday): boolean {
  if (!hasDayFilters(spec)) return true;
  if (spec.allowed_days?.length && !spec.allowed_days.includes(weekday)) return false;
  if (spec.forbidden_days?.includes(weekday)) return false;
  return true;
}

/**
 * Whether minute-of-day `m` is inside `[start, end)`. A window whose end is before its start
 * crosses midnight (`['22:00','06:00']`); equal bounds mean the whole day.
 */
export function inDailyWindow(window: readonly [string, string] | undefined, m: number): boolean {
  if (!window) return true;
  const start = minutesOf(window[0]);
  const end = minutesOf(window[1]);
  if (start === end) return true;
  return start < end ? m >= start && m < end : m >= start || m < end;
}

/** Whether the spec allows firing at instant `ts` (days for every kind, the window for intervals). */
export function allowedAt(spec: ScheduleSpec, ts: number, tz: string): boolean {
  const p = localParts(ts, tz);
  if (!dayAllowed(spec, p.weekday)) return false;
  if (spec.kind === 'interval') return inDailyWindow(spec.daily_window, p.hour * 60 + p.minute);
  return true;
}

/**
 * The earliest instant ≥ `ts` at which the spec allows firing. For `times` and `cron` specs
 * landing on a disallowed day, advances to the next actual scheduled occurrence on an allowed
 * day rather than 00:00 midnight (avoiding double-fires, MD-4). Returns null when no allowed
 * instant exists (every day forbidden).
 */
export function fitAllowed(spec: ScheduleSpec, ts: number, tz: string): number | null {
  if (spec.kind === 'times' || spec.kind === 'cron') {
    if (allowedAt(spec, ts, tz)) return ts;
    return nextTick(spec, ts, tz);
  }
  let t = ts;
  for (let i = 0; i < MAX_STEPS; i++) {
    const p = localParts(t, tz);
    if (!dayAllowed(spec, p.weekday)) {
      const n = addDays(p.year, p.month, p.day, 1);
      t = zonedTime(n.year, n.month, n.day, 0, 0, tz);
      continue;
    }
    if (spec.kind !== 'interval' || inDailyWindow(spec.daily_window, p.hour * 60 + p.minute)) return t;
    const [startStr] = spec.daily_window!;
    const start = minutesOf(startStr);
    const m = p.hour * 60 + p.minute;
    const sh = Math.floor(start / 60);
    const sm = start % 60;
    if (m < start) {
      t = zonedTime(p.year, p.month, p.day, sh, sm, tz);
    } else {
      const n = addDays(p.year, p.month, p.day, 1);
      t = zonedTime(n.year, n.month, n.day, sh, sm, tz);
    }
  }
  return null;
}

const crons = new Map<string, Cron>();

/**
 * Classic 5-field cron only (minute precision): croner's default 'auto' mode also accepts 6/7-field
 * patterns with seconds, which would let a schedule fire every second (§4.8 floors schedules at
 * MIN_INTERVAL_MS).
 */
const CRON_MODE = '5-part' as const;

function cronFor(expr: string, tz: string): Cron {
  const key = `${tz}\u0000${expr}`;
  let c = crons.get(key);
  if (!c) {
    c = new Cron(expr, { timezone: tz, paused: true, mode: CRON_MODE });
    if (crons.size > 500) crons.clear();
    crons.set(key, c);
  }
  return c;
}

/** Throws when `expr` is not a valid cron expression. */
export function validateCron(expr: string): void {
  new Cron(expr, { paused: true, mode: CRON_MODE });
}

/** Next local `run_times` occurrence strictly after `after` on an allowed day. */
function nextTimes(spec: Extract<ScheduleSpec, { kind: 'times' }>, after: number, tz: string): number | null {
  const times = [...new Set(spec.run_times)].map(minutesOf).sort((a, b) => a - b);
  const p = localParts(after, tz);
  for (let i = 0; i < 15; i++) {
    const d = addDays(p.year, p.month, p.day, i);
    const weekday = localParts(zonedTime(d.year, d.month, d.day, 12, 0, tz), tz).weekday;
    if (!dayAllowed(spec, weekday)) continue;
    for (const m of times) {
      const t = zonedTime(d.year, d.month, d.day, Math.floor(m / 60), m % 60, tz);
      if (t > after) return t;
    }
  }
  return null;
}

function nextCron(spec: Extract<ScheduleSpec, { kind: 'cron' }>, after: number, tz: string): number | null {
  let c: Cron;
  try {
    c = cronFor(spec.expr, tz);
  } catch {
    return null; // invalid (e.g. stored before validation tightened); checkSpec rejects new ones
  }
  let t = after;
  // Each step either returns or skips a whole disallowed day, so the loop counts days, not ticks.
  for (let i = 0; i < MAX_STEPS; i++) {
    const next = c.nextRun(new Date(t));
    if (!next) return null;
    const ts = next.getTime();
    const p = localParts(ts, tz);
    if (dayAllowed(spec, p.weekday)) return ts;
    const n = addDays(p.year, p.month, p.day, 1);
    // nextRun is strictly after its argument: resume just before the next local midnight.
    t = Math.max(ts, zonedTime(n.year, n.month, n.day, 0, 0, tz) - 1);
  }
  return null;
}

/**
 * The first scheduled tick strictly after `after` (for an interval: `after + every`, moved into
 * the window/allowed days). `once` returns its `at` when it lies after `after`; `always` has no
 * ticks (it is supervised, see the scheduler).
 */
export function nextTick(spec: ScheduleSpec, after: number, tz: string): number | null {
  switch (spec.kind) {
    case 'interval':
      return fitAllowed(spec, after + Math.max(MINUTE / 6, durationMs(spec.every)), tz);
    case 'times':
      return nextTimes(spec, after, tz);
    case 'cron':
      return nextCron(spec, after, tz);
    case 'once':
      return spec.at > after ? spec.at : null;
    case 'always':
      return null;
  }
}

/** How many ticks fall in `(from, to]` (capped), used to report coalesced catch-ups. */
export function ticksBetween(spec: ScheduleSpec, from: number, to: number, tz: string, cap = 1000): number {
  let n = 0;
  let t = from;
  while (n < cap) {
    const next = nextTick(spec, t, tz);
    if (next === null || next > to) break;
    n++;
    t = next;
  }
  return n;
}
