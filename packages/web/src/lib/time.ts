/**
 * Time formatting for Convo and Home ("Today 9:52 AM" separators, compact stamps).
 *
 * The functions that show a wall-clock time or a calendar day take an optional IANA `timeZone`:
 * the user's configured zone (`settings.timezone`, the zone the server writes its own text in).
 * Without one they use the browser's zone. Day boundaries ("Today", "Yesterday") are computed in
 * the same zone as the clock text, so the two never disagree.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

const zoneValidity = new Map<string, boolean>();

/** `tz` when it is a zone `Intl` knows, else undefined (the browser's zone). */
export function validTimeZone(tz: unknown): string | undefined {
  if (typeof tz !== 'string' || !tz.trim()) return undefined;
  let ok = zoneValidity.get(tz);
  if (ok === undefined) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      ok = true;
    } catch {
      ok = false;
    }
    zoneValidity.set(tz, ok);
  }
  return ok ? tz : undefined;
}

const partsFormatters = new Map<string, Intl.DateTimeFormat>();

export interface ZonedParts {
  year: number;
  /** 1–12 */
  month: number;
  day: number;
  /** 0–23 */
  hour: number;
}

/** Wall-clock calendar parts of `ts` in `timeZone` (the browser's zone when undefined). */
export function zonedParts(ts: number, timeZone?: string): ZonedParts {
  const key = timeZone ?? '';
  let f = partsFormatters.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      hourCycle: 'h23',
      ...(timeZone ? { timeZone } : {}),
    });
    partsFormatters.set(key, f);
  }
  const out: ZonedParts = { year: 0, month: 0, day: 0, hour: 0 };
  for (const p of f.formatToParts(ts)) {
    if (p.type === 'year' || p.type === 'month' || p.type === 'day' || p.type === 'hour') out[p.type] = Number(p.value);
  }
  // Some engines print midnight as 24 even with h23.
  if (out.hour === 24) out.hour = 0;
  return out;
}

/** The calendar day of `ts` in `timeZone` as a day count (consecutive days differ by one). */
function dayNumber(ts: number, timeZone?: string): number {
  const p = zonedParts(ts, timeZone);
  return Math.round(Date.UTC(p.year, p.month - 1, p.day) / DAY_MS);
}

/** Calendar days from `a` to `b` in `timeZone` (0 on the same day, 1 when `b` is the next day). */
export function calendarDaysBetween(a: number, b: number, timeZone?: string): number {
  return dayNumber(b, timeZone) - dayNumber(a, timeZone);
}

export function sameDay(a: number, b: number, timeZone?: string): boolean {
  return dayNumber(a, timeZone) === dayNumber(b, timeZone);
}

/** The hour (0–23) of `ts` on the wall clock in `timeZone`. */
export function hourOf(ts: number, timeZone?: string): number {
  return zonedParts(ts, timeZone).hour;
}

/** `{ timeZone }` for an `Intl` options object, or nothing (the browser's zone). */
export function zoneOption(timeZone?: string): { timeZone?: string } {
  return timeZone ? { timeZone } : {};
}

export function formatClock(ts: number, locale?: string, timeZone?: string): string {
  return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', ...zoneOption(timeZone) }).format(ts);
}

/** "Today 9:52 AM", "Yesterday 6:10 PM", "Mon, Dec 1 8:02 AM", "Mar 3, 2025 8:02 AM". */
export function formatSeparator(ts: number, now: number = Date.now(), locale?: string, timeZone?: string): string {
  const clock = formatClock(ts, locale, timeZone);
  const days = calendarDaysBetween(ts, now, timeZone);
  if (days === 0) return `Today ${clock}`;
  if (days === 1) return `Yesterday ${clock}`;
  const sameYear = zonedParts(ts, timeZone).year === zonedParts(now, timeZone).year;
  const date = new Intl.DateTimeFormat(locale, {
    ...(days < 7 && days > 0 ? { weekday: 'short' } : {}),
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
    ...zoneOption(timeZone),
  }).format(ts);
  return `${date} ${clock}`;
}

/** Short relative label for lists: "now", "5m", "3h", "Tue", "Dec 1". */
export function formatRelative(ts: number, now: number = Date.now(), locale?: string, timeZone?: string): string {
  const diff = now - ts;
  if (diff < 60_000) return 'now';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (sameDay(ts, now, timeZone)) return `${Math.floor(diff / 3_600_000)}h`;
  if (diff < 7 * DAY_MS)
    return new Intl.DateTimeFormat(locale, { weekday: 'short', ...zoneOption(timeZone) }).format(ts);
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', ...zoneOption(timeZone) }).format(ts);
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
