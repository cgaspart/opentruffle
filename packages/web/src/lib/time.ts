/** Time formatting for Convo ("Today 9:52 AM" separators, compact stamps). */

const DAY_MS = 24 * 60 * 60 * 1000;

function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function sameDay(a: number, b: number): boolean {
  return startOfDay(a) === startOfDay(b);
}

/**
 * Clock time ("1:00 AM"). Pass the box's `timeZone` (Settings.timezone) for anything the box
 * schedules (dream windows, schedules, updates): the server computes those in its own zone, so
 * showing them in the device's zone gives a travelling user the wrong hour.
 */
export function formatClock(ts: number, locale?: string, timeZone?: string): string {
  return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', timeZone: safeZone(timeZone) }).format(
    ts,
  );
}

/** An IANA zone Intl accepts, or undefined (the device's zone). */
export function safeZone(timeZone: string | null | undefined): string | undefined {
  if (!timeZone) return undefined;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return timeZone;
  } catch {
    return undefined;
  }
}

/** The wall-clock date and hour of `ts` in `timeZone` (the device's zone when omitted). */
export function zonedParts(
  ts: number,
  timeZone?: string,
): { year: number; month: number; day: number; hour: number; minute: number } {
  const zone = safeZone(timeZone);
  if (!zone) {
    const d = new Date(ts);
    return {
      year: d.getFullYear(),
      month: d.getMonth() + 1,
      day: d.getDate(),
      hour: d.getHours(),
      minute: d.getMinutes(),
    };
  }
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(ts);
  const get = (t: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return { year: get('year'), month: get('month'), day: get('day'), hour: get('hour') % 24, minute: get('minute') };
}

/**
 * Epoch ms of a wall-clock time in `timeZone` (the device's zone when omitted). In a DST gap the
 * nearest valid instant wins, as with `new Date(y, m, d, h, mi)`.
 */
export function zonedTime(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone?: string,
): number {
  const zone = safeZone(timeZone);
  if (!zone) return new Date(year, month - 1, day, hour, minute).getTime();
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  const offsetAt = (ts: number) => {
    const p = zonedParts(ts, zone);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(ts / 60_000) * 60_000;
  };
  // Two passes settle the zone's offset even when the first guess lands across a DST change.
  let ts = wall - offsetAt(wall);
  ts = wall - offsetAt(ts);
  return ts;
}

/** Calendar days from `from` to `to`, both read as dates in `timeZone`: 0 same day, 1 the next. */
export function calendarDaysBetween(from: number, to: number, timeZone?: string): number {
  const dayNumber = (ts: number) => {
    const p = zonedParts(ts, timeZone);
    return Date.UTC(p.year, p.month - 1, p.day) / DAY_MS;
  };
  return Math.round(dayNumber(to) - dayNumber(from));
}

/**
 * A `HH:MM` wall-clock time ("01:00" → "1:00 AM") in the user's locale. Such times (dream
 * windows, quiet hours) are already in the box's zone, so they are formatted as written and never
 * shifted through the device's zone.
 */
export function formatWallClock(hhmm: string, locale?: string): string {
  const [h, m] = hhmm.split(':').map(Number);
  return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }).format(
    Date.UTC(2000, 0, 1, h || 0, m || 0),
  );
}

/** "Today 9:52 AM", "Yesterday 6:10 PM", "Mon, Dec 1 8:02 AM", "Mar 3, 2025 8:02 AM". */
export function formatSeparator(ts: number, now: number = Date.now(), locale?: string): string {
  const clock = formatClock(ts, locale);
  const days = Math.round((startOfDay(now) - startOfDay(ts)) / DAY_MS);
  if (days === 0) return `Today ${clock}`;
  if (days === 1) return `Yesterday ${clock}`;
  const sameYear = new Date(ts).getFullYear() === new Date(now).getFullYear();
  const date = new Intl.DateTimeFormat(locale, {
    ...(days < 7 && days > 0 ? { weekday: 'short' } : {}),
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  }).format(ts);
  return `${date} ${clock}`;
}

/** Short relative label for lists: "now", "5m", "3h", "Tue", "Dec 1". */
export function formatRelative(ts: number, now: number = Date.now(), locale?: string): string {
  const diff = now - ts;
  if (diff < 60_000) return 'now';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (sameDay(ts, now)) return `${Math.floor(diff / 3_600_000)}h`;
  if (diff < 7 * DAY_MS) return new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(ts);
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(ts);
}

/** A new separator starts a group on a new day or after this much silence. */
export const SEPARATOR_GAP_MS = 2 * 60 * 60 * 1000;

export function needsSeparator(prevTs: number | null, ts: number): boolean {
  if (prevTs === null) return true;
  return !sameDay(prevTs, ts) || ts - prevTs >= SEPARATOR_GAP_MS;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}
