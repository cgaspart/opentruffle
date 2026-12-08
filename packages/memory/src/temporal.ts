/**
 * Leg 4 of TEMPR recall (§4.6): explicit and relative time expressions in a query become a time
 * window (`from`/`to`), a point in time (`as_of`) and a "historical" flag. Day boundaries follow
 * the user's timezone (settings.timezone).
 */

const DAY = 86_400_000;

export interface TemporalQuery {
  from?: number;
  to?: number;
  asOf?: number;
  /** The query asks about the past: include superseded rows overlapping the window. */
  historical: boolean;
  /** The time expressions found (for logs and tests). */
  matched: string[];
  /** The query with the time expressions removed (for the lexical leg). */
  stripped: string;
}

interface Parts {
  y: number;
  m: number;
  d: number;
  /** 0 = Sunday. */
  wd: number;
}

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];
const MONTH_RE =
  'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
/** Months that are also common words or first names. */
const NAME_LIKE_MONTHS = new Set(['may', 'mar', 'march', 'april', 'june', 'july', 'august']);
/** Three-letter abbreviations that are not common words on their own. */
const SHORT_MONTHS = new Set(['jan', 'feb', 'apr', 'aug', 'sep', 'oct', 'nov', 'dec']);
const NUMBER_WORDS: Record<string, number> = {
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  couple: 2,
  few: 3,
};
const NUM_RE = `(\\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|couple of|few)`;
const UNIT_MS: Record<string, number> = { day: DAY, week: 7 * DAY, month: 30 * DAY, year: 365 * DAY };

const HISTORICAL_CUES =
  /\b(used to|previously|formerly|originally|back then|at the time|in the past|history|historical|changed?|changes|earlier|former|prior|(?<!how )old|before|until|anymore|any more|no longer)\b/;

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
      hourCycle: 'h23',
    });
    formatters.set(tz, f);
  }
  return f;
}

function validTz(tz: string): string {
  try {
    formatter(tz);
    return tz;
  } catch {
    return 'UTC';
  }
}

/** Offset (ms) of `tz` at instant `ts`: local wall time minus UTC. */
export function tzOffset(ts: number, tz: string): number {
  const parts = formatter(tz).formatToParts(new Date(ts));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  return asUtc - Math.floor(ts / 1000) * 1000;
}

/** Calendar date of instant `ts` in `tz`. */
export function zonedParts(ts: number, tz: string): Parts {
  const local = new Date(ts + tzOffset(ts, tz));
  return { y: local.getUTCFullYear(), m: local.getUTCMonth() + 1, d: local.getUTCDate(), wd: local.getUTCDay() };
}

/** UTC instant of local midnight starting calendar day y-m-d in `tz` (month/day may overflow). */
export function zonedMidnight(y: number, m: number, d: number, tz: string): number {
  const guess = Date.UTC(y, m - 1, d);
  let ts = guess - tzOffset(guess, tz);
  // Re-check across DST transitions.
  const off2 = tzOffset(ts, tz);
  ts = guess - off2;
  return ts;
}

const startOfDay = (ts: number, tz: string): number => {
  const p = zonedParts(ts, tz);
  return zonedMidnight(p.y, p.m, p.d, tz);
};
const addDays = (p: Parts, n: number, tz: string): number => zonedMidnight(p.y, p.m, p.d + n, tz);

function monthIndex(token: string): number {
  const t = token.toLowerCase().slice(0, 3);
  return MONTHS.findIndex((m) => m.startsWith(t));
}

function parseCount(s: string): number {
  const k = s.toLowerCase().replace(/ of$/, '');
  if (/^\d+$/.test(k)) return Number(k);
  return NUMBER_WORDS[k] ?? 1;
}

interface Bound {
  from?: number;
  to?: number;
  asOf?: number;
}

/** Apply an "as of / before / after / since / until" prefix to a [start, end) span. */
function applyPrefix(prefix: string | undefined, start: number, end: number): Bound {
  switch ((prefix ?? '').trim()) {
    case 'as of':
      return { asOf: end - 1 };
    case 'before':
    case 'until':
    case 'till':
    case 'by':
      return { to: start - 1 };
    case 'after':
      return { from: end };
    case 'since':
      return { from: start };
    // "photos from last week", "emails from 2024": `from` names the span itself.
    default:
      return { from: start, to: end - 1 };
  }
}

/**
 * Parse time expressions in `query` relative to `now`. Supported: ISO dates (2026-12-03),
 * today/yesterday, this/last/past week|month|year, last/past N days|weeks|months|years,
 * N days|weeks|months|years ago, (last) <weekday>, last weekend, <month> [year], in <year>,
 * each optionally prefixed by as of / before / after / since / until; plus historical cues
 * ("used to", "previously", "changed", …).
 */
export function parseTemporal(query: string, now: number, timezone = 'UTC'): TemporalQuery {
  const tz = validTz(timezone);
  const q = query.toLowerCase();
  // Offsets in `q` map onto `query` (for case checks) unless lower-casing changed the length.
  const sameLength = q.length === query.length;
  const today = zonedParts(now, tz);
  const startToday = startOfDay(now, tz);
  const bounds: Bound[] = [];
  const matched: string[] = [];
  const spans: [number, number][] = [];
  const PREFIX = '(?:(as of|before|after|since|until|till|from|by)\\s+)?';

  const take = (re: RegExp, fn: (m: RegExpExecArray) => Bound | null) => {
    for (const m of q.matchAll(new RegExp(re.source, 'g'))) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      if (spans.some(([a, b]) => start < b && end > a)) continue;
      const b = fn(m as RegExpExecArray);
      if (!b) continue;
      bounds.push(b);
      matched.push(m[0].trim());
      spans.push([start, end]);
    }
  };

  // ISO dates.
  take(new RegExp(`${PREFIX}\\b(\\d{4})-(\\d{1,2})-(\\d{1,2})\\b`), (m) => {
    const y = Number(m[2]);
    const mo = Number(m[3]);
    const d = Number(m[4]);
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    const s = zonedMidnight(y, mo, d, tz);
    return applyPrefix(m[1], s, zonedMidnight(y, mo, d + 1, tz));
  });
  // N units ago.
  take(new RegExp(`${PREFIX}\\b${NUM_RE}\\s+(day|week|month|year)s?\\s+ago\\b`), (m) => {
    const n = parseCount(m[2]!);
    const unit = m[3]!;
    const center = now - n * UNIT_MS[unit]!;
    if (unit === 'day') {
      const s = startOfDay(center, tz);
      return applyPrefix(m[1], s, s + DAY);
    }
    const half = UNIT_MS[unit]! / 2;
    return applyPrefix(m[1], startOfDay(center - half, tz), startOfDay(center + half, tz) + DAY);
  });
  // last/past N units.
  take(new RegExp(`\\b(?:last|past|previous|recent)\\s+${NUM_RE}\\s+(day|week|month|year)s?\\b`), (m) => {
    const n = parseCount(m[1]!);
    return { from: startOfDay(now - n * UNIT_MS[m[2]!]!, tz), to: now };
  });
  // today / yesterday.
  take(new RegExp(`${PREFIX}\\b(today|yesterday|tonight|this morning|this evening)\\b`), (m) => {
    const s = m[2] === 'yesterday' ? addDays(today, -1, tz) : startToday;
    return applyPrefix(m[1], s, m[2] === 'yesterday' ? startToday : now + 1);
  });
  // last weekend.
  take(/\b(?:last|this past)\s+weekend\b/, () => {
    // Most recent Saturday strictly before today (or today if it is Sunday → yesterday).
    const back = today.wd === 6 ? 7 : today.wd + 1;
    const sat = addDays(today, -back, tz);
    return { from: sat, to: sat + 2 * DAY - 1 };
  });
  // this/last/past week|month|year.
  take(new RegExp(`${PREFIX}\\b(this|last|past|previous)\\s+(week|month|year)\\b`), (m) => {
    const which = m[2]!;
    const unit = m[3]!;
    if (which === 'past') return applyPrefix(m[1], startOfDay(now - UNIT_MS[unit]!, tz), now + 1);
    let start: number;
    let end: number;
    if (unit === 'week') {
      const mondayOffset = (today.wd + 6) % 7;
      const thisMonday = addDays(today, -mondayOffset, tz);
      start = which === 'this' ? thisMonday : addDays(today, -mondayOffset - 7, tz);
      end = which === 'this' ? now + 1 : thisMonday;
    } else if (unit === 'month') {
      const first = zonedMidnight(today.y, today.m, 1, tz);
      start = which === 'this' ? first : zonedMidnight(today.y, today.m - 1, 1, tz);
      end = which === 'this' ? now + 1 : first;
    } else {
      const first = zonedMidnight(today.y, 1, 1, tz);
      start = which === 'this' ? first : zonedMidnight(today.y - 1, 1, 1, tz);
      end = which === 'this' ? now + 1 : first;
    }
    return applyPrefix(m[1], start, end);
  });
  // <month> [day] [year]. Months that are also common words or first names ("may", "march",
  // "april", "june", "july", "august") need a preposition, a day or a year, and are never a
  // date when a capitalised word follows ("from April Jones").
  take(
    new RegExp(
      `(?:\\b(as of|before|after|since|until|from|in|during|early|late|mid|of|by|last|on)\\s+)?\\b(${MONTH_RE})\\b\\.?(?:\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b)?(?:,?\\s+(\\d{4}))?`,
    ),
    (m) => {
      const day = m[3] ? Number(m[3]) : undefined;
      // "on" only dates a day ("on April 3"); "work on May …" is not a month.
      const prep = m[1] === 'on' && day === undefined ? undefined : m[1];
      const word = m[2]!;
      const year = m[4] ? Number(m[4]) : undefined;
      if (NAME_LIKE_MONTHS.has(word)) {
        if (!prep && !year && day === undefined) return null;
        // The original casing: a capitalised word right after the month is a surname.
        if (day === undefined && year === undefined && sameLength) {
          const at = (m.index ?? 0) + m[0].length;
          if (/^\s+\p{Lu}/u.test(query.slice(at))) return null;
        }
      }
      if (word.length === 3 && !prep && !year && day === undefined && !SHORT_MONTHS.has(word)) return null;
      const mi = monthIndex(word);
      if (mi < 0) return null;
      let y = year ?? today.y;
      if (day !== undefined) {
        if (day < 1 || day > 31) return null;
        const s = zonedMidnight(y, mi + 1, day, tz);
        if (year === undefined && s > now) y -= 1;
        const ds = zonedMidnight(y, mi + 1, day, tz);
        const p =
          prep && ['in', 'during', 'early', 'late', 'mid', 'of', 'last', 'on'].includes(prep) ? undefined : prep;
        return applyPrefix(p, ds, zonedMidnight(y, mi + 1, day + 1, tz));
      }
      if (year === undefined && (mi + 1 > today.m || prep === 'last')) y -= 1;
      const s = zonedMidnight(y, mi + 1, 1, tz);
      const e = zonedMidnight(y, mi + 2, 1, tz);
      const p = prep && ['in', 'during', 'early', 'late', 'mid', 'of', 'last'].includes(prep) ? undefined : prep;
      return applyPrefix(p, s, e);
    },
  );
  // in <year>.
  take(/\b(?:(as of|before|after|since|until|in|during|from|by)\s+)((?:19|20)\d{2})\b/, (m) => {
    const y = Number(m[2]);
    const p = m[1] === 'in' || m[1] === 'during' ? undefined : m[1];
    return applyPrefix(p, zonedMidnight(y, 1, 1, tz), zonedMidnight(y + 1, 1, 1, tz));
  });
  // (on|last) <weekday>: the most recent such day (today counts unless "last").
  take(new RegExp(`${PREFIX}\\b(?:(on|last)\\s+)?(${WEEKDAYS.join('|')})\\b`), (m) => {
    const wd = WEEKDAYS.indexOf(m[3]!);
    let back = (today.wd - wd + 7) % 7;
    if (m[2] === 'last' && back === 0) back = 7;
    const s = addDays(today, -back, tz);
    return applyPrefix(m[1], s, s + DAY);
  });

  const out: TemporalQuery = { historical: false, matched, stripped: query };
  for (const b of bounds) {
    if (b.asOf !== undefined) out.asOf = out.asOf === undefined ? b.asOf : Math.min(out.asOf, b.asOf);
    if (b.from !== undefined) out.from = out.from === undefined ? b.from : Math.max(out.from, b.from);
    if (b.to !== undefined) out.to = out.to === undefined ? b.to : Math.min(out.to, b.to);
  }
  if (out.from !== undefined && out.to !== undefined && out.from > out.to) {
    // Contradictory bounds: keep the most specific (narrowest) single expression instead.
    const spansOnly = bounds.filter((b) => b.from !== undefined && b.to !== undefined);
    const narrow = spansOnly.sort((a, b) => a.to! - a.from! - (b.to! - b.from!))[0];
    out.from = narrow?.from;
    out.to = narrow?.to;
    if (out.from === undefined) delete out.from;
    if (out.to === undefined) delete out.to;
  }
  const cue = HISTORICAL_CUES.test(q);
  out.historical =
    cue || (out.to !== undefined && out.to < startToday) || (out.asOf !== undefined && out.asOf < now - 60_000);
  if (spans.length) {
    let s = '';
    let last = 0;
    for (const [a, b] of [...spans].sort((x, y) => x[0] - y[0])) {
      s += `${query.slice(last, a)} `;
      last = b;
    }
    s += query.slice(last);
    out.stripped = s.replace(/\s+/g, ' ').trim();
  }
  return out;
}
