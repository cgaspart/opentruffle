import type { CalAttendee, CalEvent, EventStatus, ResponseStatus } from '../caldav/events.js';
import { dateParts, isValidTimeZone, zonedToMs } from '../caldav/time.js';
import { ConnectorError } from '../imap/kit.js';
import { GOOGLE_HOSTS, type GoogleClient } from './api.js';

// ---------------------------------------------------------------------------
// Google Calendar REST API (v3) calls and conversion of event resources into CalEvent.
// ---------------------------------------------------------------------------

export interface GCalendar {
  id: string;
  summary?: string;
  summaryOverride?: string;
  primary?: boolean;
  timeZone?: string;
  accessRole?: 'freeBusyReader' | 'reader' | 'writer' | 'owner';
  selected?: boolean;
  hidden?: boolean;
  deleted?: boolean;
}

export interface GEventTime {
  date?: string;
  dateTime?: string;
  timeZone?: string;
}

export interface GAttendee {
  email?: string;
  displayName?: string;
  responseStatus?: 'needsAction' | 'declined' | 'tentative' | 'accepted';
  self?: boolean;
  optional?: boolean;
  organizer?: boolean;
  resource?: boolean;
  comment?: string;
}

export interface GEvent {
  id: string;
  status?: 'confirmed' | 'tentative' | 'cancelled';
  htmlLink?: string;
  created?: string;
  updated?: string;
  summary?: string;
  description?: string;
  location?: string;
  organizer?: { email?: string; displayName?: string; self?: boolean };
  start?: GEventTime;
  end?: GEventTime;
  recurringEventId?: string;
  recurrence?: string[];
  originalStartTime?: GEventTime;
  attendees?: GAttendee[];
  hangoutLink?: string;
  conferenceData?: { entryPoints?: { entryPointType?: string; uri?: string }[] };
  eventType?: string;
  iCalUID?: string;
}

export interface GEventList {
  items?: GEvent[];
  nextPageToken?: string;
  timeZone?: string;
  summary?: string;
}

const RESPONSE: Record<NonNullable<GAttendee['responseStatus']>, ResponseStatus> = {
  needsAction: 'needs_action',
  declined: 'declined',
  tentative: 'tentative',
  accepted: 'accepted',
};

export const toGoogleResponse = (r: 'accepted' | 'declined' | 'tentative'): NonNullable<GAttendee['responseStatus']> =>
  r;

const enc = encodeURIComponent;
const MAX_CALENDAR_PAGES = 50;

export class GoogleCalendar {
  private calendarsCache: GCalendar[] | undefined;

  constructor(readonly client: GoogleClient) {}

  private url(path: string) {
    return `${GOOGLE_HOSTS.calendar}/${path}`;
  }

  async calendars(signal?: AbortSignal): Promise<GCalendar[]> {
    if (!this.calendarsCache) {
      const out: GCalendar[] = [];
      let pageToken: string | undefined;
      for (let page = 0; page < MAX_CALENDAR_PAGES; page++) {
        const r = await this.client.get<{ items?: GCalendar[]; nextPageToken?: string }>(
          this.url('users/me/calendarList'),
          { maxResults: 250, pageToken },
          signal,
        );
        out.push(...(r.items ?? []).filter((c) => !c.deleted));
        pageToken = r.nextPageToken;
        if (!pageToken) break;
      }
      this.calendarsCache = out;
    }
    return this.calendarsCache;
  }

  async calendar(id: string, signal?: AbortSignal): Promise<GCalendar | undefined> {
    const all = await this.calendars(signal);
    if (id === 'primary') return all.find((c) => c.primary);
    return (
      all.find((c) => c.id === id) ??
      all.find((c) => (c.summaryOverride ?? c.summary)?.toLowerCase() === id.toLowerCase())
    );
  }

  /** The zone of the primary calendar (the user's Google Calendar time zone). */
  async timeZone(fallback: string, signal?: AbortSignal): Promise<string> {
    try {
      const tz = (await this.calendar('primary', signal))?.timeZone;
      return isValidTimeZone(tz) ? tz : fallback;
    } catch (err) {
      if (err instanceof ConnectorError && !err.auth) return fallback;
      throw err;
    }
  }

  async listEvents(
    calendarId: string,
    o: { timeMin?: number; timeMax?: number; q?: string; max?: number; showDeleted?: boolean },
    signal?: AbortSignal,
  ): Promise<{ items: GEvent[]; timeZone?: string | undefined; truncated: boolean }> {
    const items: GEvent[] = [];
    const max = o.max ?? 250;
    let pageToken: string | undefined;
    let timeZone: string | undefined;
    for (let page = 0; page < MAX_CALENDAR_PAGES; page++) {
      const r = await this.client.get<GEventList>(
        this.url(`calendars/${enc(calendarId)}/events`),
        {
          singleEvents: true,
          orderBy: 'startTime',
          maxResults: Math.min(250, max - items.length),
          ...(o.timeMin !== undefined ? { timeMin: new Date(o.timeMin).toISOString() } : {}),
          ...(o.timeMax !== undefined ? { timeMax: new Date(o.timeMax).toISOString() } : {}),
          ...(o.q ? { q: o.q } : {}),
          ...(o.showDeleted ? { showDeleted: true } : {}),
          pageToken,
        },
        signal,
      );
      timeZone ??= r.timeZone;
      items.push(...(r.items ?? []));
      pageToken = r.nextPageToken;
      if (!pageToken || items.length >= max) break;
    }
    return { items: items.slice(0, max), timeZone, truncated: !!pageToken };
  }

  getEvent(calendarId: string, id: string, signal?: AbortSignal) {
    return this.client.get<GEvent>(this.url(`calendars/${enc(calendarId)}/events/${enc(id)}`), undefined, signal);
  }

  insertEvent(
    calendarId: string,
    body: Partial<GEvent> & Record<string, unknown>,
    o: { sendUpdates: string; conference: boolean },
    signal?: AbortSignal,
  ) {
    return this.client.request<GEvent>('POST', this.url(`calendars/${enc(calendarId)}/events`), {
      query: { sendUpdates: o.sendUpdates, ...(o.conference ? { conferenceDataVersion: 1 } : {}) },
      body,
      signal,
    });
  }

  patchEvent(
    calendarId: string,
    id: string,
    body: Record<string, unknown>,
    o: { sendUpdates: string },
    signal?: AbortSignal,
  ) {
    return this.client.request<GEvent>('PATCH', this.url(`calendars/${enc(calendarId)}/events/${enc(id)}`), {
      query: { sendUpdates: o.sendUpdates },
      body,
      signal,
    });
  }

  deleteEvent(calendarId: string, id: string, o: { sendUpdates: string }, signal?: AbortSignal) {
    return this.client.request<void>('DELETE', this.url(`calendars/${enc(calendarId)}/events/${enc(id)}`), {
      query: { sendUpdates: o.sendUpdates },
      signal,
    });
  }

  freeBusy(ids: string[], timeMin: number, timeMax: number, timeZone: string, signal?: AbortSignal) {
    return this.client.request<{
      calendars?: Record<string, { busy?: { start: string; end: string }[]; errors?: { reason?: string }[] }>;
    }>('POST', this.url('freeBusy'), {
      body: {
        timeMin: new Date(timeMin).toISOString(),
        timeMax: new Date(timeMax).toISOString(),
        timeZone,
        items: ids.map((id) => ({ id })),
      },
      signal,
      idempotent: true,
    });
  }
}

// --- conversion -----------------------------------------------------------------------------

function timeOf(t: GEventTime | undefined, tz: string): { ms: number; allDay: boolean } {
  if (t?.dateTime) return { ms: Date.parse(t.dateTime), allDay: false };
  const d = t?.date ? dateParts(t.date) : null;
  if (d) return { ms: zonedToMs(d, isValidTimeZone(t?.timeZone) ? t!.timeZone! : tz), allDay: true };
  return { ms: Number.NaN, allDay: false };
}

export function gEventToCal(e: GEvent, cal: { id: string; name: string; timeZone: string }): CalEvent {
  const tz = isValidTimeZone(e.start?.timeZone) ? e.start!.timeZone! : cal.timeZone;
  const s = timeOf(e.start, tz);
  const en = timeOf(e.end, tz);
  const attendees: CalAttendee[] = (e.attendees ?? [])
    .filter((a) => a.email && !a.resource)
    .map((a) => ({
      email: a.email!,
      ...(a.displayName ? { name: a.displayName } : {}),
      ...(a.responseStatus ? { status: RESPONSE[a.responseStatus] } : {}),
      ...(a.self ? { self: true } : {}),
      ...(a.optional ? { optional: true } : {}),
    }));
  const self = e.attendees?.find((a) => a.self);
  const rooms = (e.attendees ?? []).filter((a) => a.resource && a.displayName).map((a) => a.displayName!);
  const video = e.hangoutLink ?? e.conferenceData?.entryPoints?.find((p) => p.entryPointType === 'video' && p.uri)?.uri;
  const status: EventStatus =
    e.status === 'cancelled' ? 'cancelled' : e.status === 'tentative' ? 'tentative' : 'confirmed';
  const location = [e.location, ...rooms.filter((r) => !e.location?.includes(r))].filter(Boolean).join('; ');
  return {
    key: `${cal.id}|${e.id}`,
    id: e.id,
    ...(e.iCalUID ? { uid: e.iCalUID } : {}),
    calendarId: cal.id,
    calendarName: cal.name,
    title: e.summary ?? '',
    start: s.ms,
    end: Number.isFinite(en.ms) ? en.ms : s.ms,
    allDay: s.allDay,
    timeZone: tz,
    ...(location ? { location } : {}),
    ...(e.description ? { description: e.description } : {}),
    status,
    ...(e.organizer?.email
      ? {
          organizer: {
            address: e.organizer.email,
            ...(e.organizer.displayName ? { name: e.organizer.displayName } : {}),
          },
        }
      : {}),
    attendees,
    ...(e.htmlLink ? { url: e.htmlLink } : {}),
    ...(video ? { conferenceUrl: video } : {}),
    ...(e.updated ? { updated: Date.parse(e.updated) } : {}),
    ...(e.created && Number.isFinite(Date.parse(e.created)) ? { created: Date.parse(e.created) } : {}),
    recurring: !!(e.recurringEventId || e.recurrence?.length),
    ...(self?.responseStatus && !self.organizer ? { selfStatus: RESPONSE[self.responseStatus] } : {}),
    ...(e.originalStartTime ? { instance: e.originalStartTime.dateTime ?? e.originalStartTime.date } : {}),
  };
}

export const calendarName = (c: GCalendar) => c.summaryOverride ?? c.summary ?? c.id;
