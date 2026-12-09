import type { ScheduleSpec } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import { allowedAt, fitAllowed, inDailyWindow, nextTick, ticksBetween, validateCron } from '../src/schedule-time.js';
import { localParts, zonedTime } from '../src/util.js';
import { DAY, HOUR, MIN, T0 } from './helpers.js';

const utc = (d: number, h: number, m = 0) => Date.UTC(2026, 11, d, h, m);

describe('time zone helpers', () => {
  it('converts wall time to instants across DST', () => {
    // 2026-03-08 is the US spring-forward day: 02:30 does not exist in New York.
    const gap = zonedTime(2026, 3, 8, 2, 30, 'America/New_York');
    expect(localParts(gap, 'America/New_York')).toMatchObject({ hour: 3, minute: 30 });
    // 2026-11-01 01:30 happens twice; the earlier one (EDT, UTC-4) wins.
    const dup = zonedTime(2026, 11, 1, 1, 30, 'America/New_York');
    expect(dup).toBe(Date.UTC(2026, 10, 1, 5, 30));
    expect(zonedTime(2026, 12, 8, 9, 0, 'Europe/Berlin')).toBe(utc(8, 8));
  });

  it('daily windows, including ones that cross midnight', () => {
    expect(inDailyWindow(['08:00', '22:00'], 8 * 60)).toBe(true);
    expect(inDailyWindow(['08:00', '22:00'], 22 * 60)).toBe(false);
    expect(inDailyWindow(['22:00', '06:00'], 23 * 60)).toBe(true);
    expect(inDailyWindow(['22:00', '06:00'], 5 * 60)).toBe(true);
    expect(inDailyWindow(['22:00', '06:00'], 12 * 60)).toBe(false);
    expect(inDailyWindow(['09:00', '09:00'], 3 * 60)).toBe(true);
  });
});

describe('nextTick', () => {
  it('interval moves outside ticks to the next window opening', () => {
    const spec = { kind: 'interval', every: '1h', daily_window: ['08:00', '22:00'] } satisfies ScheduleSpec;
    expect(nextTick(spec, utc(8, 12), 'UTC')).toBe(utc(8, 13));
    // 21:30 + 1h = 22:30 → outside → tomorrow 08:00
    expect(nextTick(spec, utc(8, 21, 30), 'UTC')).toBe(utc(9, 8));
    // early morning → today's opening
    expect(fitAllowed(spec, utc(8, 3), 'UTC')).toBe(utc(8, 8));
  });

  it('interval windows are evaluated in the user timezone', () => {
    const spec = { kind: 'interval', every: '30m', daily_window: ['09:00', '17:00'] } satisfies ScheduleSpec;
    // 17:00 UTC is 18:00 in Berlin → next opening is 09:00 Berlin = 08:00 UTC next day.
    expect(nextTick(spec, utc(8, 16, 45), 'Europe/Berlin')).toBe(utc(9, 8));
  });

  it('honours allowed and forbidden days', () => {
    // 2026-12-08 is a Tuesday.
    const weekdays = { kind: 'times', run_times: ['09:00'], forbidden_days: ['sat', 'sun'] } satisfies ScheduleSpec;
    // Friday 12:00 → Monday 09:00
    expect(nextTick(weekdays, utc(11, 12), 'UTC')).toBe(utc(14, 9));
    const sundays = { kind: 'times', run_times: ['02:00'], allowed_days: ['sun'] } satisfies ScheduleSpec;
    expect(nextTick(sundays, T0, 'UTC')).toBe(utc(13, 2));
    expect(nextTick(sundays, utc(13, 2), 'UTC')).toBe(utc(20, 2));
    const interval = { kind: 'interval', every: '15m', allowed_days: ['mon'] } satisfies ScheduleSpec;
    expect(nextTick(interval, T0, 'UTC')).toBe(utc(14, 0));
    expect(allowedAt(interval, utc(14, 10), 'UTC')).toBe(true);
    expect(allowedAt(interval, utc(15, 10), 'UTC')).toBe(false);
  });

  it('times picks the next run time of the day', () => {
    const spec = { kind: 'times', run_times: ['18:00', '08:30'] } satisfies ScheduleSpec;
    expect(nextTick(spec, T0, 'UTC')).toBe(utc(8, 18));
    expect(nextTick(spec, utc(8, 18), 'UTC')).toBe(utc(9, 8, 30));
    expect(nextTick(spec, T0, 'America/Los_Angeles')).toBe(Date.UTC(2026, 11, 8, 16, 30));
  });

  it('cron uses croner in the user timezone with day filters', () => {
    expect(nextTick({ kind: 'cron', expr: '*/15 * * * *' }, T0, 'UTC')).toBe(T0 + 15 * MIN);
    expect(nextTick({ kind: 'cron', expr: '0 9 * * *', forbidden_days: ['wed'] }, T0, 'UTC')).toBe(utc(10, 9));
    expect(nextTick({ kind: 'cron', expr: '0 9 * * *' }, T0, 'Asia/Tokyo')).toBe(utc(9, 0));
    expect(() => validateCron('not a cron')).toThrow();
  });

  it('cron with day filters skips whole days instead of stepping tick by tick', () => {
    // Fri 2026-12-11 23:59 UTC, every 2 minutes on weekdays → Mon 00:00.
    const fri = utc(11, 23, 59);
    expect(nextTick({ kind: 'cron', expr: '*/2 * * * *', forbidden_days: ['sat', 'sun'] }, fri, 'UTC')).toBe(
      utc(14, 0),
    );
    expect(nextTick({ kind: 'cron', expr: '* * * * *', allowed_days: ['mon'] }, fri, 'Europe/Berlin')).toBe(
      zonedTime(2026, 12, 14, 0, 0, 'Europe/Berlin'),
    );
    // Within an allowed day it is still the next tick.
    expect(nextTick({ kind: 'cron', expr: '*/2 * * * *', forbidden_days: ['sat', 'sun'] }, T0, 'UTC')).toBe(
      T0 + 2 * MIN,
    );
  });

  it('cron is 5-field only (no per-second schedules)', () => {
    expect(() => validateCron('* * * * * *')).toThrow();
    expect(() => validateCron('*/30 * * * * *')).toThrow();
    expect(() => validateCron('0 9 * * 1-5')).not.toThrow();
    expect(nextTick({ kind: 'cron', expr: '* * * * * *' }, T0, 'UTC')).toBeNull();
  });

  it('once and always', () => {
    expect(nextTick({ kind: 'once', at: T0 + HOUR }, T0, 'UTC')).toBe(T0 + HOUR);
    expect(nextTick({ kind: 'once', at: T0 - HOUR }, T0, 'UTC')).toBeNull();
    expect(nextTick({ kind: 'always' }, T0, 'UTC')).toBeNull();
  });

  it('counts ticks in a span', () => {
    expect(ticksBetween({ kind: 'interval', every: '1h' }, T0, T0 + 5 * HOUR, 'UTC')).toBe(5);
    expect(ticksBetween({ kind: 'times', run_times: ['09:00'] }, T0, T0 + 3 * DAY, 'UTC')).toBe(3);
  });

  it('fitAllowed advances times and cron on disallowed days to the next scheduled time, not midnight (MD-4)', () => {
    // 2026-12-12 is a Saturday.
    const sat = utc(12, 10, 30);
    const times = { kind: 'times', run_times: ['09:00'], forbidden_days: ['sat', 'sun'] } satisfies ScheduleSpec;
    expect(fitAllowed(times, sat, 'UTC')).toBe(utc(14, 9, 0)); // Monday 09:00, not 00:00
    const cron = { kind: 'cron', expr: '30 8 * * *', forbidden_days: ['sat', 'sun'] } satisfies ScheduleSpec;
    expect(fitAllowed(cron, sat, 'UTC')).toBe(utc(14, 8, 30)); // Monday 08:30, not 00:00
    // On an allowed day, fitAllowed still returns ts for immediate catch-up.
    expect(fitAllowed(times, utc(8, 10, 30), 'UTC')).toBe(utc(8, 10, 30));
  });
});
