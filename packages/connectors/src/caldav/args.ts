import { z } from 'zod';
import { optionalEmailList, UserInputError } from '../imap/kit.js';
import { addDays, isDateOnly, isValidTimeZone, parseWhen, wallClock } from './time.js';

// ---------------------------------------------------------------------------
// Argument schemas and time resolution shared by the Google Calendar and CalDAV tools.
// ---------------------------------------------------------------------------

const when = z
  .union([z.string().min(1), z.number()])
  .describe(
    'ISO 8601 ("2026-12-09T10:00", with or without offset; no offset means the calendar\'s time zone) or a date "2026-12-09"',
  );

export const ListEventsArgs = z.object({
  start: when.optional().describe('Window start (default: now)'),
  end: when.optional().describe('Window end; a date alone includes that whole day (default: start + 7 days)'),
  query: z.string().optional().describe('Free-text filter on title, description and location'),
  max_results: z.number().int().min(1).max(250).default(50),
});

export const NewEventArgs = z.object({
  title: z.string().min(1),
  start: when.describe('Start; a date alone ("2026-12-09") makes an all-day event'),
  end: when.optional().describe('End; for all-day events the last day (inclusive). Default: start + duration_minutes'),
  duration_minutes: z
    .number()
    .int()
    .min(1)
    .max(60 * 24 * 14)
    .optional()
    .describe('Used when end is omitted (default 60)'),
  all_day: z.boolean().optional(),
  time_zone: z.string().optional().describe('IANA zone, e.g. "Europe/Berlin" (default: the calendar\'s)'),
  location: z.string().optional(),
  description: z.string().optional(),
  attendees: optionalEmailList.describe('Guest email addresses'),
});
export type NewEventArgs = z.output<typeof NewEventArgs>;

export const EventPatchArgs = z.object({
  title: z.string().min(1).optional(),
  start: when.optional(),
  end: when.optional(),
  all_day: z.boolean().optional(),
  time_zone: z.string().optional(),
  location: z.string().optional().describe('Empty string removes it'),
  description: z.string().optional().describe('Empty string removes it'),
  add_attendees: optionalEmailList,
  remove_attendees: optionalEmailList,
});
export type EventPatchArgs = z.output<typeof EventPatchArgs>;

export const FreeTimeArgs = z.object({
  start: when.optional().describe('Search from (default: now)'),
  end: when.optional().describe('Search until; a date alone includes that whole day (default: start + 7 days)'),
  duration_minutes: z
    .number()
    .int()
    .min(5)
    .max(24 * 60)
    .default(30),
  working_hours: z
    .tuple([
      z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, 'use HH:MM (00:00–23:59)'),
      z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$|^24:00$/, 'use HH:MM (00:00–24:00)'),
    ])
    .default(['09:00', '18:00'])
    .describe('Daily window as ["HH:MM","HH:MM"] in the time zone'),
  weekdays_only: z.boolean().default(true),
  time_zone: z.string().optional(),
  max_results: z.number().int().min(1).max(50).default(10),
});

export function zoneOr(tz: string | undefined, fallback: string): string {
  if (tz === undefined) return fallback;
  if (!isValidTimeZone(tz)) throw new UserInputError(`unknown time zone "${tz}" (use an IANA name like Europe/Berlin)`);
  return tz;
}

export function parseTime(v: string | number, tz: string, field: string): number {
  const ms = parseWhen(v, tz);
  if (!Number.isFinite(ms)) throw new UserInputError(`${field} is not a valid date/time: ${String(v)}`);
  return ms;
}

/** Window for list/find tools. */
export function resolveWindow(
  a: { start?: string | number | undefined; end?: string | number | undefined },
  tz: string,
  now: number,
  days = 7,
) {
  const start = a.start !== undefined ? parseTime(a.start, tz, 'start') : now;
  let end: number;
  if (a.end === undefined) end = addDays(start, days, tz);
  // A date alone as the end means "through that day".
  else if (typeof a.end === 'string' && isDateOnly(a.end)) end = addDays(parseTime(a.end, tz, 'end'), 1, tz);
  else end = parseTime(a.end, tz, 'end');
  if (end <= start) throw new UserInputError('end must be after start');
  if (end - start > 366 * 86_400_000) throw new UserInputError('the window can span at most one year');
  return { start, end };
}

export interface ResolvedTimes {
  start: number;
  /** Exclusive end (next midnight for all-day events). */
  end: number;
  allDay: boolean;
  timeZone: string;
}

/** Start/end of a new event (all-day when the start is a date or `all_day` is set). */
export function resolveNewTimes(a: NewEventArgs, fallbackTz: string): ResolvedTimes {
  const timeZone = zoneOr(a.time_zone, fallbackTz);
  const allDay = a.all_day ?? (typeof a.start === 'string' && isDateOnly(a.start));
  const start = parseTime(a.start, timeZone, 'start');
  let end: number;
  if (allDay) {
    const last = a.end !== undefined ? parseTime(a.end, timeZone, 'end') : start;
    end = addDays(last, 1, timeZone);
    // Normalise both ends to midnight.
    return {
      start: parseTime(dayOf(start, timeZone), timeZone, 'start'),
      end: parseTime(dayOf(end, timeZone), timeZone, 'end'),
      allDay,
      timeZone,
    };
  }
  end = a.end !== undefined ? parseTime(a.end, timeZone, 'end') : start + (a.duration_minutes ?? 60) * 60_000;
  if (end <= start) throw new UserInputError('end must be after start');
  return { start, end, allDay, timeZone };
}

/** Days since the epoch of the local date of `ms` in `tz`. */
function dayNumber(ms: number, tz: string): number {
  const w = wallClock(ms, tz);
  return Math.round(Date.UTC(w.year, w.month - 1, w.day) / 86_400_000);
}

const dayOf = (ms: number, tz: string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(
    new Date(ms),
  );

/** Apply a patch's times to an existing event, keeping its duration when only the start moves. */
export function resolvePatchTimes(
  p: EventPatchArgs,
  current: { start: number; end: number; allDay: boolean; timeZone: string },
): ResolvedTimes | undefined {
  if (p.start === undefined && p.end === undefined && p.all_day === undefined && p.time_zone === undefined)
    return undefined;
  const timeZone = zoneOr(p.time_zone, current.timeZone);
  const allDay = p.all_day ?? (typeof p.start === 'string' ? isDateOnly(p.start) : current.allDay);
  const start = p.start !== undefined ? parseTime(p.start, timeZone, 'start') : current.start;
  if (allDay) {
    // An all-day event keeps its number of calendar days (not milliseconds: DST days are 23/25 h).
    const days = current.allDay
      ? Math.max(1, dayNumber(current.end, current.timeZone) - dayNumber(current.start, current.timeZone))
      : 1;
    const last = p.end !== undefined ? parseTime(p.end, timeZone, 'end') : addDays(start, days - 1, timeZone);
    const s = parseTime(dayOf(start, timeZone), timeZone, 'start');
    const e = parseTime(dayOf(addDays(last, 1, timeZone), timeZone), timeZone, 'end');
    return { start: s, end: Math.max(e, addDays(s, 1, timeZone)), allDay, timeZone };
  }
  const duration = current.allDay ? 3600_000 : current.end - current.start;
  const end = p.end !== undefined ? parseTime(p.end, timeZone, 'end') : start + duration;
  if (end <= start) throw new UserInputError('end must be after start');
  return { start, end, allDay, timeZone };
}

/**
 * New times for a whole recurring series: the series keeps the date of its first occurrence and
 * only takes the time of day and duration of `times` (a model naming a later occurrence's date
 * must not move the series' anchor and drop the occurrences before it).
 */
export function keepSeriesDate(times: ResolvedTimes, seriesStart: number): ResolvedTimes {
  const shift = dayNumber(times.start, times.timeZone) - dayNumber(seriesStart, times.timeZone);
  if (!shift) return times;
  return {
    ...times,
    start: addDays(times.start, -shift, times.timeZone),
    end: addDays(times.end, -shift, times.timeZone),
  };
}
