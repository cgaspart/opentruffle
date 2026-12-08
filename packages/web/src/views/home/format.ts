import { calendarDaysBetween, formatClock as clockOf, hourOf, sameDay, zonedParts, zoneOption } from '../../lib/time';

/**
 * Display formatting for Home cards (tables, tiles, trackers, events).
 *
 * Card data comes from proactive runs, and the shared `Timestamp` is any non-negative integer, so
 * a well-typed value can still be outside what `Date` represents (past ±8.64e15 ms). `Intl` throws
 * a RangeError on those, which would take the card (and, unguarded, all of Home) down: every
 * time formatter here returns {@link NO_TIME} for such a value instead.
 *
 * Times and calendar days are shown in `timeZone`, the user's configured zone
 * (`settings.timezone`, see `useUserTimeZone`), or the browser's zone when it is not given.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 86_400_000;

/** Shown in place of a time that cannot be displayed. */
export const NO_TIME = '—';

/** True when `ts` is a time `Date` and `Intl` can display. */
export function isValidTime(ts: unknown): ts is number {
  return typeof ts === 'number' && Number.isFinite(new Date(ts).getTime());
}

/** "3:05 PM", or {@link NO_TIME}. */
export function formatClock(ts: number, locale?: string, timeZone?: string): string {
  return isValidTime(ts) ? clockOf(ts, locale, timeZone) : NO_TIME;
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
 * (`0.034` → `3.4%`), matching `Intl`'s percent style and the contract in shared/cards.ts
 * (`TableCardData`).
 */
export function formatCell(
  value: unknown,
  format: ColumnFormat | undefined,
  row?: Record<string, unknown>,
  locale?: string,
  timeZone?: string,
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
      return formatShortDate(n, locale, timeZone);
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

export function formatShortDate(ts: number, locale?: string, timeZone?: string): string {
  if (!isValidTime(ts)) return NO_TIME;
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', ...zoneOption(timeZone) }).format(ts);
}

/** Home's greeting for the hour of `now` on the user's wall clock. */
export function greeting(now: number, timeZone?: string): string {
  const h = hourOf(now, timeZone);
  if (h >= 5 && h < 12) return 'Good morning';
  if (h >= 12 && h < 17) return 'Good afternoon';
  if (h >= 17 && h < 22) return 'Good evening';
  return 'Hello';
}

/** Home's date line: "Tuesday, December 8". */
export function formatLongDate(now: number, locale?: string, timeZone?: string): string {
  return new Intl.DateTimeFormat(locale, {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    ...zoneOption(timeZone),
  }).format(now);
}

/** "Today", "Tomorrow", "Yesterday", "Friday" (later this week), else "Mon, Dec 14". */
export function dayLabel(ts: number, now: number, locale?: string, timeZone?: string): string {
  const days = calendarDaysBetween(now, ts, timeZone);
  if (days === 0) return 'Today';
  if (days === 1) return 'Tomorrow';
  if (days === -1) return 'Yesterday';
  if (days > 1 && days < 7)
    return new Intl.DateTimeFormat(locale, { weekday: 'long', ...zoneOption(timeZone) }).format(ts);
  const sameYear = zonedParts(ts, timeZone).year === zonedParts(now, timeZone).year;
  return new Intl.DateTimeFormat(locale, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
    ...zoneOption(timeZone),
  }).format(ts);
}

/** Month and day for a calendar tile ("DEC", 8), or null for a time that cannot be shown. */
export function calendarTile(ts: number, locale?: string, timeZone?: string): { month: string; day: number } | null {
  if (!isValidTime(ts)) return null;
  return {
    month: new Intl.DateTimeFormat(locale, { month: 'short', ...zoneOption(timeZone) }).format(ts),
    day: zonedParts(ts, timeZone).day,
  };
}

/** "Today 3:00 – 3:45 PM", "Tomorrow 9:00 AM", "Mon, Dec 14 6:00 PM – Tue, Dec 15 9:00 AM". */
export function formatEventTime(
  start: number,
  end: number | undefined,
  now: number,
  locale?: string,
  timeZone?: string,
): string {
  if (!isValidTime(start) || !isValidTime(now)) return NO_TIME;
  const head = `${dayLabel(start, now, locale, timeZone)} ${formatClock(start, locale, timeZone)}`;
  if (end === undefined || !isValidTime(end) || end <= start) return head;
  if (sameDay(start, end, timeZone)) return `${head} – ${formatClock(end, locale, timeZone)}`;
  return `${head} – ${dayLabel(end, now, locale, timeZone)} ${formatClock(end, locale, timeZone)}`;
}

/**
 * When a tracker step happened: the clock time today ("9:56 PM"), "Yesterday 9:56 PM" /
 * "Tomorrow 8:00 AM" next to today, else the date ("Nov 29").
 */
export function formatStepTime(ts: number, now: number, locale?: string, timeZone?: string): string {
  if (!isValidTime(ts) || !isValidTime(now)) return NO_TIME;
  const days = calendarDaysBetween(now, ts, timeZone);
  if (days === 0) return formatClock(ts, locale, timeZone);
  if (days === 1 || days === -1) return `${dayLabel(ts, now, locale, timeZone)} ${formatClock(ts, locale, timeZone)}`;
  return formatShortDate(ts, locale, timeZone);
}

/** "Starts in 12 min", "Started 5 min ago", "In 2 h", or null when it is far off. */
export function eventCountdown(start: number, end: number | undefined, now: number): string | null {
  if (end !== undefined && now >= start && now < end) return 'Happening now';
  const diff = start - now;
  if (diff > 0 && diff <= 90 * MINUTE) return `Starts in ${Math.max(1, Math.round(diff / MINUTE))} min`;
  if (diff > 0 && diff <= 12 * 60 * MINUTE) return `In ${formatSpan(diff)}`;
  return null;
}

/** "under a minute", "12 min", "1 h 5 min"; from a day on "1 day 3 h", and "4 days" past 36 hours. */
export function formatSpan(ms: number): string {
  if (ms < MINUTE) return 'under a minute';
  if (ms >= 36 * HOUR) return `${Math.round(ms / DAY)} days`;
  if (ms >= DAY - 30_000) {
    const h = Math.round((ms - DAY) / HOUR);
    return h <= 0 ? '1 day' : `1 day ${h} h`;
  }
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

export function formatEta(eta: number, now: number, locale?: string, timeZone?: string): EtaText {
  if (!isValidTime(eta) || !isValidTime(now)) return { big: NO_TIME, small: 'Arrival time unknown', late: false };
  const diff = eta - now;
  const clock = formatClock(eta, locale, timeZone);
  if (diff <= MINUTE && diff > -2 * MINUTE) return { big: 'Now', small: `Due ${clock}`, late: false };
  if (diff <= -2 * MINUTE) {
    // Overdue: the clock time it was due, with its day when that was not today.
    const due = sameDay(eta, now, timeZone) ? clock : formatStepTime(eta, now, locale, timeZone);
    return { big: due, small: `Expected ${formatSpan(-diff)} ago`, late: true };
  }
  const sameDayEta = sameDay(eta, now, timeZone);
  return {
    big: formatSpan(diff),
    small: `Arrives ${sameDayEta ? '' : `${dayLabel(eta, now, locale, timeZone)} `}${clock}`,
    late: false,
  };
}

/** Folded for comparison: no accents, punctuation or case, single spaces. */
function fold(s: string): string {
  return s
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .toLowerCase();
}

/** True when `text` already says `phrase` (ignoring case, accents and punctuation). */
export function alreadySays(text: string | null | undefined, phrase: string | null | undefined): boolean {
  if (!text || !phrase) return false;
  const p = fold(phrase);
  return p.length > 0 && ` ${fold(text)} `.includes(` ${p} `);
}

/** Argument names that hold an amount of money. */
const MONEY_KEY = /^(?:price|amount|total|subtotal|cost|fee|tip|charge|balance)$/;
/** A trailing currency unit in an argument name (`price_usd`). */
const CURRENCY_SUFFIX = /[_\s-](usd|eur|gbp|jpy|cad|aud|chf)$/i;

/**
 * An approval's arguments as labelled rows for its card: "price_usd: 6.5" → ["Price", "$6.50"],
 * "pickup_at: 8:30" → ["Pickup at", "8:30"]. Names lose their underscores and a currency
 * suffix and start with a capital; amounts are shown as money; nested values as JSON.
 */
export function approvalArgRows(args: unknown, limit = 6, locale?: string): [string, string][] {
  if (args === undefined || args === null) return [];
  if (typeof args !== 'object' || Array.isArray(args)) return [['Value', jsonText(args)]];
  return Object.entries(args as Record<string, unknown>)
    .slice(0, limit)
    .map(([key, v]) => {
      const unit = CURRENCY_SUFFIX.exec(key)?.[1]?.toUpperCase();
      const base = unit ? key.replace(CURRENCY_SUFFIX, '') : key;
      const words = base
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .replace(/[_-]+/g, ' ')
        .trim()
        .toLowerCase();
      const label = words ? words[0]!.toUpperCase() + words.slice(1) : key;
      const money = unit ?? (MONEY_KEY.test(words) ? 'USD' : undefined);
      let value: string;
      if (typeof v === 'number' && Number.isFinite(v) && money) {
        value = new Intl.NumberFormat(locale, { style: 'currency', currency: money }).format(v);
      } else if (typeof v === 'string') {
        value = v;
      } else if (typeof v === 'number' || typeof v === 'boolean') {
        value = typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v);
      } else {
        value = jsonText(v);
      }
      return [label, value];
    });
}

function jsonText(v: unknown, max = 300): string {
  let s: string | undefined;
  try {
    s = typeof v === 'string' ? v : JSON.stringify(v, null, 2);
  } catch {
    s = String(v);
  }
  s ??= String(v);
  return s.length > max ? `${s.slice(0, max)}\n…` : s;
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
