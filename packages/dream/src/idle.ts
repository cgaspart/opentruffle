import { type ActivitySource, type Clock, DREAM } from '@opentruffle/shared';

// ---------------------------------------------------------------------------
// Local time in the user's timezone (settings.timezone)
// ---------------------------------------------------------------------------

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      // An invalid zone in settings must not stop Dream; fall back to UTC.
      f = formatter('UTC');
    }
    formatters.set(tz, f);
  }
  return f;
}

export function localParts(ts: number, tz: string): LocalParts {
  const out: Record<string, number> = {};
  for (const p of formatter(tz).formatToParts(new Date(ts))) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return {
    year: out.year ?? 1970,
    month: out.month ?? 1,
    day: out.day ?? 1,
    hour: (out.hour ?? 0) % 24,
    minute: out.minute ?? 0,
  };
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Local calendar date `YYYY-MM-DD` of `ts` in `tz`. */
export function localDate(ts: number, tz: string): string {
  const p = localParts(ts, tz);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** Offset of `tz` from UTC at instant `ts`, in ms (positive east of Greenwich). */
export function tzOffsetMs(ts: number, tz: string): number {
  const p = localParts(ts, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return asUtc - Math.floor(ts / 60_000) * 60_000;
}

/** The instant of local wall-clock `date` + `HH:MM` in `tz` (DST gaps resolve forward). */
export function zonedTime(date: string, time: string, tz: string): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const [hh, mm] = time.split(':').map(Number) as [number, number];
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const off1 = tzOffsetMs(guess, tz);
  const t = guess - off1;
  const off2 = tzOffsetMs(t, tz);
  if (off2 === off1) return t;
  // Offsets differ around a transition: keep `guess - off2` when it really is that wall time
  // (an ambiguous fall-back hour); otherwise the time falls in a spring-forward gap and `t` is
  // the same instant expressed after the jump.
  const t2 = guess - off2;
  return tzOffsetMs(t2, tz) === off2 ? t2 : t;
}

export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

const minutesOf = (hhmm: string): number => {
  const [h, m] = hhmm.split(':').map(Number) as [number, number];
  return h * 60 + m;
};

export interface WindowOccurrence {
  /** Local date of the window's start: the dream's `night` key. */
  night: string;
  start: number;
  end: number;
}

/**
 * The Dream window occurrence containing `now` (if any) and the next one to start. Windows may
 * cross midnight (`23:00`–`05:00`); the night is the local date the window started on. A window
 * whose start equals its end lasts 24 hours.
 */
export function dreamWindow(
  now: number,
  window: readonly [string, string],
  tz: string,
): { current: WindowOccurrence | null; next: WindowOccurrence } {
  const [s, e] = window;
  const crosses = minutesOf(e) <= minutesOf(s);
  const today = localDate(now, tz);
  const occurrences: WindowOccurrence[] = [];
  for (const offset of [-1, 0, 1, 2]) {
    const night = addDays(today, offset);
    const start = zonedTime(night, s, tz);
    const end =
      minutesOf(e) === minutesOf(s) ? start + 24 * 3_600_000 : zonedTime(crosses ? addDays(night, 1) : night, e, tz);
    occurrences.push({ night, start, end });
  }
  const current = occurrences.find((o) => o.start <= now && now < o.end) ?? null;
  const next = occurrences.find((o) => o.start > now) ?? (occurrences.at(-1) as WindowOccurrence);
  return { current, next };
}

// ---------------------------------------------------------------------------
// Idle tracking (§4.7.1: no user message, PWA foreground ping or /v1 request for 45 minutes)
// ---------------------------------------------------------------------------

export interface IdleTracker {
  note(source: ActivitySource, at?: number): void;
  /** When the current idle stretch began (last activity, or boot when nothing happened since). */
  idleSince(): number;
  idleFor(now?: number): number;
  isIdle(now?: number): boolean;
  last(): { source: ActivitySource; at: number } | null;
}

export function createIdleTracker(clock: Clock, o: { idleMs?: number; bootAt?: number } = {}): IdleTracker {
  const idleMs = o.idleMs ?? DREAM.idleMs;
  // A restart counts as activity: never start a dream right after boot.
  const bootAt = o.bootAt ?? clock.now();
  let last: { source: ActivitySource; at: number } | null = null;
  const since = () => Math.max(bootAt, last?.at ?? 0);
  return {
    note(source, at) {
      const ts = at ?? clock.now();
      if (!last || ts >= last.at) last = { source, at: ts };
    },
    idleSince: since,
    idleFor: (now = clock.now()) => Math.max(0, now - since()),
    isIdle: (now = clock.now()) => now - since() >= idleMs,
    last: () => last,
  };
}
