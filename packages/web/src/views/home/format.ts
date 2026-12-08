import { formatClock as clockOf, sameDay } from '../../lib/time';

/**
 * Display formatting for Home cards (tables, tiles, trackers, events).
 *
 * Card data comes from proactive runs, and the shared `Timestamp` is any non-negative integer, so
 * a well-typed value can still be outside what `Date` represents (past ±8.64e15 ms). `Intl` throws
 * a RangeError on those, which would take the card (and, unguarded, all of Home) down: every
 * time formatter here returns {@link NO_TIME} for such a value instead.
 */

const MINUTE = 60_000;
const DAY = 86_400_000;

/** Shown in place of a time that cannot be displayed. */
export const NO_TIME = '—';

/** True when `ts` is a time `Date` and `Intl` can display. */
export function isValidTime(ts: unknown): ts is number {
  return typeof ts === 'number' && Number.isFinite(new Date(ts).getTime());
}

/** "3:05 PM", or {@link NO_TIME}. */
export function formatClock(ts: number, locale?: string): string {
  return isValidTime(ts) ? clockOf(ts, locale) : NO_TIME;
}

export type ColumnFormat = 'text' | 'number' | 'currency' | 'percent' | 'delta' | 'date';
export type Tone = 'up' | 'down' | 'flat';

const asNumber = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && /^[-+]?\d+(\.\d+)?$/.test(v.trim())) return Number(v);
  return null;
};

/** ISO 4217 code if the row names one (`currency: "EUR"`), else USD. */
function currencyOf(row: Record<string, unknown> | undefined): string {
  const c = row?.currency;
  return typeof c === 'string' && /^[A-Z]{3}$/.test(c) ? c : 'USD';
}

/**
 * Format a table cell. Strings pass through untouched (the writer already formatted them);
 * numbers follow the column's format. `percent` and `delta` treat numbers as fractions
 * (`0.034` → `3.4%`), matching `Intl`'s percent style.
 */
export function formatCell(
  value: unknown,
  format: ColumnFormat | undefined,
  row?: Record<string, unknown>,
  locale?: string,
): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  const n = asNumber(value);
  if (typeof value === 'string' && (format === undefined || format === 'text' || n === null)) return value;
  if (n === null) return String(value);
  switch (format) {
    case 'currency':
      return new Intl.NumberFormat(locale, { style: 'currency', currency: currencyOf(row) }).format(n);
    case 'percent':
      return new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 2 }).format(n);
    case 'delta':
      return new Intl.NumberFormat(locale, {
        style: 'percent',
        maximumFractionDigits: 2,
        signDisplay: 'exceptZero',
      }).format(n);
    case 'date':
      return formatShortDate(n, locale);
    case 'number':
      return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(n);
    default:
      return typeof value === 'string' ? value : new Intl.NumberFormat(locale).format(n);
  }
}

/** Direction of a delta, from a number or a string such as "+2.1%", "−$40", "-3". */
export function deltaTone(value: unknown): Tone {
  const n = asNumber(value);
  if (n !== null) return n > 0 ? 'up' : n < 0 ? 'down' : 'flat';
  if (typeof value !== 'string') return 'flat';
  const s = value.trim();
  if (/^\+/.test(s) || /^▲/.test(s)) return 'up';
  if (/^[-−–]/.test(s) || /^▼/.test(s)) return 'down';
  return 'flat';
}

/** Tone class for a delta (gains read green, losses red). */
export function toneClass(t: Tone): string {
  return t === 'up' ? 'text-go' : t === 'down' ? 'text-stop' : 'text-ink-3';
}

export function formatShortDate(ts: number, locale?: string): string {
  if (!isValidTime(ts)) return NO_TIME;
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(ts);
}

function dayLabel(ts: number, now: number, locale?: string): string {
  if (sameDay(ts, now)) return 'Today';
  if (sameDay(ts, now + DAY)) return 'Tomorrow';
  if (sameDay(ts, now - DAY)) return 'Yesterday';
  const diff = ts - now;
  if (diff > 0 && diff < 6 * DAY) return new Intl.DateTimeFormat(locale, { weekday: 'long' }).format(ts);
  const sameYear = new Date(ts).getFullYear() === new Date(now).getFullYear();
  return new Intl.DateTimeFormat(locale, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  }).format(ts);
}

/** Month and day for a calendar tile ("DEC", 8), or null for a time that cannot be shown. */
export function calendarTile(ts: number, locale?: string): { month: string; day: number } | null {
  if (!isValidTime(ts)) return null;
  return { month: new Intl.DateTimeFormat(locale, { month: 'short' }).format(ts), day: new Date(ts).getDate() };
}

/** "Today 3:00 – 3:45 PM", "Tomorrow 9:00 AM", "Mon, Dec 14 6:00 PM – Tue, Dec 15 9:00 AM". */
export function formatEventTime(start: number, end: number | undefined, now: number, locale?: string): string {
  if (!isValidTime(start) || !isValidTime(now)) return NO_TIME;
  const head = `${dayLabel(start, now, locale)} ${formatClock(start, locale)}`;
  if (end === undefined || !isValidTime(end) || end <= start) return head;
  if (sameDay(start, end)) return `${head} – ${formatClock(end, locale)}`;
  return `${head} – ${dayLabel(end, now, locale)} ${formatClock(end, locale)}`;
}

/** "Starts in 12 min", "Started 5 min ago", "In 2 h", or null when it is far off. */
export function eventCountdown(start: number, end: number | undefined, now: number): string | null {
  if (end !== undefined && now >= start && now < end) return 'Happening now';
  const diff = start - now;
  if (diff > 0 && diff <= 90 * MINUTE) return `Starts in ${Math.max(1, Math.round(diff / MINUTE))} min`;
  if (diff > 0 && diff <= 12 * 60 * MINUTE) return `In ${formatSpan(diff)}`;
  return null;
}

/** "1 h 5 min", "12 min", "under a minute". */
export function formatSpan(ms: number): string {
  if (ms < MINUTE) return 'under a minute';
  const total = Math.round(ms / MINUTE);
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

export interface EtaText {
  /** "12 min", "Now" */
  big: string;
  /** "Arrives 7:42 PM" */
  small: string;
  /** The ETA has passed. */
  late: boolean;
}

export function formatEta(eta: number, now: number, locale?: string): EtaText {
  if (!isValidTime(eta) || !isValidTime(now)) return { big: NO_TIME, small: 'Arrival time unknown', late: false };
  const diff = eta - now;
  const clock = formatClock(eta, locale);
  if (diff <= MINUTE && diff > -2 * MINUTE) return { big: 'Now', small: `Due ${clock}`, late: false };
  if (diff <= -2 * MINUTE) return { big: clock, small: `Expected ${formatSpan(-diff)} ago`, late: true };
  const sameDayEta = sameDay(eta, now);
  return {
    big: formatSpan(diff),
    small: `Arrives ${sameDayEta ? '' : `${dayLabel(eta, now, locale)} `}${clock}`,
    late: false,
  };
}

/** Initials for an attendee avatar ("Ada Lovelace" → "AL", "ada@x.io" → "A"). */
export function initials(name: string): string {
  const clean = name.replace(/@.*$/, '').trim();
  const parts = clean.split(/[\s._-]+/).filter(Boolean);
  if (parts.length === 0) return '?';
  const first = parts[0]![0] ?? '';
  const last = parts.length > 1 ? (parts[parts.length - 1]![0] ?? '') : '';
  return (first + last).toUpperCase();
}

/** Host for display ("www.example.com/x" → "example.com"), or null for a non-URL. */
export function hostOf(href: string): string | null {
  try {
    return new URL(href).hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
}

/** A stable hue (0..359) for a string: avatar and placeholder tints. */
export function hueOf(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h) % 360;
}

/**
 * "spotify" → "Spotify", "home_assistant" → "Home assistant". A bundle id is named by its last
 * part: "dev.opentruffle.gmail" → "Gmail".
 */
export function appLabel(appId: string): string {
  const dot = appId.lastIndexOf('.');
  if (dot >= 0 && dot < appId.length - 1) return appLabel(appId.slice(dot + 1));
  const known: Record<string, string> = {
    gmail: 'Gmail',
    google: 'Google',
    gcal: 'Google Calendar',
    github: 'GitHub',
    homeassistant: 'Home Assistant',
    imap: 'Mail',
    caldav: 'Calendar',
    alphavantage: 'Markets',
    arxiv: 'arXiv',
    ubereats: 'Uber Eats',
  };
  const k = appId.toLowerCase();
  if (known[k]) return known[k];
  const words = appId.replace(/[_-]+/g, ' ').trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : appId;
}
