// ---------------------------------------------------------------------------
// Time-zone helpers built on Intl (no tz database dependency): wall-clock ⇄ epoch conversion in
// an IANA zone, and parsing of the date strings tools receive from the model.
// ---------------------------------------------------------------------------

const MAX_CACHE = 256;
const zoneCache = new Map<string, boolean>();

/** Is `tz` an IANA zone name Intl understands (`Europe/Berlin`, `UTC`)? */
export function isValidTimeZone(tz: string | undefined | null): tz is string {
  if (!tz) return false;
  let ok = zoneCache.get(tz);
  if (ok === undefined) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      ok = true;
    } catch {
      ok = false;
    }
    if (zoneCache.size >= MAX_CACHE) {
      const oldest = zoneCache.keys().next().value;
      if (oldest !== undefined) zoneCache.delete(oldest);
    }
    zoneCache.set(tz, ok);
  }
  return ok;
}

export const systemTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

const partsFormatters = new Map<string, Intl.DateTimeFormat>();
function partsFormatter(tz: string): Intl.DateTimeFormat {
  let f = partsFormatters.get(tz);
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
    });
    if (partsFormatters.size >= MAX_CACHE) {
      const oldest = partsFormatters.keys().next().value;
      if (oldest !== undefined) partsFormatters.delete(oldest);
    }
    partsFormatters.set(tz, f);
  }
  return f;
}

export interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** The wall-clock time in `tz` at instant `ms`. */
export function wallClock(ms: number, tz: string): WallClock {
  const p: Record<string, number> = {};
  for (const part of partsFormatter(tz).formatToParts(new Date(ms))) {
    if (part.type !== 'literal') p[part.type] = Number(part.value);
  }
  return {
    year: p.year!,
    month: p.month!,
    day: p.day!,
    hour: p.hour === 24 ? 0 : p.hour!,
    minute: p.minute!,
    second: p.second!,
  };
}

/** Offset of `tz` from UTC at instant `ms`, in ms (Berlin in winter → +3 600 000). */
export function tzOffsetMs(ms: number, tz: string): number {
  const w = wallClock(ms, tz);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** Epoch ms of a wall-clock time in `tz` (gaps resolve forwards, repeated hours to the earlier instant). */
export function zonedToMs(w: WallClock, tz: string): number {
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  if (tz === 'UTC' || tz === 'Etc/UTC') return asUtc;
  const before = asUtc - tzOffsetMs(asUtc - 86_400_000, tz);
  const candidates = [before, asUtc - tzOffsetMs(asUtc, tz), asUtc - tzOffsetMs(asUtc + 86_400_000, tz)];
  const same = (c: number) => {
    const x = wallClock(c, tz);
    return x.year === w.year && x.month === w.month && x.day === w.day && x.hour === w.hour && x.minute === w.minute;
  };
  const fits = candidates.filter(same);
  // In a DST gap no candidate matches: the pre-transition offset moves the time forwards.
  return fits.length ? Math.min(...fits) : before;
}

/** Start of the local day containing `ms` in `tz`. */
export function startOfDay(ms: number, tz: string): number {
  const w = wallClock(ms, tz);
  return zonedToMs({ ...w, hour: 0, minute: 0, second: 0 }, tz);
}

/** Add whole calendar days in `tz` (DST-safe). */
export function addDays(ms: number, days: number, tz: string): number {
  const w = wallClock(ms, tz);
  const d = new Date(Date.UTC(w.year, w.month - 1, w.day + days));
  return zonedToMs(
    {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: w.hour,
      minute: w.minute,
      second: w.second,
    },
    tz,
  );
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** `2026-12-09` for the local day of `ms` in `tz`. */
export function isoDate(ms: number, tz: string): string {
  const w = wallClock(ms, tz);
  return `${pad(w.year, 4)}-${pad(w.month)}-${pad(w.day)}`;
}

/** ISO 8601 with the zone's offset: `2026-12-09T10:00:00+01:00`. */
export function isoLocal(ms: number, tz: string): string {
  const w = wallClock(ms, tz);
  const off = Math.round(tzOffsetMs(ms, tz) / 60_000);
  const sign = off < 0 ? '-' : '+';
  const a = Math.abs(off);
  return `${pad(w.year, 4)}-${pad(w.month)}-${pad(w.day)}T${pad(w.hour)}:${pad(w.minute)}:${pad(w.second)}${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Human-friendly `Wed 9 Dec 2026, 10:00` in `tz` (locale-independent). */
export function humanTime(ms: number, tz: string, o: { dateOnly?: boolean } = {}): string {
  const w = wallClock(ms, tz);
  const dow = new Date(Date.UTC(w.year, w.month - 1, w.day)).getUTCDay();
  const date = `${WEEKDAYS[dow]} ${w.day} ${MONTHS[w.month - 1]} ${w.year}`;
  return o.dateOnly ? date : `${date}, ${pad(w.hour)}:${pad(w.minute)}`;
}

/** Human-friendly range: `Wed 9 Dec 2026, 10:00–11:00 (Europe/Berlin)` or all-day ranges. */
export function humanRange(start: number, end: number, tz: string, allDay: boolean): string {
  if (allDay) {
    // All-day ends are exclusive (next midnight).
    const last = end - 1;
    const a = humanTime(start, tz, { dateOnly: true });
    const b = humanTime(last, tz, { dateOnly: true });
    return a === b ? `${a} (all day)` : `${a} – ${b} (all day)`;
  }
  const a = humanTime(start, tz);
  const sameDay = isoDate(start, tz) === isoDate(end, tz);
  const b = sameDay ? humanTime(end, tz).split(', ').at(-1)! : humanTime(end, tz);
  return `${a}–${b} (${tz})`;
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOCAL_DATETIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;

/** Verify calendar date and wall-clock ranges without silent JS Date rollover (e.g. 2026-02-31, 2026-99-99). */
function isValidWallClock(y: number, mo: number, d: number, h: number, mi: number, s: number): boolean {
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h < 0 || h > 23 || mi < 0 || mi > 59 || s < 0 || s > 59) return false;
  const probe = new Date(Date.UTC(y, mo - 1, d));
  return probe.getUTCFullYear() === y && probe.getUTCMonth() === mo - 1 && probe.getUTCDate() === d;
}

/**
 * Parse a date the model gave us: `2026-12-09` (local midnight in `tz`), `2026-12-09T10:00`
 * (wall clock in `tz`), a full ISO 8601 instant with offset, or epoch ms. Returns NaN when invalid.
 */
export function parseWhen(input: string | number, tz: string): number {
  if (typeof input === 'number') return Number.isFinite(input) ? input : Number.NaN;
  const s = input.trim();
  if (/^\d{11,14}$/.test(s)) return Number(s);
  let m = DATE_ONLY.exec(s);
  if (m) {
    const [y, mo, d] = [+m[1]!, +m[2]!, +m[3]!];
    if (!isValidWallClock(y, mo, d, 0, 0, 0)) return Number.NaN;
    return zonedToMs({ year: y, month: mo, day: d, hour: 0, minute: 0, second: 0 }, tz);
  }
  m = LOCAL_DATETIME.exec(s);
  if (m) {
    const [y, mo, d, h, mi, sec] = [+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!, m[6] ? +m[6] : 0];
    if (!isValidWallClock(y, mo, d, h, mi, sec)) return Number.NaN;
    return zonedToMs({ year: y, month: mo, day: d, hour: h, minute: mi, second: sec }, tz);
  }
  // Reject ISO-like strings with invalid calendar dates (e.g. 2026-02-31T10:00Z) before Date.parse rolls them over.
  const isoPrefix = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(s);
  if (isoPrefix) {
    const [y, mo, d] = [+isoPrefix[1]!, +isoPrefix[2]!, +isoPrefix[3]!];
    const [h, mi, sec] = [
      isoPrefix[4] ? +isoPrefix[4] : 0,
      isoPrefix[5] ? +isoPrefix[5] : 0,
      isoPrefix[6] ? +isoPrefix[6] : 0,
    ];
    if (!isValidWallClock(y, mo, d, h, mi, sec)) return Number.NaN;
  }
  return Date.parse(s);
}

/** Is the string a date without a time (`2026-12-09`)? */
export const isDateOnly = (s: string): boolean => DATE_ONLY.test(s.trim());

/** `2026-12-09` → wall clock at midnight (null on invalid calendar dates). */
export function dateParts(s: string): WallClock | null {
  const m = DATE_ONLY.exec(s.trim());
  if (!m) return null;
  const [y, mo, d] = [+m[1]!, +m[2]!, +m[3]!];
  if (!isValidWallClock(y, mo, d, 0, 0, 0)) return null;
  return { year: y, month: mo, day: d, hour: 0, minute: 0, second: 0 };
}
