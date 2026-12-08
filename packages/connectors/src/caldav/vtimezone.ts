import { tzOffsetMs } from './time.js';

// ---------------------------------------------------------------------------
// VTIMEZONE (RFC 5545 §3.6.5) for an IANA zone, derived from Intl (no tz database dependency).
// Events written with `TZID=<zone>` need a matching VTIMEZONE in the same object; this builds one
// whose observances follow the zone's daylight-saving rules: a yearly RRULE when the transitions of
// the base year repeat on the same weekday rule for the following years, otherwise explicit RDATEs.
// ---------------------------------------------------------------------------

const DAY = 86_400_000;
const MIN = 60_000;
/** Years after the base year that a yearly rule must reproduce exactly. */
const VERIFY_YEARS = 12;
/** Years covered by explicit RDATEs when the zone follows no stable yearly rule. */
const RDATE_YEARS = 30;
const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

interface Transition {
  /** First instant (epoch ms) with the new offset. */
  at: number;
  /** Offsets in minutes east of UTC before and after. */
  from: number;
  to: number;
}

const offsetMin = (ms: number, tz: string) => Math.round(tzOffsetMs(ms, tz) / MIN);

/** Offset transitions of `tz` in `[from, to)` (minute precision; at most one per day). */
export function transitions(tz: string, from: number, to: number): Transition[] {
  const out: Transition[] = [];
  let t = from;
  let off = offsetMin(t, tz);
  while (t < to) {
    const n = Math.min(t + DAY, to);
    const o = offsetMin(n, tz);
    if (o !== off) {
      let lo = t;
      let hi = n;
      while (hi - lo > MIN) {
        const mid = lo + Math.floor((hi - lo) / (2 * MIN)) * MIN;
        if (offsetMin(mid, tz) === off) lo = mid;
        else hi = mid;
      }
      out.push({ at: hi, from: off, to: offsetMin(hi, tz) });
      off = offsetMin(hi, tz);
    }
    t = n;
  }
  return out;
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

function utcOffset(min: number): string {
  const a = Math.abs(min);
  return `${min < 0 ? '-' : '+'}${pad(Math.floor(a / 60))}${pad(a % 60)}`;
}

/** Wall-clock fields of a transition in the offset in force before it (the RFC 5545 convention). */
function localBefore(t: Transition) {
  const d = new Date(t.at + t.from * MIN);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    weekday: d.getUTCDay(),
  };
}

const localStamp = (t: Transition) => {
  const l = localBefore(t);
  return `${pad(l.year, 4)}${pad(l.month)}${pad(l.day)}T${pad(l.hour)}${pad(l.minute)}00`;
};

const daysInMonth = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();

interface Rule {
  month: number;
  weekday: number;
  /** 1..4 for the nth weekday of the month, -1 for the last one. */
  nth: number;
  hour: number;
  minute: number;
}

function ruleOf(t: Transition): Rule {
  const l = localBefore(t);
  const last = l.day + 7 > daysInMonth(l.year, l.month);
  return {
    month: l.month,
    weekday: l.weekday,
    nth: last ? -1 : Math.ceil(l.day / 7),
    hour: l.hour,
    minute: l.minute,
  };
}

/** The day of the month on which `r` falls in `year`. */
function ruleDay(r: Rule, year: number): number {
  const dim = daysInMonth(year, r.month);
  if (r.nth < 0) {
    const lastDow = new Date(Date.UTC(year, r.month - 1, dim)).getUTCDay();
    return dim - ((lastDow - r.weekday + 7) % 7);
  }
  const firstDow = new Date(Date.UTC(year, r.month - 1, 1)).getUTCDay();
  return 1 + ((r.weekday - firstDow + 7) % 7) + (r.nth - 1) * 7;
}

/** Does `tz` switch from `t.from` to `t.to` exactly as `r` predicts in `year`? */
function ruleHolds(r: Rule, t: Transition, year: number, tz: string): boolean {
  const day = ruleDay(r, year);
  if (day < 1 || day > daysInMonth(year, r.month)) return false;
  const at = Date.UTC(year, r.month - 1, day, r.hour, r.minute) - t.from * MIN;
  return offsetMin(at - MIN, tz) === t.from && offsetMin(at, tz) === t.to;
}

const kindOf = (t: Transition) => (t.to > t.from ? 'DAYLIGHT' : 'STANDARD');

function observance(t: Transition, extra: string[]): string[] {
  const kind = kindOf(t);
  return [
    `BEGIN:${kind}`,
    `DTSTART:${localStamp(t)}`,
    `TZOFFSETFROM:${utcOffset(t.from)}`,
    `TZOFFSETTO:${utcOffset(t.to)}`,
    ...extra,
    `END:${kind}`,
  ];
}

const yearStart = (year: number) => Date.UTC(year, 0, 1);

/**
 * A VTIMEZONE component (iCalendar text, CRLF line ends) for the IANA zone `tz`, valid from the
 * year before `fromMs` onwards. Returns undefined for UTC.
 */
export function vtimezoneText(tz: string, fromMs: number): string | undefined {
  if (tz === 'UTC' || tz === 'Etc/UTC' || tz === 'Etc/GMT' || tz === 'GMT') return undefined;
  const base = new Date(fromMs).getUTCFullYear() - 1;
  const lines = ['BEGIN:VTIMEZONE', `TZID:${tz}`];
  const firstYears = transitions(tz, yearStart(base), yearStart(base + 3));
  if (!firstYears.length) {
    // A fixed offset (now and for the next years).
    const off = offsetMin(yearStart(base), tz);
    lines.push(
      'BEGIN:STANDARD',
      'DTSTART:19700101T000000',
      `TZOFFSETFROM:${utcOffset(off)}`,
      `TZOFFSETTO:${utcOffset(off)}`,
      'END:STANDARD',
    );
  } else {
    const baseYear = transitions(tz, yearStart(base), yearStart(base + 1));
    const rules = baseYear.map((t) => ({ t, r: ruleOf(t) }));
    const yearly =
      baseYear.length > 0 &&
      rules.every(({ t, r }) => {
        for (let y = base + 1; y <= base + VERIFY_YEARS; y++) if (!ruleHolds(r, t, y, tz)) return false;
        return true;
      }) &&
      // No transitions beyond the rule's ones in the verified years.
      transitions(tz, yearStart(base + 1), yearStart(base + 3)).length === 2 * baseYear.length;
    if (yearly) {
      for (const { t, r } of rules) {
        const byday = `${r.nth}${WEEKDAYS[r.weekday]}`;
        lines.push(...observance(t, [`RRULE:FREQ=YEARLY;BYMONTH=${r.month};BYDAY=${byday}`]));
      }
    } else {
      // No stable rule: list every transition explicitly, grouped by offset change.
      const all = transitions(tz, yearStart(base), yearStart(base + RDATE_YEARS));
      const groups = new Map<string, Transition[]>();
      for (const t of all) {
        const k = `${t.from}|${t.to}`;
        const g = groups.get(k) ?? [];
        g.push(t);
        groups.set(k, g);
      }
      // The first onset is repeated as an RDATE: some readers (ical.js among them) only use the
      // RDATEs of an observance that has any.
      for (const g of groups.values())
        lines.push(
          ...observance(
            g[0]!,
            g.map((t) => `RDATE:${localStamp(t)}`),
          ),
        );
    }
  }
  lines.push('END:VTIMEZONE');
  return `${lines.join('\r\n')}\r\n`;
}
