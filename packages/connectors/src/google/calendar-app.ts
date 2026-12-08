import type { BuiltinApp, ConnectionCtx, ContextSink, CycleResult, ScheduleSpec, Tool } from '@opentruffle/shared';
import { z } from 'zod';
import {
  EventPatchArgs,
  FreeTimeArgs,
  ListEventsArgs,
  NewEventArgs,
  resolveNewTimes,
  resolvePatchTimes,
  resolveWindow,
  zoneOr,
} from '../caldav/args.js';
import { type CalEvent, CalendarCursor, describeEvent, eventData, reconcile, submitChanges } from '../caldav/events.js';
import { freeSlots, type Interval, slotText } from '../caldav/freebusy.js';
import { addDays, isoDate, isoLocal, systemTimeZone } from '../caldav/time.js';
import {
  bareAddress,
  ConnectorError,
  defineTool,
  guardCycle,
  mapLimit,
  parseCursor,
  result,
  UserInputError,
} from '../imap/kit.js';
import { GoogleClient, type GoogleClientOptions } from './api.js';
import { calendarName, type GAttendee, type GCalendar, type GEvent, GoogleCalendar, gEventToCal } from './calendar.js';
import { CALENDAR_SCOPES, googleInstallSteps } from './oauth.js';

export const GCAL_APP_ID = 'dev.opentruffle.gcal';

export interface GoogleCalendarAppOptions extends GoogleClientOptions {
  /** Background schedule (default every 15 minutes). */
  schedule?: ScheduleSpec;
  /** Days ahead the background cycle watches (default 14). */
  lookaheadDays?: number;
  /** Calendars watched in the background at most (default 10). */
  maxCalendars?: number;
  /** Context items per cycle at most (default 100); unchanged events stay tracked. */
  maxPerCycle?: number;
  now?: () => number;
  /** Fallback zone when Google does not report one. */
  timeZone?: () => string;
}

const source = (conn: ConnectionCtx) => `Google Calendar · ${conn.label}`;

const sendUpdates = (notify: boolean) => (notify ? 'all' : 'none');

function toGoogleTime(ms: number, allDay: boolean, tz: string) {
  return allDay ? { date: isoDate(ms, tz) } : { dateTime: isoLocal(ms, tz), timeZone: tz };
}

/** Calendars the background cycle and "all calendars" listings cover. */
function visibleCalendars(cals: GCalendar[], max: number): GCalendar[] {
  const shown = cals.filter((c) => c.selected !== false && !c.hidden && c.accessRole !== 'freeBusyReader');
  shown.sort((a, b) => Number(!!b.primary) - Number(!!a.primary));
  return shown.slice(0, max);
}

function calendarTools(conn: ConnectionCtx, o: GoogleCalendarAppOptions): Tool[] {
  const gcal = new GoogleCalendar(new GoogleClient(conn, o));
  const now = o.now ?? Date.now;
  const fallbackTz = () => o.timeZone?.() ?? systemTimeZone();
  const tzFor = (signal: AbortSignal) => gcal.timeZone(fallbackTz(), signal);

  const calMeta = async (calendarId: string, signal: AbortSignal) => {
    const c = await gcal.calendar(calendarId, signal);
    if (!c && calendarId !== 'primary') {
      const names = (await gcal.calendars(signal)).map((x) => `${calendarName(x)} (${x.id})`);
      throw new UserInputError(`unknown calendar "${calendarId}"; calendars: ${names.join(', ')}`);
    }
    return {
      id: c?.id ?? calendarId,
      name: c ? calendarName(c) : calendarId,
      timeZone: c?.timeZone ?? (await tzFor(signal)),
    };
  };

  const calendarArg = z.string().default('primary').describe('Calendar id or name (default: the primary calendar)');
  const notifyArg = z.boolean().default(true).describe('Email guests about the change');

  return [
    defineTool(conn, {
      name: 'list_calendars',
      description: 'List the calendars of this Google account (id, name, access, time zone).',
      args: z.object({}),
      annotations: { readOnlyHint: true },
      async run(_a, ctx) {
        const cals = await gcal.calendars(ctx.signal);
        const lines = cals.map(
          (c) =>
            `- ${calendarName(c)}${c.primary ? ' (primary)' : ''}: id ${c.id}, ${c.accessRole ?? 'unknown access'}${c.timeZone ? `, ${c.timeZone}` : ''}${c.selected === false || c.hidden ? ', hidden' : ''}`,
        );
        return result(lines.join('\n') || 'No calendars.', {
          calendars: cals.map((c) => ({
            id: c.id,
            name: calendarName(c),
            primary: !!c.primary,
            access: c.accessRole,
            time_zone: c.timeZone,
          })),
        });
      },
    }),
    defineTool(conn, {
      name: 'list_events',
      description:
        "List events in a time window (default: the next 7 days) across the user's visible calendars, or one calendar.",
      args: ListEventsArgs.extend({
        calendar_id: z.string().optional().describe('Only this calendar (id or name); default: all visible calendars'),
      }),
      annotations: { readOnlyHint: true },
      async run(a, ctx) {
        const tz = await tzFor(ctx.signal);
        const w = resolveWindow(a, tz, now());
        const cals = a.calendar_id
          ? [await calMeta(a.calendar_id, ctx.signal)]
          : visibleCalendars(await gcal.calendars(ctx.signal), 20).map((c) => ({
              id: c.id,
              name: calendarName(c),
              timeZone: c.timeZone ?? tz,
            }));
        const lists = await mapLimit(cals, 4, async (c) => {
          const r = await gcal.listEvents(
            c.id,
            { timeMin: w.start, timeMax: w.end, max: a.max_results, ...(a.query ? { q: a.query } : {}) },
            ctx.signal,
          );
          return r.items.map((e) => gEventToCal(e, { ...c, timeZone: tz }));
        });
        const events = lists
          .flat()
          .filter((e) => e.status !== 'cancelled')
          .sort((x, y) => x.start - y.start)
          .slice(0, a.max_results);
        const head = `${events.length} event(s) between ${isoLocal(w.start, tz)} and ${isoLocal(w.end, tz)}:`;
        return result(
          events.length
            ? `${head}\n\n${events.map((e) => `[${e.id} in ${e.calendarId}] ${describeEvent(e, { descriptionMax: 300 })}`).join('\n\n')}`
            : `No events between ${isoLocal(w.start, tz)} and ${isoLocal(w.end, tz)}.`,
          { time_zone: tz, events: events.map(eventData) },
        );
      },
    }),
    defineTool(conn, {
      name: 'get_event',
      description: 'Get one event with its full description, attendees and responses.',
      args: z.object({ event_id: z.string().min(1), calendar_id: calendarArg }),
      annotations: { readOnlyHint: true },
      async run(a, ctx) {
        const c = await calMeta(a.calendar_id, ctx.signal);
        const ev = gEventToCal(await gcal.getEvent(c.id, a.event_id, ctx.signal), c);
        return result(describeEvent(ev, { descriptionMax: 8000 }), eventData(ev));
      },
    }),
    defineTool(conn, {
      name: 'create_event',
      description: 'Create a calendar event, optionally inviting guests and adding a Google Meet link.',
      args: NewEventArgs.extend({
        calendar_id: calendarArg,
        add_video_call: z.boolean().default(false).describe('Attach a Google Meet link'),
        recurrence: z
          .array(z.string().regex(/^(RRULE|EXRULE|RDATE|EXDATE)[:;]/))
          .optional()
          .describe('RFC 5545 lines, e.g. ["RRULE:FREQ=WEEKLY;COUNT=10"]'),
        notify_attendees: notifyArg,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false },
      async run(a, ctx) {
        const c = await calMeta(a.calendar_id, ctx.signal);
        const t = resolveNewTimes(a, c.timeZone);
        const body: Record<string, unknown> = {
          summary: a.title,
          start: toGoogleTime(t.start, t.allDay, t.timeZone),
          end: toGoogleTime(t.end, t.allDay, t.timeZone),
          ...(a.location ? { location: a.location } : {}),
          ...(a.description ? { description: a.description } : {}),
          ...(a.attendees?.length ? { attendees: a.attendees.map((e) => ({ email: bareAddress(e) })) } : {}),
          ...(a.recurrence?.length ? { recurrence: a.recurrence } : {}),
          ...(a.add_video_call
            ? {
                conferenceData: {
                  createRequest: {
                    requestId: `ot-${now()}-${Math.random().toString(36).slice(2, 10)}`,
                    conferenceSolutionKey: { type: 'hangoutsMeet' },
                  },
                },
              }
            : {}),
        };
        const created = await gcal.insertEvent(
          c.id,
          body,
          { sendUpdates: sendUpdates(a.notify_attendees), conference: a.add_video_call },
          ctx.signal,
        );
        const ev = gEventToCal(created, c);
        return result(`Created event ${ev.id}:\n${describeEvent(ev)}`, eventData(ev));
      },
    }),
    defineTool(conn, {
      name: 'update_event',
      description:
        'Change an event: title, time (moving the start keeps the duration), location, description or guests. Only the given fields change.',
      args: EventPatchArgs.extend({
        event_id: z.string().min(1),
        calendar_id: calendarArg,
        notify_attendees: notifyArg,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false },
      async run(a, ctx) {
        const c = await calMeta(a.calendar_id, ctx.signal);
        const raw = await gcal.getEvent(c.id, a.event_id, ctx.signal);
        const cur = gEventToCal(raw, c);
        const body: Record<string, unknown> = {};
        if (a.title !== undefined) body.summary = a.title;
        if (a.location !== undefined) body.location = a.location;
        if (a.description !== undefined) body.description = a.description;
        const t = resolvePatchTimes(a, cur);
        if (t) {
          body.start = toGoogleTime(t.start, t.allDay, t.timeZone);
          body.end = toGoogleTime(t.end, t.allDay, t.timeZone);
        }
        if (a.add_attendees?.length || a.remove_attendees?.length) {
          const drop = new Set((a.remove_attendees ?? []).map(bareAddress));
          const list: GAttendee[] = (raw.attendees ?? []).filter((x) => !x.email || !drop.has(x.email.toLowerCase()));
          for (const e of a.add_attendees ?? []) {
            const addr = bareAddress(e);
            if (!list.some((x) => x.email?.toLowerCase() === addr)) list.push({ email: addr });
          }
          body.attendees = list;
        }
        if (!Object.keys(body).length) throw new UserInputError('nothing to change');
        const updated = gEventToCal(
          await gcal.patchEvent(c.id, a.event_id, body, { sendUpdates: sendUpdates(a.notify_attendees) }, ctx.signal),
          c,
        );
        return result(`Updated event ${updated.id}:\n${describeEvent(updated)}`, eventData(updated));
      },
    }),
    defineTool(conn, {
      name: 'delete_event',
      description: 'Delete (cancel) an event. Guests are notified unless notify_attendees is false.',
      args: z.object({ event_id: z.string().min(1), calendar_id: calendarArg, notify_attendees: notifyArg }),
      annotations: { readOnlyHint: false, destructiveHint: true },
      async run(a, ctx) {
        const c = await calMeta(a.calendar_id, ctx.signal);
        await gcal.deleteEvent(c.id, a.event_id, { sendUpdates: sendUpdates(a.notify_attendees) }, ctx.signal);
        return result(`Deleted event ${a.event_id}.`, { id: a.event_id, calendar_id: c.id });
      },
    }),
    defineTool(conn, {
      name: 'respond_to_invitation',
      description: 'Accept, decline or tentatively accept an event invitation.',
      args: z.object({
        event_id: z.string().min(1),
        calendar_id: calendarArg,
        response: z.enum(['accepted', 'declined', 'tentative']),
        comment: z.string().max(500).optional(),
        notify_organizer: z.boolean().default(true),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false },
      async run(a, ctx) {
        const c = await calMeta(a.calendar_id, ctx.signal);
        const raw = await gcal.getEvent(c.id, a.event_id, ctx.signal);
        const attendees = raw.attendees ?? [];
        const me = attendees.find((x) => x.self);
        if (!me) throw new UserInputError('you are not a guest of this event');
        me.responseStatus = a.response;
        if (a.comment !== undefined) me.comment = a.comment;
        const ev = gEventToCal(
          await gcal.patchEvent(
            c.id,
            a.event_id,
            { attendees },
            { sendUpdates: sendUpdates(a.notify_organizer) },
            ctx.signal,
          ),
          c,
        );
        return result(`Responded "${a.response}" to "${ev.title}".`, eventData(ev));
      },
    }),
    defineTool(conn, {
      name: 'find_free_time',
      description:
        'Find free slots of a given length in working hours, based on the busy times of your calendars (or of given calendar ids / colleague addresses).',
      args: FreeTimeArgs.extend({
        calendar_ids: z
          .array(z.string())
          .optional()
          .describe('Calendars or colleague addresses to check (default: your visible calendars)'),
      }),
      annotations: { readOnlyHint: true },
      async run(a, ctx) {
        const tz = zoneOr(a.time_zone, await tzFor(ctx.signal));
        const w = resolveWindow(a, tz, now());
        const ids = a.calendar_ids?.length
          ? a.calendar_ids
          : visibleCalendars(await gcal.calendars(ctx.signal), 20).map((c) => c.id);
        const fb = await gcal.freeBusy(ids, w.start, w.end, tz, ctx.signal);
        const busy: Interval[] = [];
        const unknown: string[] = [];
        for (const [id, v] of Object.entries(fb.calendars ?? {})) {
          if (v.errors?.length) unknown.push(id);
          for (const b of v.busy ?? []) busy.push({ start: Date.parse(b.start), end: Date.parse(b.end) });
        }
        const slots = freeSlots({
          start: w.start,
          end: w.end,
          durationMs: a.duration_minutes * 60_000,
          busy,
          timeZone: tz,
          workingHours: a.working_hours,
          weekdaysOnly: a.weekdays_only,
          max: a.max_results,
        });
        const warn = unknown.length ? `\n(Could not read the availability of: ${unknown.join(', ')})` : '';
        return result(
          slots.length
            ? `Free slots of at least ${a.duration_minutes} min (${tz}):\n${slots.map((s) => `- ${slotText(s, tz)}`).join('\n')}${warn}`
            : `No free slot of ${a.duration_minutes} min in that window.${warn}`,
          {
            time_zone: tz,
            slots: slots.map((s) => ({ start: isoLocal(s.start, tz), end: isoLocal(s.end, tz) })),
            unavailable: unknown,
          },
        );
      },
    }),
  ];
}

// --- background cycle -------------------------------------------------------------------------

async function calendarCycle(
  conn: ConnectionCtx,
  sink: ContextSink,
  signal: AbortSignal,
  o: GoogleCalendarAppOptions,
): Promise<CycleResult> {
  const progress = { items: 0 };
  return guardCycle(conn, progress, signal, async () => {
    const gcal = new GoogleCalendar(new GoogleClient(conn, o));
    const now = (o.now ?? Date.now)();
    const tz = await gcal.timeZone(o.timeZone?.() ?? systemTimeZone(), signal);
    const prev = parseCursor(conn.cursor.get(), CalendarCursor);
    const windowEnd = addDays(now, o.lookaheadDays ?? 14, tz);
    const cals = visibleCalendars(await gcal.calendars(signal), o.maxCalendars ?? 10);
    const meta = new Map(cals.map((c) => [c.id, { id: c.id, name: calendarName(c), timeZone: c.timeZone ?? tz }]));
    const listed: CalEvent[] = [];
    const refreshed = new Set<string>();
    for (const c of cals) {
      try {
        const r = await gcal.listEvents(c.id, { timeMin: now, timeMax: windowEnd, max: 1000 }, signal);
        listed.push(
          ...r.items.filter((e) => e.eventType !== 'workingLocation').map((e) => gEventToCal(e, meta.get(c.id)!)),
        );
        if (!r.truncated) refreshed.add(c.id);
      } catch (err) {
        if (err instanceof ConnectorError && !err.auth && (err.status === 404 || err.status === 403)) {
          conn.log.info('skipping unreadable calendar', { calendar: c.id, err: err.message });
          continue;
        }
        throw err;
      }
    }
    const { changes, cursor } = await reconcile({
      prev,
      listed,
      refreshed,
      windowStart: now,
      windowEnd,
      now,
      fallbackTz: tz,
      resolveMissing: async (missing) => {
        const out = new Map<string, CalEvent | null>();
        await mapLimit(missing, 4, async ({ key, snap }) => {
          const m = meta.get(snap.c) ?? { id: snap.c, name: snap.cn ?? snap.c, timeZone: snap.tz ?? tz };
          try {
            out.set(key, gEventToCal(await gcal.getEvent(snap.c, snap.id, signal), m));
          } catch (err) {
            if (err instanceof ConnectorError && (err.status === 404 || err.status === 410)) out.set(key, null);
            else if (err instanceof ConnectorError && err.auth) throw err;
          }
        });
        return out;
      },
    });
    const todo = changes.slice(0, o.maxPerCycle ?? 100);
    progress.items = await submitChanges(sink, todo, {
      appId: conn.appId,
      source: source(conn),
      now,
      idPrefix: 'gcal',
      signal,
    });
    if (signal.aborted) return { items: progress.items };
    return { items: progress.items, cursor: JSON.stringify(cursor) };
  });
}

export function createGoogleCalendarApp(o: GoogleCalendarAppOptions = {}): BuiltinApp {
  return {
    manifest: {
      manifest_version: 1,
      bundle_id: GCAL_APP_ID,
      name: 'Google Calendar',
      version: '1.0.0',
      description:
        'Read and manage Google Calendar events, RSVP and find free time; upcoming and changed events feed the Home feed.',
      phosphor_icon: 'CalendarBlank',
      connections: 'multi',
      permissions_default: 'read_only',
      categories: ['calendar', 'google'],
      homepage: 'https://calendar.google.com',
      network: { egress: ['www.googleapis.com', 'oauth2.googleapis.com'] },
      requires_internet: true,
    },
    foreground: (conn) => calendarTools(conn, o),
    background: {
      defaultSchedule: o.schedule ?? { kind: 'interval', every: '15m' },
      cycle: (conn, sink, signal) => calendarCycle(conn, sink, signal, o),
    },
    installSteps: googleInstallSteps({
      scopes: CALENDAR_SCOPES,
      welcome:
        "Google Calendar is connected. I'll watch the next two weeks for new, moved and cancelled events and can create events or find free time for you.",
    }),
  };
}

export const googleCalendarApp: BuiltinApp = createGoogleCalendarApp();

export type { GEvent };
