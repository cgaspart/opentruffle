/**
 * Quiet hours (§3.5 notify policy): pushes wait until the window ends unless they are urgent.
 * The window may wrap midnight (23:00–07:30).
 */

export function minutesOf(hhmm: string): number | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** Is local time `minute` (0–1439) inside [start, end)? */
export function inWindow(minute: number, start: string, end: string): boolean {
  const s = minutesOf(start);
  const e = minutesOf(end);
  if (s === null || e === null || s === e) return false;
  return s < e ? minute >= s && minute < e : minute >= s || minute < e;
}

export function isQuietNow(q: { enabled: boolean; start: string; end: string }, now: Date = new Date()): boolean {
  return q.enabled && inWindow(now.getHours() * 60 + now.getMinutes(), q.start, q.end);
}

/** Length of the window in minutes (wrapping midnight). */
export function windowLength(start: string, end: string): number | null {
  const s = minutesOf(start);
  const e = minutesOf(end);
  if (s === null || e === null) return null;
  return (e - s + 1440) % 1440;
}

export function formatHours(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (m === 0) return `${h} h`;
  if (h === 0) return `${m} min`;
  return `${h} h ${m} min`;
}

/** A plain-words check for quiet hours and the Dream window ("8 h 30 min, overnight"). */
export function describeWindow(start: string, end: string): string | null {
  const len = windowLength(start, end);
  if (len === null || len === 0) return null;
  const s = minutesOf(start)!;
  const wraps = s + len > 1440;
  return `${formatHours(len)}${wraps ? ', overnight' : ''}`;
}
