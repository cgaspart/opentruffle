/**
 * The last persisted event seq this device has applied, kept across page loads so a cold start
 * (the PWA opened from a push, a reload) resumes the stream with `Last-Event-ID` and the box
 * replays what was missed from its `events` table (§3.4 Events). In particular this brings back
 * `approval.created`, the only source of an approval's tool, arguments and reviewer verdict.
 *
 * Old cursors are not used: replaying days of events costs more than refetching, and anything
 * that matters past that age is already in the REST snapshots. The cursor is dropped on sign-out
 * and on 401 (a factory reset also resets the seq space, and it signs every device out).
 */

const KEY = 'ot.events.cursor';
export const CURSOR_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const WRITE_EVERY_MS = 1000;

interface Saved {
  seq: number;
  at: number;
}

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function loadCursor(now: number = Date.now()): number | undefined {
  try {
    const raw = storage()?.getItem(KEY);
    if (!raw) return undefined;
    const v = JSON.parse(raw) as Partial<Saved>;
    if (typeof v.seq !== 'number' || !Number.isInteger(v.seq) || v.seq < 0 || typeof v.at !== 'number') {
      return undefined;
    }
    if (now - v.at > CURSOR_MAX_AGE_MS || v.at > now + 60_000) return undefined;
    return v.seq;
  } catch {
    return undefined;
  }
}

export function clearCursor(): void {
  try {
    storage()?.removeItem(KEY);
  } catch {
    // blocked storage: nothing to clear
  }
}

function write(seq: number, now: number): void {
  try {
    storage()?.setItem(KEY, JSON.stringify({ seq, at: now } satisfies Saved));
  } catch {
    // quota or blocked storage: resuming is an optimisation
  }
}

/** Throttled writer: at most one write per second, plus an explicit `flush()` (page hide). */
export function createCursorWriter(now: () => number = Date.now) {
  let pending: number | null = null;
  let lastWrite = 0;
  return {
    note(seq: number): void {
      pending = seq;
      const t = now();
      if (t - lastWrite >= WRITE_EVERY_MS) {
        write(seq, t);
        lastWrite = t;
        pending = null;
      }
    },
    flush(): void {
      if (pending === null) return;
      write(pending, now());
      lastWrite = now();
      pending = null;
    },
    reset(): void {
      pending = null;
      clearCursor();
    },
  };
}
