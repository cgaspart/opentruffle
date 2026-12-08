import { addDays, isoLocal, startOfDay, wallClock, zonedToMs } from './time.js';

// ---------------------------------------------------------------------------
// Free-slot search over busy intervals (find_free_time for Google Calendar and CalDAV).
// ---------------------------------------------------------------------------

export interface Interval {
  start: number;
  end: number;
}

/** Sort and merge overlapping or touching intervals. */
export function mergeIntervals(list: readonly Interval[]): Interval[] {
  const sorted = [...list].filter((i) => i.end > i.start).sort((a, b) => a.start - b.start);
  const out: Interval[] = [];
  for (const i of sorted) {
    const last = out.at(-1);
    if (last && i.start <= last.end) last.end = Math.max(last.end, i.end);
    else out.push({ ...i });
  }
  return out;
}

export interface FreeSlotQuery {
  start: number;
  end: number;
  durationMs: number;
  busy: readonly Interval[];
  timeZone: string;
  /** Working hours `["09:00","18:00"]`; omitted → whole days. */
  workingHours?: readonly [string, string] | undefined;
  /** Skip Saturdays and Sundays (default false). */
  weekdaysOnly?: boolean | undefined;
  /** At most this many slots (default 10). */
  max?: number;
  /** Round slot starts up to this many minutes (default 15). */
  granularityMin?: number;
}

const hm = (s: string) => {
  const [h, m] = s.split(':').map(Number);
  return { hour: h ?? 0, minute: m ?? 0 };
};

/** Free windows of at least `durationMs` between `start` and `end`, within working hours. */
export function freeSlots(q: FreeSlotQuery): Interval[] {
  const busy = mergeIntervals(q.busy);
  const max = q.max ?? 10;
  const gran = (q.granularityMin ?? 15) * 60_000;
  // Candidate windows: each local day clipped to working hours.
  const windows: Interval[] = [];
  let day = startOfDay(q.start, q.timeZone);
  for (let guard = 0; day < q.end && guard < 400; guard++) {
    const w = wallClock(day, q.timeZone);
    const dow = new Date(Date.UTC(w.year, w.month - 1, w.day)).getUTCDay();
    if (!(q.weekdaysOnly && (dow === 0 || dow === 6))) {
      let ws = day;
      let we = addDays(day, 1, q.timeZone);
      if (q.workingHours) {
        const a = hm(q.workingHours[0]);
        const b = hm(q.workingHours[1]);
        ws = zonedToMs({ ...w, hour: a.hour, minute: a.minute, second: 0 }, q.timeZone);
        we = zonedToMs({ ...w, hour: b.hour, minute: b.minute, second: 0 }, q.timeZone);
      }
      ws = Math.max(ws, q.start);
      we = Math.min(we, q.end);
      if (we > ws) windows.push({ start: ws, end: we });
    }
    day = addDays(day, 1, q.timeZone);
  }
  const out: Interval[] = [];
  for (const win of windows) {
    let cursor = win.start;
    const roundUp = (t: number) => Math.ceil(t / gran) * gran;
    for (const b of busy) {
      if (b.end <= cursor) continue;
      if (b.start >= win.end) break;
      const s = roundUp(cursor);
      if (b.start - s >= q.durationMs) out.push({ start: s, end: b.start });
      cursor = Math.max(cursor, b.end);
      if (out.length >= max) return out;
    }
    const s = roundUp(cursor);
    if (win.end - s >= q.durationMs) out.push({ start: s, end: win.end });
    if (out.length >= max) return out;
  }
  return out;
}

export const slotText = (s: Interval, tz: string) => `${isoLocal(s.start, tz)} → ${isoLocal(s.end, tz)}`;
