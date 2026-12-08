import ICAL from 'ical.js';
import type { CalAttendee, CalEvent, EventStatus, ResponseStatus } from './events.js';
import { isValidTimeZone, zonedToMs } from './time.js';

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

/** Parse an iCalendar text, registering its time zones. */
export function parseCalendar(data: string): Component {
  const comp = new ICAL.Component(ICAL.parse(data));
  for (const vtz of comp.getAllSubcomponents('vtimezone')) {
    try {
      ICAL.TimezoneService.register(vtz);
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
  const conf = comp.getFirstPropertyValue('conference') ?? comp.getFirstPropertyValue('url');
  return {
    title: ev.summary ?? '',
    ...(ev.location ? { location: ev.location } : {}),
    ...(ev.description ? { description: ev.description } : {}),
    status,
    ...(orgEmail ? { organizer: { address: orgEmail, ...(orgName ? { name: String(orgName) } : {}) } } : {}),
    attendees,
    ...(selfStatus && !(orgEmail && self.has(orgEmail.toLowerCase())) ? { selfStatus } : {}),
    ...(modified && typeof modified === 'object' && 'toUnixTime' in modified
      ? { updated: modified.toUnixTime() * 1000 }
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
  const comp = parseCalendar(data);
  const vevents = comp.getAllSubcomponents('vevent');
  const byUid = new Map<string, { master?: Component; exceptions: Component[] }>();
  for (const v of vevents) {
    const uid = String(v.getFirstPropertyValue('uid') ?? meta.url);
    const g = byUid.get(uid) ?? { exceptions: [] };
    if (v.hasProperty('recurrence-id')) g.exceptions.push(v);
    else g.master = v;
    byUid.set(uid, g);
  }
  const multi = byUid.size > 1;
  const out: CalEvent[] = [];
  for (const [uid, g] of byUid) {
    const keyBase = multi ? `${meta.calendarId}|${meta.url}|${uid}` : `${meta.calendarId}|${meta.url}`;
    const common = { id: meta.url, uid, calendarId: meta.calendarId, calendarName: meta.calendarName, url: meta.url };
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
        const max = o.maxOccurrences ?? 20_000;
        for (let i = 0, next = it.next(); next && i < max; i++, next = it.next()) {
          const d = master.getOccurrenceDetails(next);
          const t = span(d.startDate, d.endDate, meta.fallbackTz);
          const rid = new Date(timeToMs(d.recurrenceId, meta.fallbackTz)).toISOString();
          if (t.start >= to && timeToMs(d.recurrenceId, meta.fallbackTz) >= to) break;
          push({ ...baseEvent(d.item, meta), ...t, recurring: true }, rid);
        }
        continue;
      }
      push({
        ...baseEvent(master, meta),
        ...span(master.startDate, master.endDate, meta.fallbackTz),
        recurring: false,
      });
      continue;
    }
    // Only overridden instances (the series lives elsewhere): each stands on its own.
    for (const x of g.exceptions) {
      const ev = new ICAL.Event(x);
      const rid = new Date(timeToMs(ev.recurrenceId, meta.fallbackTz)).toISOString();
      push({ ...baseEvent(ev, meta), ...span(ev.startDate, ev.endDate, meta.fallbackTz), recurring: true }, rid);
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

function icalTime(ms: number, allDay: boolean, tz: string): Time {
  if (allDay) {
    const d = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(ms));
    return ICAL.Time.fromDateString(d);
  }
  return ICAL.Time.fromJSDate(new Date(ms), true);
}

function setTimes(v: Component, start: number, end: number, allDay: boolean, tz: string) {
  v.removeAllProperties('duration');
  v.updatePropertyWithValue('dtstart', icalTime(start, allDay, tz));
  v.updatePropertyWithValue('dtend', icalTime(end, allDay, tz));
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

/** A VCALENDAR with one VEVENT (times in UTC, all-day events as dates). */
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
  setTimes(v, e.start, e.end, e.allDay, e.timeZone);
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
  now: number;
}

/** Apply a patch to the series master (or the only VEVENT) of an object. */
export function patchEvent(data: string, p: EventPatch): string {
  const cal = parseCalendar(data);
  const vevents = cal.getAllSubcomponents('vevent');
  const v = vevents.find((x) => !x.hasProperty('recurrence-id')) ?? vevents[0];
  if (!v) throw new Error('the calendar object has no event');
  if (p.title !== undefined) v.updatePropertyWithValue('summary', p.title);
  const text = (name: string, val: string | undefined) => {
    if (val === undefined) return;
    if (val === '') v.removeAllProperties(name);
    else v.updatePropertyWithValue(name, val);
  };
  text('location', p.location);
  text('description', p.description);
  if (p.times) setTimes(v, p.times.start, p.times.end, p.times.allDay, p.times.timeZone);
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
    for (const x of vevents) {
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
  const master = new ICAL.Event(masterComp);
  const it = master.iterator();
  let hit: Time | undefined;
  for (let i = 0, next = it.next(); next && i < 20_000; i++, next = it.next()) {
    const t = timeToMs(next, fallbackTz);
    if (t === ms) {
      hit = next.clone();
      break;
    }
    if (t > ms) break;
  }
  if (!hit) throw new Error('no such occurrence');
  const prop = masterComp.addPropertyWithValue('exdate', hit);
  const tzid = masterComp.getFirstProperty('dtstart')?.getParameter('tzid');
  if (tzid && !hit.isDate) prop.setParameter('tzid', String(tzid));
  masterComp.updatePropertyWithValue('dtstamp', stamp(now));
  return cal.toString();
}
