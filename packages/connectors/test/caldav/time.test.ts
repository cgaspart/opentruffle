import { describe, expect, it } from 'vitest';
import { keepSeriesDate, resolveNewTimes, resolvePatchTimes, resolveWindow } from '../../src/caldav/args.js';
import { freeSlots, mergeIntervals } from '../../src/caldav/freebusy.js';
import { addDays, humanRange, isoLocal, parseWhen, startOfDay, tzOffsetMs, zonedToMs } from '../../src/caldav/time.js';

const B = 'Europe/Berlin';

describe('time zones', () => {
  it('converts wall clocks to instants across DST', () => {
    expect(zonedToMs({ year: 2026, month: 12, day: 9, hour: 10, minute: 0, second: 0 }, B)).toBe(
      Date.UTC(2026, 11, 9, 9),
    );
    expect(zonedToMs({ year: 2026, month: 7, day: 1, hour: 10, minute: 0, second: 0 }, B)).toBe(
      Date.UTC(2026, 6, 1, 8),
    );
    // Spring-forward gap (02:30 does not exist on 29 Mar 2026) moves forward to 03:30.
    expect(isoLocal(zonedToMs({ year: 2026, month: 3, day: 29, hour: 2, minute: 30, second: 0 }, B), B)).toBe(
      '2026-03-29T03:30:00+02:00',
    );
    // Fall-back overlap (02:30 happens twice on 25 Oct 2026): the earlier instant.
    expect(zonedToMs({ year: 2026, month: 10, day: 25, hour: 2, minute: 30, second: 0 }, B)).toBe(
      Date.UTC(2026, 9, 25, 0, 30),
    );
    expect(tzOffsetMs(Date.UTC(2026, 0, 1), 'Asia/Kolkata')).toBe(5.5 * 3600_000);
  });

  it('parses model-provided dates in the given zone', () => {
    expect(parseWhen('2026-12-09', B)).toBe(Date.UTC(2026, 11, 8, 23));
    expect(parseWhen('2026-12-09T10:00', B)).toBe(Date.UTC(2026, 11, 9, 9));
    expect(parseWhen('2026-12-09 10:15:30', 'UTC')).toBe(Date.UTC(2026, 11, 9, 10, 15, 30));
    expect(parseWhen('2026-12-09T10:00:00Z', B)).toBe(Date.UTC(2026, 11, 9, 10));
    expect(parseWhen('2026-12-09T10:00:00-05:00', B)).toBe(Date.UTC(2026, 11, 9, 15));
    expect(parseWhen(1_700_000_000_000, B)).toBe(1_700_000_000_000);
    expect(parseWhen('next tuesday', B)).toBeNaN();
  });

  it('adds calendar days and formats ranges', () => {
    const d = Date.UTC(2026, 2, 28, 11); // noon Berlin, day before DST
    expect(isoLocal(addDays(d, 1, B), B)).toBe('2026-03-29T12:00:00+02:00');
    expect(isoLocal(startOfDay(d, B), B)).toBe('2026-03-28T00:00:00+01:00');
    expect(humanRange(Date.UTC(2026, 11, 9, 9), Date.UTC(2026, 11, 9, 10), B, false)).toBe(
      'Wed 9 Dec 2026, 10:00–11:00 (Europe/Berlin)',
    );
    expect(humanRange(Date.UTC(2026, 11, 9, 22), Date.UTC(2026, 11, 10, 1), B, false)).toBe(
      'Wed 9 Dec 2026, 23:00–Thu 10 Dec 2026, 02:00 (Europe/Berlin)',
    );
    expect(humanRange(Date.UTC(2026, 11, 8, 23), Date.UTC(2026, 11, 10, 23), B, true)).toBe(
      'Wed 9 Dec 2026 – Thu 10 Dec 2026 (all day)',
    );
  });
});

describe('event argument resolution', () => {
  it('resolves new timed and all-day events', () => {
    expect(resolveNewTimes({ title: 'x', start: '2026-12-09T10:00', duration_minutes: 30 }, B)).toEqual({
      start: Date.UTC(2026, 11, 9, 9),
      end: Date.UTC(2026, 11, 9, 9, 30),
      allDay: false,
      timeZone: B,
    });
    expect(resolveNewTimes({ title: 'x', start: '2026-12-09T10:00', time_zone: 'America/New_York' }, B).start).toBe(
      Date.UTC(2026, 11, 9, 15),
    );
    const ad = resolveNewTimes({ title: 'x', start: '2026-12-09', end: '2026-12-10' }, B);
    expect([isoLocal(ad.start, B), isoLocal(ad.end, B), ad.allDay]).toEqual([
      '2026-12-09T00:00:00+01:00',
      '2026-12-11T00:00:00+01:00',
      true,
    ]);
    expect(() => resolveNewTimes({ title: 'x', start: '2026-12-09T10:00', end: '2026-12-09T09:00' }, B)).toThrow(
      'end must be after start',
    );
    expect(() => resolveNewTimes({ title: 'x', start: '2026-12-09T10:00', time_zone: 'Mars/Base' }, B)).toThrow(
      'unknown time zone',
    );
  });

  it('keeps the duration when only the start moves', () => {
    const cur = { start: Date.UTC(2026, 11, 9, 9), end: Date.UTC(2026, 11, 9, 10, 30), allDay: false, timeZone: B };
    expect(resolvePatchTimes({ start: '2026-12-10T08:00' }, cur)).toMatchObject({
      start: Date.UTC(2026, 11, 10, 7),
      end: Date.UTC(2026, 11, 10, 8, 30),
    });
    expect(resolvePatchTimes({ title: 'only title' }, cur)).toBeUndefined();
    const ad = resolvePatchTimes({ start: '2026-12-12' }, cur)!;
    expect([isoLocal(ad.start, B), isoLocal(ad.end, B), ad.allDay]).toEqual([
      '2026-12-12T00:00:00+01:00',
      '2026-12-13T00:00:00+01:00',
      true,
    ]);
  });

  it('keeps the number of days of an all-day event across a DST change', () => {
    // 28–29 Mar 2026 in Berlin: the 29th has 23 hours.
    const cur = { start: Date.UTC(2026, 2, 27, 23), end: Date.UTC(2026, 2, 29, 22), allDay: true, timeZone: B };
    const t = resolvePatchTimes({ start: '2026-04-10' }, cur)!;
    expect([isoLocal(t.start, B), isoLocal(t.end, B)]).toEqual([
      '2026-04-10T00:00:00+02:00',
      '2026-04-12T00:00:00+02:00',
    ]);
    // And from summer into winter time (24–25 Oct 2026; the 25th has 25 hours).
    const autumn = { start: Date.UTC(2026, 9, 23, 22), end: Date.UTC(2026, 9, 25, 23), allDay: true, timeZone: B };
    const back = resolvePatchTimes({ start: '2026-10-01' }, autumn)!;
    expect([isoLocal(back.start, B), isoLocal(back.end, B)]).toEqual([
      '2026-10-01T00:00:00+02:00',
      '2026-10-03T00:00:00+02:00',
    ]);
  });

  it('keeps the date of a recurring series and takes only time of day and duration', () => {
    const seriesStart = Date.UTC(2026, 11, 7, 8); // Mon 7 Dec, 09:00 Berlin
    const t = { start: Date.UTC(2026, 11, 10, 9), end: Date.UTC(2026, 11, 10, 9, 45), allDay: false, timeZone: B };
    const k = keepSeriesDate(t, seriesStart);
    expect([isoLocal(k.start, B), isoLocal(k.end, B)]).toEqual([
      '2026-12-07T10:00:00+01:00',
      '2026-12-07T10:45:00+01:00',
    ]);
    const same = { ...t, start: Date.UTC(2026, 11, 7, 9), end: Date.UTC(2026, 11, 7, 10) };
    expect(keepSeriesDate(same, seriesStart)).toBe(same);
  });

  it('defaults windows to a week and bounds them', () => {
    const now = Date.UTC(2026, 11, 8, 12);
    expect(resolveWindow({}, B, now)).toEqual({ start: now, end: now + 7 * 86_400_000 });
    expect(resolveWindow({ start: '2026-12-09', end: '2026-12-09' }, B, now)).toEqual({
      start: Date.UTC(2026, 11, 8, 23),
      end: Date.UTC(2026, 11, 9, 23),
    });
    expect(() => resolveWindow({ start: '2026-12-09', end: '2026-12-08' }, B, now)).toThrow('end must be after start');
    expect(() => resolveWindow({ start: '2026-01-01', end: '2028-01-01' }, B, now)).toThrow('one year');
    // Low: invalid calendar dates and rollover values are rejected instead of silently rolling over.
    expect(() => resolveWindow({ start: '2026-99-99' }, B, now)).toThrow(/not a valid date/);
    expect(() => resolveWindow({ start: '2026-02-31' }, B, now)).toThrow(/not a valid date/);
    expect(() => resolveWindow({ start: '2026-12-09T25:99' }, B, now)).toThrow(/not a valid date/);
  });
});

describe('free slots', () => {
  it('merges busy intervals', () => {
    expect(
      mergeIntervals([
        { start: 5, end: 8 },
        { start: 1, end: 3 },
        { start: 2, end: 4 },
        { start: 8, end: 9 },
        { start: 7, end: 6 },
      ]),
    ).toEqual([
      { start: 1, end: 4 },
      { start: 5, end: 9 },
    ]);
  });

  it('finds gaps in working hours and skips weekends', () => {
    const tz = 'UTC';
    const slots = freeSlots({
      start: Date.UTC(2026, 11, 11, 0), // Friday
      end: Date.UTC(2026, 11, 15, 0), // Tuesday 00:00
      durationMs: 60 * 60_000,
      busy: [
        { start: Date.UTC(2026, 11, 11, 9), end: Date.UTC(2026, 11, 11, 12, 10) },
        { start: Date.UTC(2026, 11, 11, 13), end: Date.UTC(2026, 11, 11, 17, 30) },
      ],
      timeZone: tz,
      workingHours: ['09:00', '18:00'],
      weekdaysOnly: true,
    });
    expect(slots.map((s) => [isoLocal(s.start, tz), isoLocal(s.end, tz)])).toEqual([
      ['2026-12-14T09:00:00+00:00', '2026-12-14T18:00:00+00:00'],
    ]);
    const short = freeSlots({
      start: Date.UTC(2026, 11, 11, 0),
      end: Date.UTC(2026, 11, 12, 0),
      durationMs: 30 * 60_000,
      busy: [{ start: Date.UTC(2026, 11, 11, 9), end: Date.UTC(2026, 11, 11, 12, 10) }],
      timeZone: tz,
      workingHours: ['09:00', '13:00'],
    });
    expect(short.map((s) => isoLocal(s.start, tz))).toEqual(['2026-12-11T12:15:00+00:00']);
  });
});
