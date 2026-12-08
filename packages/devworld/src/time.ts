/**
 * Wall-clock helpers in an IANA time zone, without a date library: the persona lives in New York
 * whatever zone the machine running the generator is in, so every timestamp is computed from the
 * persona's local calendar.
 */

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export interface LocalDate {
  year: number;
  /** 1–12 */
  month: number;
  day: number;
  /** 0 = Sunday … 6 = Saturday */
  weekday: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
    });
    formatters.set(tz, f);
  }
  return f;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function parts(tz: string, at: number) {
  const out: Record<string, string> = {};
  for (const p of formatter(tz).formatToParts(new Date(at))) out[p.type] = p.value;
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour) % 24,
    minute: Number(out.minute),
    second: Number(out.second),
    weekday: WEEKDAYS.indexOf(out.weekday ?? 'Sun'),
  };
}

/** The zone's offset from UTC at `at`, in ms (positive east of Greenwich). */
export function zoneOffset(tz: string, at: number): number {
  const p = parts(tz, at);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - (at - (((at % 1000) + 1000) % 1000));
}

/** The calendar date in `tz` at instant `at`. */
export function localDate(tz: string, at: number): LocalDate {
  const p = parts(tz, at);
  return { year: p.year, month: p.month, day: p.day, weekday: p.weekday };
}

/** The instant of local wall time `hour:minute` on a local date in `tz` (DST-correct). */
export function zonedTime(
  tz: string,
  date: Pick<LocalDate, 'year' | 'month' | 'day'>,
  hour: number,
  minute = 0,
): number {
  const guess = Date.UTC(date.year, date.month - 1, date.day, hour, minute);
  const first = guess - zoneOffset(tz, guess);
  const second = guess - zoneOffset(tz, first);
  return second;
}

/** The local date `n` days after `date` (negative goes back). */
export function addDays(date: Pick<LocalDate, 'year' | 'month' | 'day'>, n: number): LocalDate {
  const d = new Date(Date.UTC(date.year, date.month - 1, date.day + n));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), weekday: d.getUTCDay() };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** RFC 5322 date (`Tue, 08 Dec 2026 09:14:00 -0500`) in the persona's zone. */
export function rfc2822(tz: string, at: number): string {
  const p = parts(tz, at);
  const off = Math.round(zoneOffset(tz, at) / MINUTE);
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  const two = (n: number) => String(n).padStart(2, '0');
  return `${WEEKDAYS[p.weekday]}, ${two(p.day)} ${MONTHS[p.month - 1]} ${p.year} ${two(p.hour)}:${two(p.minute)}:${two(p.second)} ${sign}${hh}${mm}`;
}

/** Human time range in the zone: `Fri, Dec 11, 7:00 PM – 9:00 PM`. */
export function humanRange(tz: string, start: number, end: number): string {
  const day = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric' });
  const time = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' });
  return `${day.format(new Date(start))}, ${time.format(new Date(start))} – ${time.format(new Date(end))}`;
}

/** `YYYY-MM-DD` of a local date. */
export function isoDate(d: Pick<LocalDate, 'year' | 'month' | 'day'>): string {
  return `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
}
