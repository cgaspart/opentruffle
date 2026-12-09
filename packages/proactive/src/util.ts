import { createHash } from 'node:crypto';
import type { Weekday } from '@opentruffle/shared';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
/** Upper bound on parsed durations so `Date` arithmetic never overflows into NaN (MD-4). */
export const MAX_DURATION_MS = 365 * DAY;

const DURATION_RE = /^(\d+)(ms|s|m|h|d)$/;
const UNIT_MS: Record<string, number> = { ms: 1, s: 1000, m: MINUTE, h: HOUR, d: DAY };

/** `30s`, `15m`, `1h`, `2d` → ms (capped at 365 days). Throws on anything else. */
export function durationMs(d: string): number {
  const m = DURATION_RE.exec(d.trim());
  if (!m) throw new Error(`invalid duration: ${d}`);
  const ms = Number(m[1]) * UNIT_MS[m[2]!]!;
  if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_DURATION_MS) {
    throw new Error(`duration out of range (max 365d): ${d}`);
  }
  return ms;
}

export function parseJson<T>(s: string | null | undefined, fallback: T): T {
  if (s === null || s === undefined || s === '') return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

export function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** `s` as a sentence: trimmed, a capital first letter and closing punctuation ("" stays ""). */
export function asSentence(s: string): string {
  const t = s.trim();
  if (!t) return '';
  const head = t[0]!.toUpperCase() + t.slice(1);
  return /[.!?…:)"”’]$/.test(head) ? head : `${head}.`;
}

/** A tool name for people: `gmail.work.send_email` → "Send email", `devocion_order` → "Devocion order". */
export function toolLabel(name: string): string {
  const last = name.split('.').pop() ?? name;
  const words = last
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .toLowerCase();
  return words ? words[0]!.toUpperCase() + words.slice(1) : name;
}

/**
 * One line of Markdown as plain text (for card bodies and notifications, which show text as is):
 * heading, quote and list markers, emphasis, inline code and HTML tags go; links and images keep
 * their text.
 */
export function markdownLineText(line: string): string {
  return line
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<(https?:\/\/[^>\s]+)>/g, '$1')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/^\s{0,3}(?:#{1,6}|>|[-+*]|\d+[.)])\s+/, '')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[^\w*])[*_](?=\S)(.+?)(?<=\S)[*_](?![\w*])/g, '$1$2')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

export const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

// ---------------------------------------------------------------------------
// Time zones (schedules are wall-clock in the user's timezone setting)
// ---------------------------------------------------------------------------

export const WEEKDAYS: readonly Weekday[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: Weekday;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      weekday: 'short',
      hourCycle: 'h23',
    });
    if (formatters.size > 128) formatters.clear();
    formatters.set(tz, f);
  }
  return f;
}

/** A usable IANA zone name: the given one if Intl knows it, else UTC. */
export function safeTimeZone(tz: string | null | undefined): string {
  if (!tz) return 'UTC';
  try {
    formatter(tz);
    return tz;
  } catch {
    return 'UTC';
  }
}

/** Wall-clock fields of `ts` in `tz`. */
export function localParts(ts: number, tz: string): LocalParts {
  const out: Record<string, string> = {};
  for (const p of formatter(tz).formatToParts(new Date(ts))) out[p.type] = p.value;
  const hour = Number(out.hour) % 24;
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    hour,
    minute: Number(out.minute),
    second: Number(out.second),
    weekday: (out.weekday ?? 'Sun').slice(0, 3).toLowerCase() as Weekday,
  };
}

/** Offset of `tz` from UTC at instant `ts`, in ms (local − UTC). */
export function tzOffset(ts: number, tz: string): number {
  const p = localParts(ts, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ts / 1000) * 1000;
}

/**
 * The instant at which the wall clock in `tz` reads the given local time. Times skipped by a DST
 * gap resolve to the instant just after the gap (02:30 on a spring-forward night → 03:30);
 * repeated times resolve to the earlier occurrence.
 */
export function zonedTime(year: number, month: number, day: number, hour: number, minute: number, tz: string): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  // Offsets in force half a day either side cover any single transition near this wall time.
  const before = guess - tzOffset(guess - 12 * HOUR, tz);
  const after = guess - tzOffset(guess + 12 * HOUR, tz);
  const matches = (t: number) => {
    const p = localParts(t, tz);
    return p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute;
  };
  const candidates = [...new Set([before, after])].sort((a, b) => a - b).filter(matches);
  if (candidates.length > 0) return candidates[0]!;
  // In a DST gap the wall time never happens: keep the pre-transition offset (lands after the gap).
  return before;
}

/** Local calendar date `n` days after (y, m, d). */
export function addDays(
  year: number,
  month: number,
  day: number,
  n: number,
): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + n));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/** `HH:MM` → minutes after midnight. */
export function minutesOf(hhmm: string): number {
  const [h, m] = hhmm.split(':');
  return Number(h) * 60 + Number(m);
}

/** Local midnight that starts the day containing `ts`. */
export function startOfLocalDay(ts: number, tz: string): number {
  const p = localParts(ts, tz);
  return zonedTime(p.year, p.month, p.day, 0, 0, tz);
}

/** Local midnight that ends the day containing `ts`. */
export function endOfLocalDay(ts: number, tz: string): number {
  const p = localParts(ts, tz);
  const n = addDays(p.year, p.month, p.day, 1);
  return zonedTime(n.year, n.month, n.day, 0, 0, tz);
}

/** `YYYY-MM-DD` of `ts` in `tz`. */
export function isoLocalDay(ts: number, tz: string): string {
  const p = localParts(ts, tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/** `HH:MM` of `ts` in `tz`. */
export function localHHMM(ts: number, tz: string): string {
  const p = localParts(ts, tz);
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

/** Human date such as "Tue, Dec 8" in `tz`. */
export function humanDay(ts: number, tz: string, locale = 'en-US'): string {
  try {
    return new Intl.DateTimeFormat(locale, { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric' }).format(
      new Date(ts),
    );
  } catch {
    return isoLocalDay(ts, tz);
  }
}

/** ISO minute in `tz` with offset-free wall time, e.g. `2026-12-08 14:05`. */
export function localStamp(ts: number, tz: string): string {
  return `${isoLocalDay(ts, tz)} ${localHHMM(ts, tz)}`;
}
