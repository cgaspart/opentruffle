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

export function formatClock(ts: number, locale?: string): string {
  return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(ts);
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
