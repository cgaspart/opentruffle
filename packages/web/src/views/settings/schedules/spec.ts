import type {
  Schedule,
  ScheduleAction,
  ScheduleCreate,
  ScheduleOwner,
  ScheduleRunStatus,
  ScheduleSpec,
  ScheduleUpdate,
  Weekday,
} from '@opentruffle/shared';
import { calendarDaysBetween, formatClock, safeZone, zonedParts, zonedTime } from '../../../lib/time';

/**
 * The schedule builder's model (Settings → Schedules, §1.5 A3/A19). A `ScheduleDraft` is what the
 * editor form holds; it converts to and from the contract's `ScheduleSpec` / `ScheduleAction`
 * and describes any schedule in plain words for the list.
 */

export const WEEKDAYS: readonly Weekday[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
export const WEEKDAY_SHORT: Record<Weekday, string> = {
  mon: 'Mon',
  tue: 'Tue',
  wed: 'Wed',
  thu: 'Thu',
  fri: 'Fri',
  sat: 'Sat',
  sun: 'Sun',
};
const WORKDAYS: readonly Weekday[] = ['mon', 'tue', 'wed', 'thu', 'fri'];
const WEEKEND: readonly Weekday[] = ['sat', 'sun'];

export type EveryUnit = 's' | 'm' | 'h' | 'd';
export const EVERY_UNITS: readonly { unit: EveryUnit; label: string }[] = [
  { unit: 's', label: 'seconds' },
  { unit: 'm', label: 'minutes' },
  { unit: 'h', label: 'hours' },
  { unit: 'd', label: 'days' },
];

export type DraftKind = 'interval' | 'times' | 'once' | 'cron' | 'always';

export interface ScheduleDraft {
  name: string;
  enabled: boolean;
  kind: DraftKind;
  everyValue: number;
  everyUnit: EveryUnit;
  windowOn: boolean;
  windowStart: string;
  windowEnd: string;
  /** Allowed days; all seven (or none) means every day. */
  days: Weekday[];
  runTimes: string[];
  /** `YYYY-MM-DDTHH:MM` wall-clock time in `timeZone` (an `<input type="datetime-local">` value). */
  onceAt: string;
  /** The box's zone that `onceAt` is written in (Settings.timezone); undefined is the device's. */
  timeZone?: string;
  cron: string;
  restartBackoff: string;
  /** What runs: an assistant prompt, or (for app/system schedules) the action left as it was. */
  actionKind: 'prompt' | 'keep';
  prompt: string;
  threadId: number | null;
  /** Non-prompt actions are not edited here; they are carried through unchanged. */
  keptAction: ScheduleAction | null;
  gateTool: string;
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DURATION_RE = /^(\d+)(ms|s|m|h|d)$/;

export function parseDuration(s: string): { value: number; unit: EveryUnit } | null {
  const m = DURATION_RE.exec(s.trim());
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2]!;
  if (unit === 'ms') return { value: Math.max(1, Math.round(n / 1000)), unit: 's' };
  return { value: n, unit: unit as EveryUnit };
}

export function formatEvery(value: number, unit: EveryUnit): string {
  return `${value}${unit}`;
}

const UNIT_WORDS: Record<EveryUnit, [string, string]> = {
  s: ['second', 'seconds'],
  m: ['minute', 'minutes'],
  h: ['hour', 'hours'],
  d: ['day', 'days'],
};

export function describeEvery(every: string): string {
  const d = parseDuration(every);
  if (!d) return `every ${every}`;
  const [one, many] = UNIT_WORDS[d.unit];
  return d.value === 1 ? `every ${one}` : `every ${d.value} ${many}`;
}

/** Normalise a day list into week order without duplicates. */
export function sortDays(days: readonly Weekday[]): Weekday[] {
  const set = new Set(days);
  return WEEKDAYS.filter((d) => set.has(d));
}

export function describeDays(allowed?: readonly Weekday[], forbidden?: readonly Weekday[]): string {
  let days = allowed && allowed.length > 0 ? sortDays(allowed) : [...WEEKDAYS];
  if (forbidden?.length) days = days.filter((d) => !forbidden.includes(d));
  if (days.length === 7) return 'every day';
  if (days.length === 0) return 'never';
  const same = (a: readonly Weekday[]) => a.length === days.length && a.every((d) => days.includes(d));
  if (same(WORKDAYS)) return 'on weekdays';
  if (same(WEEKEND)) return 'on weekends';
  return `on ${days.map((d) => WEEKDAY_SHORT[d]).join(', ')}`;
}

function joinWords(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/**
 * "Every 15 minutes, 08:00–22:00, on weekdays" and friends. `HH:MM` times are box-local as
 * written; a one-off's instant is shown in the box's `timeZone` to match them.
 */
export function describeSpec(spec: ScheduleSpec, locale?: string, timeZone?: string): string {
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  switch (spec.kind) {
    case 'interval': {
      const parts = [cap(describeEvery(spec.every))];
      if (spec.daily_window) parts.push(`${spec.daily_window[0]}–${spec.daily_window[1]}`);
      const days = describeDays(spec.allowed_days, spec.forbidden_days);
      if (days !== 'every day') parts.push(days);
      return parts.join(', ');
    }
    case 'times': {
      const times = [...spec.run_times].sort();
      const days = describeDays(spec.allowed_days, spec.forbidden_days);
      return `At ${joinWords(times)} ${days}`;
    }
    case 'once':
      return `Once, ${new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone: safeZone(timeZone) }).format(spec.at)}`;
    case 'cron': {
      const days = describeDays(spec.allowed_days, spec.forbidden_days);
      return `Cron ${spec.expr}${days !== 'every day' ? `, ${days}` : ''}`;
    }
    case 'always':
      return 'Always running';
  }
}

export function describeAction(action: ScheduleAction): string {
  switch (action.type) {
    case 'prompt':
      return action.prompt;
    case 'app_cycle':
      return 'Runs the app’s background cycle';
    case 'tool':
      return `Runs the tool ${action.tool}`;
    case 'job':
      return `System job ${action.job}`;
  }
}

/** Epoch ms → `YYYY-MM-DDTHH:MM` wall-clock time in `timeZone` (the device's zone when omitted). */
export function toLocalInput(ts: number, timeZone?: string): string {
  const p = zonedParts(ts, timeZone);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}

/** `YYYY-MM-DDTHH:MM` (wall clock in `timeZone`) → epoch ms, or null if it does not parse. */
export function fromLocalInput(s: string, timeZone?: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(s);
  if (!m) return null;
  const ts = zonedTime(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), timeZone);
  return Number.isNaN(ts) ? null : ts;
}

export function emptyDraft(now: number = Date.now(), timeZone?: string): ScheduleDraft {
  const inAnHour = Math.ceil((now + 3_600_000) / 3_600_000) * 3_600_000;
  return {
    name: '',
    enabled: true,
    kind: 'times',
    everyValue: 1,
    everyUnit: 'h',
    windowOn: false,
    windowStart: '08:00',
    windowEnd: '22:00',
    days: [...WEEKDAYS],
    runTimes: ['09:00'],
    onceAt: toLocalInput(inAnHour, timeZone),
    ...(safeZone(timeZone) ? { timeZone: safeZone(timeZone) } : {}),
    cron: '0 9 * * 1-5',
    restartBackoff: '30s',
    actionKind: 'prompt',
    prompt: '',
    threadId: null,
    keptAction: null,
    gateTool: '',
  };
}

export function draftFromSchedule(s: Schedule, now: number = Date.now(), timeZone?: string): ScheduleDraft {
  const d = emptyDraft(now, timeZone);
  d.name = s.name;
  d.enabled = s.enabled;
  d.gateTool = s.gate_tool ?? '';
  const spec = s.spec;
  d.kind = spec.kind;
  if (spec.kind === 'interval') {
    const every = parseDuration(spec.every);
    if (every) {
      d.everyValue = every.value;
      d.everyUnit = every.unit;
    }
    if (spec.daily_window) {
      d.windowOn = true;
      [d.windowStart, d.windowEnd] = spec.daily_window;
    }
  }
  if (spec.kind === 'times') d.runTimes = [...spec.run_times].sort();
  if (spec.kind === 'once') d.onceAt = toLocalInput(spec.at, d.timeZone);
  if (spec.kind === 'cron') d.cron = spec.expr;
  if (spec.kind === 'always' && spec.restart_backoff) d.restartBackoff = spec.restart_backoff;
  if (spec.kind === 'interval' || spec.kind === 'times' || spec.kind === 'cron') {
    let days = spec.allowed_days?.length ? sortDays(spec.allowed_days) : [...WEEKDAYS];
    if (spec.forbidden_days?.length) days = days.filter((x) => !spec.forbidden_days!.includes(x));
    d.days = days;
  }
  if (s.action.type === 'prompt') {
    d.actionKind = 'prompt';
    d.prompt = s.action.prompt;
    d.threadId = s.action.thread_id ?? null;
  } else {
    d.actionKind = 'keep';
    d.keptAction = s.action;
  }
  return d;
}

export type DraftErrors = Partial<
  Record<'name' | 'every' | 'window' | 'days' | 'runTimes' | 'onceAt' | 'cron' | 'prompt', string>
>;

/** Five or six whitespace-separated fields of cron syntax characters. */
export function looksLikeCron(expr: string): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length < 5 || fields.length > 6) return false;
  return fields.every((f) => /^[\d*/,\-?LW#A-Za-z]+$/.test(f));
}

export function validateDraft(d: ScheduleDraft, now: number = Date.now()): DraftErrors {
  const e: DraftErrors = {};
  if (!d.name.trim()) e.name = 'Give the schedule a name.';
  const daysMatter = d.kind === 'interval' || d.kind === 'times' || d.kind === 'cron';
  if (daysMatter && d.days.length === 0) e.days = 'Pick at least one day.';
  if (d.kind === 'interval') {
    if (!Number.isInteger(d.everyValue) || d.everyValue < 1) e.every = 'Use a whole number of at least 1.';
    if (d.windowOn) {
      if (!TIME_RE.test(d.windowStart) || !TIME_RE.test(d.windowEnd)) e.window = 'Use times like 08:00.';
      else if (d.windowStart === d.windowEnd) e.window = 'The window needs a start and an end that differ.';
    }
  }
  if (d.kind === 'times') {
    if (d.runTimes.length === 0) e.runTimes = 'Add at least one time.';
    else if (!d.runTimes.every((t) => TIME_RE.test(t))) e.runTimes = 'Use times like 09:00.';
  }
  if (d.kind === 'once') {
    const at = fromLocalInput(d.onceAt, d.timeZone);
    if (at === null) e.onceAt = 'Pick a date and time.';
    else if (at <= now) e.onceAt = 'Pick a time in the future.';
  }
  if (d.kind === 'cron' && !looksLikeCron(d.cron)) e.cron = 'Use five cron fields, such as 0 9 * * 1-5.';
  if (d.actionKind === 'prompt' && !d.prompt.trim()) e.prompt = 'Say what the assistant should do.';
  return e;
}

function dayFilter(days: readonly Weekday[]): { allowed_days?: Weekday[] } {
  const sorted = sortDays(days);
  return sorted.length === 7 ? {} : { allowed_days: sorted };
}

export function specFromDraft(d: ScheduleDraft): ScheduleSpec {
  switch (d.kind) {
    case 'interval':
      return {
        kind: 'interval',
        every: formatEvery(d.everyValue, d.everyUnit),
        ...(d.windowOn ? { daily_window: [d.windowStart, d.windowEnd] as [string, string] } : {}),
        ...dayFilter(d.days),
      };
    case 'times':
      return { kind: 'times', run_times: [...new Set(d.runTimes)].sort(), ...dayFilter(d.days) };
    case 'once':
      return { kind: 'once', at: fromLocalInput(d.onceAt, d.timeZone) ?? Date.now() };
    case 'cron':
      return { kind: 'cron', expr: d.cron.trim().replace(/\s+/g, ' '), ...dayFilter(d.days) };
    case 'always':
      return { kind: 'always', ...(d.restartBackoff ? { restart_backoff: d.restartBackoff } : {}) };
  }
}

export function actionFromDraft(d: ScheduleDraft): ScheduleAction {
  if (d.actionKind === 'keep' && d.keptAction) return d.keptAction;
  return { type: 'prompt', prompt: d.prompt.trim(), ...(d.threadId !== null ? { thread_id: d.threadId } : {}) };
}

export function createBody(d: ScheduleDraft): ScheduleCreate {
  return {
    name: d.name.trim(),
    spec: specFromDraft(d),
    action: actionFromDraft(d),
    gate_tool: d.gateTool.trim() || null,
    enabled: d.enabled,
  };
}

export function updateBody(d: ScheduleDraft): ScheduleUpdate {
  return createBody(d) as ScheduleUpdate;
}

// --- list: sort and filter -------------------------------------------------------------------

export type ScheduleSort = 'next' | 'name' | 'last';
export type ScheduleFilter = { q: string; owner: ScheduleOwner | 'all'; state: 'all' | 'enabled' | 'paused' };

export function filterSchedules(list: readonly Schedule[], f: ScheduleFilter): Schedule[] {
  const q = f.q.trim().toLowerCase();
  return list.filter((s) => {
    if (f.owner !== 'all' && s.owner !== f.owner) return false;
    if (f.state === 'enabled' && !s.enabled) return false;
    if (f.state === 'paused' && s.enabled) return false;
    if (!q) return true;
    const hay = `${s.name} ${describeAction(s.action)} ${s.app_id ?? ''}`.toLowerCase();
    return hay.includes(q);
  });
}

export function sortSchedules(list: readonly Schedule[], by: ScheduleSort): Schedule[] {
  const out = [...list];
  const name = (a: Schedule, b: Schedule) => a.name.localeCompare(b.name);
  if (by === 'name') return out.sort(name);
  if (by === 'last') return out.sort((a, b) => (b.last_run_at ?? -1) - (a.last_run_at ?? -1) || name(a, b));
  // Next run: soonest first; paused and unscheduled last.
  const key = (s: Schedule) => (s.enabled && s.next_run_at !== null ? s.next_run_at : Number.POSITIVE_INFINITY);
  return out.sort((a, b) => key(a) - key(b) || name(a, b));
}

// --- display -----------------------------------------------------------------------------------

/**
 * "Today 9:00 AM", "Tomorrow 7:30 AM", "Yesterday 6:10 PM", "Mon, Dec 8 8:00 AM". Pass the box's
 * `timeZone` (Settings.timezone): schedules run in it, so "At 00:30 every day" must read 12:30 AM
 * even on a device set to another zone.
 */
export function formatWhen(ts: number, now: number = Date.now(), locale?: string, timeZone?: string): string {
  const zone = safeZone(timeZone);
  const clock = formatClock(ts, locale, zone);
  const days = calendarDaysBetween(now, ts, zone);
  if (days === 0) return `Today ${clock}`;
  if (days === 1) return `Tomorrow ${clock}`;
  if (days === -1) return `Yesterday ${clock}`;
  const sameYear = zonedParts(ts, zone).year === zonedParts(now, zone).year;
  const date = new Intl.DateTimeFormat(locale, {
    ...(Math.abs(days) < 7 ? { weekday: 'short' as const } : {}),
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' as const }),
    timeZone: zone,
  }).format(ts);
  return `${date} ${clock}`;
}

export const RUN_STATUS_LABEL: Record<ScheduleRunStatus, string> = {
  ok: 'Ran fine',
  error: 'Failed',
  skipped_gate: 'Skipped: nothing to do',
  skipped_window: 'Skipped: outside its hours',
  coalesced: 'Merged with a later run',
  running: 'Running',
};

export const OWNER_LABEL: Record<ScheduleOwner, string> = { user: 'Yours', app: 'App', system: 'System' };
