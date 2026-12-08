import type { CalendarEventRecord, ContextItemDraft, ContextSink } from '@opentruffle/shared';
import { z } from 'zod';
import { formatPerson, type Person, shortHash, truncate } from '../imap/kit.js';
import { humanRange, isoDate, isoLocal } from './time.js';

// ---------------------------------------------------------------------------
// Provider-neutral calendar events and the change detection both calendar connectors (Google
// Calendar and CalDAV) use for their background cycles: each cycle lists the events in a
// look-ahead window, compares them with the snapshot kept in the connection cursor and turns
// new, changed and cancelled events into context items (§4.8 ingest; H7 "event rescheduled").
// ---------------------------------------------------------------------------

export type ResponseStatus = 'accepted' | 'declined' | 'tentative' | 'needs_action' | 'delegated';
export type EventStatus = 'confirmed' | 'tentative' | 'cancelled';

export interface CalAttendee {
  name?: string | undefined;
  email: string;
  status?: ResponseStatus | undefined;
  self?: boolean | undefined;
  optional?: boolean | undefined;
}

export interface CalEvent {
  /** Unique per occurrence within a connection (`<calendar>|<event>[|<instance>]`). */
  key: string;
  /** The provider's id for the event (Google event id, CalDAV object URL). */
  id: string;
  uid?: string | undefined;
  calendarId: string;
  calendarName: string;
  title: string;
  start: number;
  /** Exclusive end; for all-day events the next local midnight. */
  end: number;
  allDay: boolean;
  /** IANA zone used to show the times. */
  timeZone: string;
  location?: string | undefined;
  description?: string | undefined;
  status: EventStatus;
  organizer?: Person | undefined;
  attendees: CalAttendee[];
  /** Link to the event in the provider's UI (Google `htmlLink`) or the CalDAV object URL. */
  url?: string | undefined;
  conferenceUrl?: string | undefined;
  updated?: number | undefined;
  /** When the event (or its series) was created, when the provider says (Google `created`, iCal CREATED). */
  created?: number | undefined;
  recurring: boolean;
  /** The user's own response when they are an attendee. */
  selfStatus?: ResponseStatus | undefined;
  /** Recurrence instance id (ISO) for occurrences of a recurring series. */
  instance?: string | undefined;
}

// --- presentation -------------------------------------------------------------------------

const STATUS_WORDS: Record<ResponseStatus, string> = {
  accepted: 'accepted',
  declined: 'declined',
  tentative: 'maybe',
  needs_action: 'no response',
  delegated: 'delegated',
};

export function attendeeLine(a: CalAttendee): string {
  const who = a.name ? `${a.name} <${a.email}>` : a.email;
  const bits = [
    a.status ? STATUS_WORDS[a.status] : undefined,
    a.optional ? 'optional' : undefined,
    a.self ? 'you' : undefined,
  ];
  const extra = bits.filter(Boolean).join(', ');
  return extra ? `${who} (${extra})` : who;
}

/** A compact, model-friendly description of an event (tool results and context items). */
export function describeEvent(ev: CalEvent, o: { descriptionMax?: number } = {}): string {
  const lines = [`"${ev.title || '(no title)'}"`, `When: ${humanRange(ev.start, ev.end, ev.timeZone, ev.allDay)}`];
  if (ev.status !== 'confirmed') lines.push(`Status: ${ev.status}`);
  if (ev.location) lines.push(`Where: ${ev.location}`);
  if (ev.conferenceUrl) lines.push(`Video call: ${ev.conferenceUrl}`);
  if (ev.organizer) lines.push(`Organizer: ${formatPerson(ev.organizer)}`);
  if (ev.attendees.length) {
    const shown = ev.attendees.slice(0, 25).map(attendeeLine);
    const more = ev.attendees.length > 25 ? ` and ${ev.attendees.length - 25} more` : '';
    lines.push(`Attendees: ${shown.join('; ')}${more}`);
  }
  if (ev.selfStatus) lines.push(`Your response: ${STATUS_WORDS[ev.selfStatus]}`);
  if (ev.recurring) lines.push('Recurring: yes');
  lines.push(`Calendar: ${ev.calendarName}`);
  const desc = ev.description?.trim();
  if (desc) lines.push(`Description: ${truncate(desc.replace(/\n{3,}/g, '\n\n'), o.descriptionMax ?? 1500)}`);
  return lines.join('\n');
}

/** Structured event for tool `data`. */
export function eventData(ev: CalEvent): CalendarEventRecord {
  return {
    id: ev.id,
    ...(ev.uid ? { uid: ev.uid } : {}),
    ...(ev.instance ? { instance: ev.instance } : {}),
    calendar_id: ev.calendarId,
    calendar: ev.calendarName,
    title: ev.title,
    start: ev.allDay ? isoDate(ev.start, ev.timeZone) : isoLocal(ev.start, ev.timeZone),
    end: ev.allDay ? isoDate(ev.end, ev.timeZone) : isoLocal(ev.end, ev.timeZone),
    all_day: ev.allDay,
    time_zone: ev.timeZone,
    status: ev.status,
    ...(ev.location ? { location: ev.location } : {}),
    ...(ev.conferenceUrl ? { conference_url: ev.conferenceUrl } : {}),
    ...(ev.organizer ? { organizer: ev.organizer } : {}),
    attendees: ev.attendees,
    ...(ev.selfStatus ? { your_response: ev.selfStatus } : {}),
    recurring: ev.recurring,
    ...(ev.url ? { url: ev.url } : {}),
  };
}

// --- snapshots and change detection -------------------------------------------------------

export const EventSnap = z.object({
  /** title */
  t: z.string(),
  s: z.number(),
  e: z.number(),
  ad: z.boolean().optional(),
  l: z.string().optional(),
  st: z.enum(['confirmed', 'tentative', 'cancelled']),
  r: z.enum(['accepted', 'declined', 'tentative', 'needs_action', 'delegated']).optional(),
  /** attendee email → response */
  att: z.record(z.string(), z.string()).optional(),
  /** description hash */
  d: z.string().optional(),
  /** provider id (for resolving events that left the listing) */
  id: z.string(),
  c: z.string(),
  cn: z.string().optional(),
  tz: z.string().optional(),
});
export type EventSnap = z.infer<typeof EventSnap>;

export const CalendarCursor = z.object({
  v: z.literal(1),
  synced_at: z.number(),
  events: z.record(z.string(), EventSnap),
  /**
   * End of the look-ahead window every event of which has been reported (events starting later
   * that show up afterwards entered the window by time passing). Absent in older cursors.
   */
  window_end: z.number().optional(),
  /** Per-calendar change markers (CalDAV ctag / sync token). */
  cals: z.record(z.string(), z.string()).optional(),
});
export type CalendarCursor = z.infer<typeof CalendarCursor>;

const MAX_TRACKED_ATTENDEES = 40;

export function snapOf(ev: CalEvent): EventSnap {
  const att =
    ev.attendees.length && ev.attendees.length <= MAX_TRACKED_ATTENDEES
      ? Object.fromEntries(ev.attendees.map((a) => [a.email.toLowerCase(), a.status ?? 'needs_action']))
      : undefined;
  return {
    t: ev.title,
    s: ev.start,
    e: ev.end,
    ...(ev.allDay ? { ad: true } : {}),
    ...(ev.location ? { l: ev.location } : {}),
    st: ev.status,
    ...(ev.selfStatus ? { r: ev.selfStatus } : {}),
    ...(att ? { att } : {}),
    ...(ev.description?.trim() ? { d: shortHash(ev.description.trim()) } : {}),
    id: ev.id,
    c: ev.calendarId,
    cn: ev.calendarName,
    tz: ev.timeZone,
  };
}

/** Rebuild a minimal event from a snapshot (for deletions the provider no longer describes). */
export function eventFromSnap(key: string, s: EventSnap, fallbackTz: string): CalEvent {
  return {
    key,
    id: s.id,
    calendarId: s.c,
    calendarName: s.cn ?? s.c,
    title: s.t,
    start: s.s,
    end: s.e,
    allDay: !!s.ad,
    timeZone: s.tz ?? fallbackTz,
    location: s.l,
    status: 'cancelled',
    attendees: [],
    recurring: false,
  };
}

export type ChangeKind = 'upcoming' | 'new' | 'updated' | 'cancelled';

export interface EventChange {
  kind: ChangeKind;
  event: CalEvent;
  /** Human-readable differences for `updated`. */
  notes: string[];
}

/** What changed between two snapshots of the same event, in words. */
export function describeDiff(prev: EventSnap, ev: CalEvent): string[] {
  const notes: string[] = [];
  const tz = ev.timeZone;
  if (prev.s !== ev.start || prev.e !== ev.end || !!prev.ad !== ev.allDay) {
    notes.push(
      `time changed: was ${humanRange(prev.s, prev.e, tz, !!prev.ad)}, now ${humanRange(ev.start, ev.end, tz, ev.allDay)}`,
    );
  }
  if (prev.t !== ev.title) notes.push(`title changed: was "${prev.t}"`);
  if ((prev.l ?? '') !== (ev.location ?? '')) {
    notes.push(prev.l ? `location changed: was "${prev.l}"` : `location added: "${ev.location}"`);
  }
  if (prev.st !== ev.status) notes.push(`status changed from ${prev.st} to ${ev.status}`);
  if (prev.r !== ev.selfStatus && ev.selfStatus) notes.push(`your response is now ${STATUS_WORDS[ev.selfStatus]}`);
  if (prev.att) {
    const now = snapOf(ev).att ?? {};
    const responded: string[] = [];
    const added: string[] = [];
    const removed: string[] = [];
    for (const a of ev.attendees) {
      const k = a.email.toLowerCase();
      const before = prev.att[k];
      if (a.self) continue;
      if (before === undefined) added.push(a.name ?? a.email);
      else if (before !== (a.status ?? 'needs_action') && a.status && a.status !== 'needs_action') {
        responded.push(`${a.name ?? a.email} ${STATUS_WORDS[a.status]}`);
      }
    }
    for (const k of Object.keys(prev.att)) if (!(k in now)) removed.push(k);
    if (responded.length) notes.push(`responses: ${responded.join(', ')}`);
    if (added.length) notes.push(`attendees added: ${added.join(', ')}`);
    if (removed.length) notes.push(`attendees removed: ${removed.join(', ')}`);
  }
  const d = ev.description?.trim() ? shortHash(ev.description.trim()) : undefined;
  if (prev.d !== d) notes.push('description changed');
  return notes;
}

export interface ReconcileInput {
  prev: CalendarCursor | undefined;
  /** Every event the provider listed in the window (cancelled ones included when it reports them). */
  listed: CalEvent[];
  /** Calendars whose listing was complete this cycle: missing keys of these are resolved or treated as gone. */
  refreshed: ReadonlySet<string>;
  windowStart: number;
  windowEnd: number;
  now: number;
  fallbackTz: string;
  /**
   * Look up events that were tracked but are no longer listed (moved outside the window,
   * deleted). Returns the current event, `null` when it is gone, or `undefined` when unknown.
   */
  resolveMissing?: (keys: { key: string; snap: EventSnap }[]) => Promise<Map<string, CalEvent | null>>;
  maxResolve?: number;
  /**
   * Changes to report at most (earliest first). The cursor keeps the previous state of the rest so
   * that later cycles report them.
   */
  limit?: number;
}

export interface ReconcileResult {
  /** Changes to report now. */
  changes: EventChange[];
  /** Changes held back by `limit`; the cursor makes the next cycle find them again. */
  deferred: EventChange[];
  cursor: CalendarCursor;
}

const overlaps = (s: number, e: number, ws: number, we: number) => s < we && e > ws;

/** Compare the listed events with the previous snapshot. */
export async function reconcile(i: ReconcileInput): Promise<ReconcileResult> {
  const prevEvents = i.prev?.events ?? {};
  const prevWindowEnd = i.prev
    ? (i.prev.window_end ?? i.prev.synced_at + (i.windowEnd - i.windowStart))
    : i.windowStart;
  /**
   * An event we have not seen before is `new` when it lies in the window we already watched or was
   * created since the last sync; otherwise it merely entered the look-ahead window as time passed
   * (every occurrence of a long-standing recurring meeting does) and is `upcoming`.
   */
  const unseenKind = (ev: CalEvent): ChangeKind => {
    if (!i.prev) return 'upcoming';
    if (ev.start < prevWindowEnd) return 'new';
    if (ev.created !== undefined && Number.isFinite(ev.created) && ev.created > i.prev.synced_at) return 'new';
    return 'upcoming';
  };
  const next: Record<string, EventSnap> = {};
  const changes: EventChange[] = [];
  const seen = new Set<string>();

  for (const ev of i.listed) {
    seen.add(ev.key);
    const before = prevEvents[ev.key];
    const inWindow = overlaps(ev.start, ev.end, i.windowStart, i.windowEnd);
    if (ev.status === 'cancelled') {
      if (before && before.st !== 'cancelled' && before.e > i.now) {
        changes.push({ kind: 'cancelled', event: { ...ev, title: ev.title || before.t }, notes: [] });
      }
      continue;
    }
    if (!inWindow && !before) continue;
    if (inWindow || before) next[ev.key] = snapOf(ev);
    if (!before) {
      changes.push({ kind: unseenKind(ev), event: ev, notes: [] });
      continue;
    }
    const notes = describeDiff(before, ev);
    if (notes.length) changes.push({ kind: 'updated', event: ev, notes });
  }

  // Events we tracked that were not listed: past ones are dropped, the rest resolved.
  const missing: { key: string; snap: EventSnap }[] = [];
  for (const [key, snap] of Object.entries(prevEvents)) {
    if (seen.has(key)) continue;
    if (snap.e <= i.now) continue;
    if (!i.refreshed.has(snap.c)) {
      next[key] = snap;
      continue;
    }
    missing.push({ key, snap });
  }
  const max = i.maxResolve ?? 25;
  const toResolve = missing.slice(0, max);
  for (const m of missing.slice(max)) next[m.key] = m.snap;
  const resolved = toResolve.length && i.resolveMissing ? await i.resolveMissing(toResolve) : new Map();
  for (const { key, snap } of toResolve) {
    const cur = resolved.get(key);
    if (cur === undefined && i.resolveMissing) {
      // Could not tell (lookup failed): keep tracking it.
      next[key] = snap;
      continue;
    }
    if (!cur || cur.status === 'cancelled') {
      changes.push({
        kind: 'cancelled',
        event: cur ? { ...cur, title: cur.title || snap.t } : eventFromSnap(key, snap, i.fallbackTz),
        notes: [],
      });
      continue;
    }
    const notes = describeDiff(snap, cur);
    if (notes.length) changes.push({ kind: 'updated', event: cur, notes });
    if (overlaps(cur.start, cur.end, i.windowStart, i.windowEnd)) next[key] = snapOf(cur);
  }

  changes.sort((a, b) => a.event.start - b.event.start);
  let syncedAt = i.now;
  let windowEnd = i.windowEnd;
  let deferred: EventChange[] = [];
  if (i.limit !== undefined && changes.length > i.limit) {
    deferred = changes.splice(Math.max(0, i.limit));
    // Held-back changes keep their previous snapshot (or none), so the next cycle sees them again
    // as the same kind of change; the sync point stays where everything was reported.
    for (const c of deferred) {
      const before = prevEvents[c.event.key];
      if (before) next[c.event.key] = before;
      else delete next[c.event.key];
    }
    syncedAt = i.prev?.synced_at ?? i.now;
    windowEnd = prevWindowEnd;
  }
  return {
    changes,
    deferred,
    cursor: {
      v: 1,
      synced_at: syncedAt,
      window_end: windowEnd,
      events: next,
      ...(i.prev?.cals ? { cals: i.prev.cals } : {}),
    },
  };
}

// --- context items --------------------------------------------------------------------------

const HEADINGS: Record<ChangeKind, string> = {
  upcoming: 'Upcoming calendar event',
  new: 'New calendar event',
  updated: 'Calendar event updated',
  cancelled: 'Calendar event cancelled',
};

/** Urgency of a change: imminent reschedules, cancellations and open invitations come first. */
export function changePriority(c: EventChange, now: number): ContextItemDraft['priority'] {
  const ev = c.event;
  const soon = ev.start - now < 48 * 3600_000 && ev.end > now;
  if (ev.end <= now) return 'low';
  if (c.kind === 'cancelled') return soon ? 'high' : 'normal';
  if (c.kind === 'updated' && soon && c.notes.some((n) => n.startsWith('time changed') || n.startsWith('location'))) {
    return 'high';
  }
  if ((c.kind === 'new' || c.kind === 'updated') && ev.selfStatus === 'needs_action') return soon ? 'high' : 'normal';
  if (c.kind === 'upcoming' && ev.start - now > 7 * 86_400_000) return 'low';
  return 'normal';
}

export function changeContext(
  c: EventChange,
  o: { appId: string; source: string; now: number; idPrefix: string },
): ContextItemDraft {
  const heading = `${HEADINGS[c.kind]} (${o.source})`;
  const body =
    c.kind === 'cancelled'
      ? `"${c.event.title || '(no title)'}"\nWas scheduled: ${humanRange(c.event.start, c.event.end, c.event.timeZone, c.event.allDay)}\nCalendar: ${c.event.calendarName}`
      : describeEvent(c.event);
  const invite =
    c.event.selfStatus === 'needs_action' && c.kind !== 'cancelled'
      ? '\nYou have not responded to this invitation yet.'
      : '';
  const notes = c.notes.length ? `\nChanges: ${c.notes.join('; ')}` : '';
  const version = shortHash(`${c.kind}|${JSON.stringify(snapOf(c.event))}`);
  return {
    app_id: o.appId,
    external_id: `${o.idPrefix}:${c.event.key}:${c.kind}:${version}`,
    content: `${heading}: ${body}${notes}${invite}`,
    uris: [c.event.url, c.event.conferenceUrl].filter((u): u is string => !!u),
    priority: changePriority(c, o.now),
    occurred_at: Math.max(0, Math.round(c.event.updated ?? o.now)),
  };
}

/** Submit changes in order, stopping early on abort. Returns how many were submitted. */
export async function submitChanges(
  sink: ContextSink,
  changes: EventChange[],
  o: { appId: string; source: string; now: number; idPrefix: string; signal: AbortSignal },
): Promise<number> {
  let n = 0;
  for (const c of changes) {
    if (o.signal.aborted) break;
    await sink.submit(changeContext(c, o));
    n++;
  }
  return n;
}
