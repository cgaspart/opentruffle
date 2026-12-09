import ICAL from 'ical.js';
import type { CalAttendee, CalEvent, EventStatus, ResponseStatus } from './events.js';
import { isValidTimeZone, wallClock, zonedToMs } from './time.js';
import { vtimezoneText } from './vtimezone.js';

// ---------------------------------------------------------------------------
// iCalendar (RFC 5545) through ical.js 2.2.1: VEVENT → CalEvent with recurrence expansion and
// overridden instances, time-zone resolution (embedded VTIMEZONEs, else IANA names through
// Intl, else the fallback zone for floating times), and building/patching VEVENTs.
// ---------------------------------------------------------------------------

type Time = InstanceType<typeof ICAL.Time>;
type Component = InstanceType<typeof ICAL.Component>;

const PARTSTAT: Record<string, ResponseStatus> = {
  'NEEDS-ACTION': 'needs_action',
  ACCEPTED: 'accepted',
  DECLINED: 'declined',
  TENTATIVE: 'tentative',
  DELEGATED: 'delegated',
};
const TO_PARTSTAT: Record<ResponseStatus, string> = {
  needs_action: 'NEEDS-ACTION',
  accepted: 'ACCEPTED',
  declined: 'DECLINED',
  tentative: 'TENTATIVE',
  delegated: 'DELEGATED',
};

/** Epoch ms of an ical.js time. */
export function timeToMs(t: Time, fallbackTz: string): number {
  const zone = t.zone as { tzid?: string } | undefined;
  const tzid = zone?.tzid;
  if (tzid === 'UTC' || tzid === 'Z') return t.toUnixTime() * 1000;
  const wall = {
    year: t.year,
    month: t.month,
    day: t.day,
    hour: t.isDate ? 0 : t.hour,
    minute: t.isDate ? 0 : t.minute,
    second: t.isDate ? 0 : t.second,
  };
  if (tzid && tzid !== 'floating') {
    // A registered VTIMEZONE (or an IANA name we can resolve more reliably through Intl).
    return isValidTimeZone(tzid) ? zonedToMs(wall, tzid) : t.toUnixTime() * 1000;
  }
  const named = (t as unknown as { timezone?: string }).timezone;
  return zonedToMs(wall, isValidTimeZone(named) ? named : fallbackTz);
}

function zoneName(t: Time, fallbackTz: string): string {
  const tzid = (t.zone as { tzid?: string } | undefined)?.tzid;
  // UTC and floating times are shown in the calendar's/user's zone.
  if (isValidTimeZone(tzid) && tzid !== 'floating' && tzid !== 'UTC') return tzid;
  const named = (t as unknown as { timezone?: string }).timezone;
  return isValidTimeZone(named) && named !== 'UTC' ? named : fallbackTz;
}

const mailto = (v: unknown) =>
  String(v ?? '')
    .replace(/^mailto:/i, '')
    .trim();

const MAX_REGISTERED_TZIDS = 128;
const registeredTzids = new Set<string>();

/** Parse an iCalendar text, registering unknown time zones up to a bounded cap without overwriting existing ones (MD-6). */
export function parseCalendar(data: string): Component {
  const comp = new ICAL.Component(ICAL.parse(data));
  for (const vtz of comp.getAllSubcomponents('vtimezone')) {
    try {
      const tzid = String(vtz.getFirstPropertyValue('tzid') ?? '').trim();
      if (!tzid || tzid.length > 128 || tzid === 'UTC' || tzid === 'Z' || tzid === 'floating') continue;
      if (ICAL.TimezoneService.has(tzid)) continue;
      if (registeredTzids.size >= MAX_REGISTERED_TZIDS) {
        const oldest = registeredTzids.values().next().value;
        if (oldest !== undefined) {
          registeredTzids.delete(oldest);
          ICAL.TimezoneService.remove(oldest);
        }
      }
      ICAL.TimezoneService.register(vtz);
      registeredTzids.add(tzid);
    } catch {
      // malformed VTIMEZONE: times fall back to Intl/the default zone
    }
  }
  return comp;
}

export interface ObjectMeta {
  url: string;
  calendarId: string;
  calendarName: string;
  fallbackTz: string;
  /** The user's addresses, to find their own attendee entry. */
  self?: readonly string[];
}

function baseEvent(ev: InstanceType<typeof ICAL.Event>, meta: ObjectMeta) {
  const comp = ev.component;
  const self = new Set((meta.self ?? []).map((s) => s.toLowerCase()));
  const attendees: CalAttendee[] = [];
  let selfStatus: ResponseStatus | undefined;
  for (const p of comp.getAllProperties('attendee')) {
    const email = mailto(p.getFirstValue());
    if (!email) continue;
    if (String(p.getParameter('cutype') ?? '').toUpperCase() === 'ROOM') continue;
    const status = PARTSTAT[String(p.getParameter('partstat') ?? 'NEEDS-ACTION').toUpperCase()];
    const isSelf = self.has(email.toLowerCase());
    if (isSelf) selfStatus = status;
    const cn = p.getParameter('cn');
    attendees.push({
      email,
      ...(cn ? { name: String(cn) } : {}),
      ...(status ? { status } : {}),
      ...(isSelf ? { self: true } : {}),
      ...(String(p.getParameter('role') ?? '').toUpperCase() === 'OPT-PARTICIPANT' ? { optional: true } : {}),
    });
  }
  const orgProp = comp.getFirstProperty('organizer');
  const orgEmail = orgProp ? mailto(orgProp.getFirstValue()) : '';
  const orgName = orgProp?.getParameter('cn');
  const statusRaw = String(comp.getFirstPropertyValue('status') ?? '').toUpperCase();
  const status: EventStatus =
    statusRaw === 'CANCELLED' ? 'cancelled' : statusRaw === 'TENTATIVE' ? 'tentative' : 'confirmed';
  const modified = (comp.getFirstPropertyValue('last-modified') ??
    comp.getFirstPropertyValue('dtstamp')) as Time | null;
  const created = comp.getFirstPropertyValue('created') as Time | null;
  const conf = comp.getFirstPropertyValue('conference') ?? comp.getFirstPropertyValue('url');
  return {
    title: ev.summary ?? '',
    ...(ev.location ? { location: ev.location } : {}),
    ...(ev.description ? { description: ev.description } : {}),
    status,
    ...(orgEmail ? { organizer: { address: orgEmail, ...(orgName ? { name: String(orgName) } : {}) } } : {}),
    attendees,
    ...(selfStatus && !(orgEmail && self.has(orgEmail.toLowerCase())) ? { selfStatus } : {}),
    ...(modified && typeof modified === 'object' && 'toUnixTime' in modified && Number.isFinite(modified.toUnixTime())
      ? { updated: modified.toUnixTime() * 1000 }
      : {}),
    ...(created && typeof created === 'object' && 'toUnixTime' in created && Number.isFinite(created.toUnixTime())
      ? { created: created.toUnixTime() * 1000 }
      : {}),
    ...(typeof conf === 'string' && /^https?:\/\//.test(conf) ? { conferenceUrl: conf } : {}),
  };
}

function span(start: Time, end: Time | null, fallbackTz: string) {
  const s = timeToMs(start, fallbackTz);
  let e = end ? timeToMs(end, fallbackTz) : Number.NaN;
  if (!Number.isFinite(e) || e < s) e = start.isDate ? s + 86_400_000 : s;
  return { start: s, end: e, allDay: start.isDate, timeZone: zoneName(start, fallbackTz) };
}

interface UidGroup {
  master?: Component;
  exceptions: Component[];
}

/** The VEVENTs of an object by UID: the series master (or single event) and overridden instances. */
function groupByUid(cal: Component, fallbackUid: string): Map<string, UidGroup> {
  const byUid = new Map<string, UidGroup>();
  for (const v of cal.getAllSubcomponents('vevent')) {
    const uid = String(v.getFirstPropertyValue('uid') ?? fallbackUid);
    const g = byUid.get(uid) ?? { exceptions: [] };
    if (v.hasProperty('recurrence-id')) g.exceptions.push(v);
    else g.master = v;
    byUid.set(uid, g);
  }
  return byUid;
}

function identity(meta: ObjectMeta, uid: string, multi: boolean) {
  return {
    keyBase: multi ? `${meta.calendarId}|${meta.url}|${uid}` : `${meta.calendarId}|${meta.url}`,
    common: { id: meta.url, uid, calendarId: meta.calendarId, calendarName: meta.calendarName, url: meta.url },
  };
}

const MAX_OCCURRENCES = 20_000;

/**
 * The occurrence of a series whose original start (RECURRENCE-ID) is `instanceMs`, walking the
 * series only up to that point.
 */
function findOccurrence(master: InstanceType<typeof ICAL.Event>, instanceMs: number, fallbackTz: string) {
  const it = master.iterator();
  for (let i = 0, next = it.next(); next && i < MAX_OCCURRENCES; i++, next = it.next()) {
    const t = timeToMs(next, fallbackTz);
    if (t === instanceMs) return next.clone();
    if (t > instanceMs) break;
  }
  return undefined;
}

/**
 * One event of a calendar object without expanding its series: the series master itself (its own
 * DTSTART/DTEND, `recurring` when it has a rule), or with `instance` (an ISO RECURRENCE-ID from
 * `eventsOfObject`) that single occurrence, overrides applied.
 */
export function objectEvent(data: string, meta: ObjectMeta, instance?: string): CalEvent | undefined {
  const byUid = groupByUid(parseCalendar(data), meta.url);
  const multi = byUid.size > 1;
  const want = instance === undefined ? undefined : Date.parse(instance);
  for (const [uid, g] of byUid) {
    const { keyBase, common } = identity(meta, uid, multi);
    if (want === undefined) {
      const comp = g.master ?? g.exceptions[0];
      if (!comp) continue;
      const ev = new ICAL.Event(comp);
      return {
        ...common,
        ...baseEvent(ev, meta),
        ...span(ev.startDate, ev.endDate, meta.fallbackTz),
        recurring: ev.isRecurring() || ev.isRecurrenceException(),
        key: keyBase,
      };
    }
    if (!Number.isFinite(want)) return undefined;
    const iso = new Date(want).toISOString();
    for (const x of g.exceptions) {
      const ev = new ICAL.Event(x);
      if (timeToMs(ev.recurrenceId, meta.fallbackTz) !== want) continue;
      return {
        ...common,
        ...baseEvent(ev, meta),
        ...span(ev.startDate, ev.endDate, meta.fallbackTz),
        recurring: true,
        key: `${keyBase}|${iso}`,
        instance: iso,
      };
    }
    if (!g.master) continue;
    const master = new ICAL.Event(g.master);
    if (!master.isRecurring()) continue;
    const hit = findOccurrence(master, want, meta.fallbackTz);
    if (!hit) continue;
    const d = master.getOccurrenceDetails(hit);
    return {
      ...common,
      ...baseEvent(d.item, meta),
      ...span(d.startDate, d.endDate, meta.fallbackTz),
      recurring: true,
      key: `${keyBase}|${iso}`,
      instance: iso,
    };
  }
  return undefined;
}

/**
 * Events of one calendar object that overlap `[from, to)`. Recurring series are expanded
 * (overridden instances applied); each occurrence gets its own key.
 */
export function eventsOfObject(
  data: string,
  meta: ObjectMeta,
  from: number,
  to: number,
  o: { maxOccurrences?: number } = {},
): CalEvent[] {
  const byUid = groupByUid(parseCalendar(data), meta.url);
  const multi = byUid.size > 1;
  const out: CalEvent[] = [];
  for (const [uid, g] of byUid) {
    const { keyBase, common } = identity(meta, uid, multi);
    const push = (
      ev: Omit<CalEvent, 'key' | 'id' | 'uid' | 'calendarId' | 'calendarName' | 'url'>,
      instance?: string,
    ) => {
      if (ev.end > from && ev.start < to)
        out.push({
          ...common,
          ...ev,
          key: instance ? `${keyBase}|${instance}` : keyBase,
          ...(instance ? { instance } : {}),
        });
    };
    if (g.master) {
      const master = new ICAL.Event(g.master);
      for (const x of g.exceptions) master.relateException(x);
      if (master.isRecurring()) {
        const it = master.iterator();
        const max = o.maxOccurrences ?? MAX_OCCURRENCES;
        for (let i = 0, next = it.next(); next && i < max; i++, next = it.next()) {
          const d = master.getOccurrenceDetails(next);
          const t = span(d.startDate, d.endDate, meta.fallbackTz);
          const ridMs = timeToMs(d.recurrenceId, meta.fallbackTz);
          if (!Number.isFinite(ridMs) || !Number.isFinite(t.start) || !Number.isFinite(t.end)) continue;
          const rid = new Date(ridMs).toISOString();
          if (t.start >= to && ridMs >= to) break;
          push({ ...baseEvent(d.item, meta), ...t, recurring: true }, rid);
        }
        continue;
      }
      const single = span(master.startDate, master.endDate, meta.fallbackTz);
      if (Number.isFinite(single.start) && Number.isFinite(single.end)) {
        push({ ...baseEvent(master, meta), ...single, recurring: false });
      }
      continue;
    }
    // Only overridden instances (the series lives elsewhere): each stands on its own.
    for (const x of g.exceptions) {
      const ev = new ICAL.Event(x);
      const ridMs = timeToMs(ev.recurrenceId, meta.fallbackTz);
      const t = span(ev.startDate, ev.endDate, meta.fallbackTz);
      if (!Number.isFinite(ridMs) || !Number.isFinite(t.start) || !Number.isFinite(t.end)) continue;
      const rid = new Date(ridMs).toISOString();
      push({ ...baseEvent(ev, meta), ...t, recurring: true }, rid);
    }
  }
  return out;
}

// --- building and patching ----------------------------------------------------------------------

export interface NewEvent {
  uid: string;
  title: string;
  start: number;
  end: number;
  allDay: boolean;
  timeZone: string;
  location?: string | undefined;
  description?: string | undefined;
  attendees?: string[] | undefined;
  organizer?: string | undefined;
  now: number;
}

const isUtcZone = (tz: string) => tz === 'UTC' || tz === 'Etc/UTC' || tz === 'Etc/GMT' || tz === 'GMT';

/**
 * A DTSTART/DTEND property for `ms`: a DATE for all-day events (the local day in `tz`), a UTC
 * DATE-TIME for UTC, otherwise the wall-clock time in `tz` with `TZID=<tz>` (RFC 5545 §3.3.5
 * form 3), so recurring series keep their local time across daylight-saving changes.
 */
function timeProperty(name: string, ms: number, allDay: boolean, tz: string) {
  const p = new ICAL.Property(name);
  if (allDay) {
    const w = wallClock(ms, tz);
    p.setValue(ICAL.Time.fromData({ year: w.year, month: w.month, day: w.day, isDate: true }));
    return p;
  }
  if (isUtcZone(tz)) {
    p.setValue(ICAL.Time.fromJSDate(new Date(ms), true));
    return p;
  }
  const w = wallClock(ms, tz);
  p.setValue(
    ICAL.Time.fromData({
      year: w.year,
      month: w.month,
      day: w.day,
      hour: w.hour,
      minute: w.minute,
      second: w.second,
      isDate: false,
    }),
  );
  p.setParameter('tzid', tz);
  return p;
}

/** Add a VTIMEZONE for `tz` unless the calendar already defines one. */
function ensureTimezone(cal: Component, tz: string, fromMs: number) {
  if (isUtcZone(tz)) return;
  const have = cal.getAllSubcomponents('vtimezone').some((z) => String(z.getFirstPropertyValue('tzid')) === tz);
  if (have) return;
  const text = vtimezoneText(tz, fromMs);
  if (text)
    cal.addSubcomponent(
      new ICAL.Component(ICAL.parse(`BEGIN:VCALENDAR\r\n${text}END:VCALENDAR`)).getFirstSubcomponent('vtimezone')!,
    );
}

/** Replace DTSTART/DTEND (dropping DURATION and any stale TZID/VALUE parameters). */
function setTimes(cal: Component, v: Component, start: number, end: number, allDay: boolean, tz: string) {
  v.removeAllProperties('dtstart');
  v.removeAllProperties('dtend');
  v.removeAllProperties('duration');
  v.addProperty(timeProperty('dtstart', start, allDay, tz));
  v.addProperty(timeProperty('dtend', end, allDay, tz));
  if (!allDay) ensureTimezone(cal, tz, start);
}

function addAttendee(v: Component, email: string) {
  const p = new ICAL.Property('attendee');
  p.setValue(`mailto:${email}`);
  p.setParameter('partstat', 'NEEDS-ACTION');
  p.setParameter('role', 'REQ-PARTICIPANT');
  p.setParameter('rsvp', 'TRUE');
  v.addProperty(p);
}

const stamp = (ms: number) => ICAL.Time.fromJSDate(new Date(ms), true);

/** A VCALENDAR with one VEVENT (times in the event's zone with a VTIMEZONE, all-day events as dates). */
export function buildEvent(e: NewEvent): string {
  const cal = new ICAL.Component(['vcalendar', [], []]);
  cal.updatePropertyWithValue('prodid', '-//opentruffle//connectors//EN');
  cal.updatePropertyWithValue('version', '2.0');
  cal.updatePropertyWithValue('calscale', 'GREGORIAN');
  const v = new ICAL.Component('vevent');
  v.updatePropertyWithValue('uid', e.uid);
  v.updatePropertyWithValue('dtstamp', stamp(e.now));
  v.updatePropertyWithValue('created', stamp(e.now));
  v.updatePropertyWithValue('last-modified', stamp(e.now));
  v.updatePropertyWithValue('summary', e.title);
  setTimes(cal, v, e.start, e.end, e.allDay, e.timeZone);
  if (e.location) v.updatePropertyWithValue('location', e.location);
  if (e.description) v.updatePropertyWithValue('description', e.description);
  v.updatePropertyWithValue('sequence', 0);
  if (e.attendees?.length) {
    if (e.organizer) v.updatePropertyWithValue('organizer', `mailto:${e.organizer}`);
    for (const a of e.attendees) addAttendee(v, a);
  }
  cal.addSubcomponent(v);
  return cal.toString();
}

export interface EventPatch {
  title?: string | undefined;
  times?: { start: number; end: number; allDay: boolean; timeZone: string } | undefined;
  location?: string | undefined;
  description?: string | undefined;
  addAttendees?: string[] | undefined;
  removeAttendees?: string[] | undefined;
  /** Set the PARTSTAT of these attendee addresses (RSVP). */
  respond?: { emails: readonly string[]; status: ResponseStatus } | undefined;
  /**
   * Change only this occurrence of a recurring series (ISO RECURRENCE-ID from `eventsOfObject`):
   * the patch goes to its override VEVENT, which is created from the master when missing.
   */
  instance?: string | undefined;
  /** Zone for floating times when matching `instance` (default UTC). */
  fallbackTz?: string | undefined;
  now: number;
}

/** Properties of a series master that an overridden instance does not carry over. */
const SERIES_ONLY = new Set(['rrule', 'rdate', 'exdate', 'exrule', 'dtstart', 'dtend', 'recurrence-id']);

const cloneProperty = (p: InstanceType<typeof ICAL.Property>) =>
  new ICAL.Property(JSON.parse(JSON.stringify(p.toJSON())) as unknown[]);

/**
 * The override VEVENT (RECURRENCE-ID) of one occurrence of the series `masterComp`, creating it
 * from the master's properties and the occurrence's own times when the object has none yet.
 */
function overrideFor(cal: Component, masterComp: Component, instanceMs: number, fallbackTz: string): Component {
  for (const x of cal.getAllSubcomponents('vevent')) {
    const rid = x.getFirstPropertyValue('recurrence-id') as Time | null;
    if (rid && timeToMs(rid, fallbackTz) === instanceMs) return x;
  }
  const master = new ICAL.Event(masterComp);
  const hit = master.isRecurring() ? findOccurrence(master, instanceMs, fallbackTz) : undefined;
  if (!hit) throw new Error('no such occurrence');
  const d = master.getOccurrenceDetails(hit);
  const o = new ICAL.Component('vevent');
  for (const p of masterComp.getAllProperties()) if (!SERIES_ONLY.has(p.name)) o.addProperty(cloneProperty(p));
  // RECURRENCE-ID, DTSTART and DTEND take the master DTSTART's form (its TZID, or UTC/floating):
  // ical.js computes the occurrence's end in the start's zone.
  const tzid = masterComp.getFirstProperty('dtstart')?.getParameter('tzid');
  const timed = (name: string, value: Time) => {
    const prop = new ICAL.Property(name);
    prop.setValue(value);
    if (tzid && !value.isDate) prop.setParameter('tzid', String(tzid));
    return prop;
  };
  o.addProperty(timed('recurrence-id', hit));
  o.addProperty(timed('dtstart', d.startDate));
  if (masterComp.hasProperty('dtend') || !masterComp.hasProperty('duration')) o.addProperty(timed('dtend', d.endDate));
  cal.addSubcomponent(o);
  return o;
}

/** Apply a patch to the series master (or the only VEVENT) of an object, or to one occurrence. */
export function patchEvent(data: string, p: EventPatch): string {
  const cal = parseCalendar(data);
  const vevents = cal.getAllSubcomponents('vevent');
  const master = vevents.find((x) => !x.hasProperty('recurrence-id')) ?? vevents[0];
  if (!master) throw new Error('the calendar object has no event');
  let v = master;
  if (p.instance !== undefined) {
    const ms = Date.parse(p.instance);
    if (Number.isNaN(ms)) throw new Error('instance must be the ISO time from list_events');
    if (master.hasProperty('recurrence-id')) {
      // Only overridden instances are stored here: patch the matching one.
      const hit = vevents.find((x) => {
        const rid = x.getFirstPropertyValue('recurrence-id') as Time | null;
        return rid && timeToMs(rid, p.fallbackTz ?? 'UTC') === ms;
      });
      if (!hit) throw new Error('no such occurrence');
      v = hit;
    } else {
      v = overrideFor(cal, master, ms, p.fallbackTz ?? 'UTC');
    }
  }
  if (p.title !== undefined) v.updatePropertyWithValue('summary', p.title);
  const text = (name: string, val: string | undefined) => {
    if (val === undefined) return;
    if (val === '') v.removeAllProperties(name);
    else v.updatePropertyWithValue(name, val);
  };
  text('location', p.location);
  text('description', p.description);
  if (p.times) setTimes(cal, v, p.times.start, p.times.end, p.times.allDay, p.times.timeZone);
  if (p.removeAttendees?.length) {
    const drop = new Set(p.removeAttendees.map((x) => x.toLowerCase()));
    for (const a of v.getAllProperties('attendee'))
      if (drop.has(mailto(a.getFirstValue()).toLowerCase())) v.removeProperty(a);
  }
  if (p.addAttendees?.length) {
    const have = new Set(v.getAllProperties('attendee').map((a) => mailto(a.getFirstValue()).toLowerCase()));
    for (const a of p.addAttendees) if (!have.has(a.toLowerCase())) addAttendee(v, a);
  }
  if (p.respond) {
    const mine = new Set(p.respond.emails.map((x) => x.toLowerCase()));
    let found = false;
    for (const x of cal.getAllSubcomponents('vevent')) {
      for (const a of x.getAllProperties('attendee')) {
        if (!mine.has(mailto(a.getFirstValue()).toLowerCase())) continue;
        a.setParameter('partstat', TO_PARTSTAT[p.respond.status]);
        found = true;
      }
    }
    if (!found) throw new Error('you are not an attendee of this event');
  }
  const seq = Number(v.getFirstPropertyValue('sequence') ?? 0);
  if (p.times || p.title !== undefined || p.location !== undefined)
    v.updatePropertyWithValue('sequence', (Number.isFinite(seq) ? seq : 0) + 1);
  v.updatePropertyWithValue('dtstamp', stamp(p.now));
  v.updatePropertyWithValue('last-modified', stamp(p.now));
  return cal.toString();
}

/** Remove one occurrence of a recurring series (EXDATE in the series' own zone). */
export function excludeOccurrence(data: string, instanceIso: string, now: number, fallbackTz = 'UTC'): string {
  const cal = parseCalendar(data);
  const vevents = cal.getAllSubcomponents('vevent');
  const masterComp = vevents.find((x) => !x.hasProperty('recurrence-id'));
  if (!masterComp) throw new Error('the calendar object has no series');
  const ms = Date.parse(instanceIso);
  for (const x of vevents) {
    const rid = x.getFirstPropertyValue('recurrence-id') as Time | null;
    if (rid && timeToMs(rid, fallbackTz) === ms) cal.removeSubcomponent(x);
  }
  const hit = findOccurrence(new ICAL.Event(masterComp), ms, fallbackTz);
  if (!hit) throw new Error('no such occurrence');
  const prop = masterComp.addPropertyWithValue('exdate', hit);
  const tzid = masterComp.getFirstProperty('dtstart')?.getParameter('tzid');
  if (tzid && !hit.isDate) prop.setParameter('tzid', String(tzid));
  masterComp.updatePropertyWithValue('dtstamp', stamp(now));
  return cal.toString();
}
