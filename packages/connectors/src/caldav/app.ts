import type { BuiltinApp, ConnectionCtx, ContextSink, CycleResult, ScheduleSpec, Tool } from '@opentruffle/shared';
import { z } from 'zod';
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
import {
  EventPatchArgs,
  FreeTimeArgs,
  keepSeriesDate,
  ListEventsArgs,
  NewEventArgs,
  resolveNewTimes,
  resolvePatchTimes,
  resolveWindow,
  zoneOr,
} from './args.js';
import {
  type CalendarInfo,
  type CalObject,
  DAV_INSTALL_STEPS,
  type DavConfig,
  type DavStore,
  loadDavConfig,
  openDav,
} from './client.js';
import { type CalEvent, CalendarCursor, describeEvent, eventData, reconcile, submitChanges } from './events.js';
import { freeSlots, slotText } from './freebusy.js';
import { buildEvent, eventsOfObject, excludeOccurrence, type ObjectMeta, objectEvent, patchEvent } from './ical.js';
import { addDays, isoLocal, isValidTimeZone, systemTimeZone } from './time.js';
import { matchContacts, parseVCard } from './vcard.js';

export const CALDAV_APP_ID = 'dev.opentruffle.caldav';

export interface CaldavAppOptions {
  /** Open a DAV store (tests inject fakes). Default: tsdav over the connection's fetch. */
  connect?: (cfg: DavConfig, conn: ConnectionCtx) => Promise<DavStore>;
  /** Background schedule (default every 15 minutes). */
  schedule?: ScheduleSpec;
  /** Days ahead the background cycle watches (default 14). */
  lookaheadDays?: number;
  /** Re-list a calendar at least this often even when its CTag is unchanged (default 6 h). */
  fullRefreshMs?: number;
  /** Context items per cycle at most (default 100); further changes are reported by the next cycles. */
  maxPerCycle?: number;
  now?: () => number;
  /** The user's zone for floating times and tool input (default: the system zone). */
  timeZone?: () => string;
}

const source = (conn: ConnectionCtx) => `Calendar · ${conn.label}`;

async function withStore<T>(conn: ConnectionCtx, o: CaldavAppOptions, fn: (s: DavStore, cfg: DavConfig) => Promise<T>) {
  const cfg = await loadDavConfig(conn);
  const store = await (o.connect ?? ((c, cn) => openDav(c, cn.fetch)))(cfg, conn);
  return fn(store, cfg);
}

function pickCalendar(cals: CalendarInfo[], wanted: string | undefined, cfg: DavConfig): CalendarInfo {
  if (!cals.length) throw new ConnectorError('this account has no calendars');
  const find = (w: string) =>
    cals.find((c) => c.url === w) ??
    cals.find((c) => c.name.toLowerCase() === w.toLowerCase()) ??
    cals.find((c) => c.url.replace(/\/+$/, '').endsWith(`/${w.replace(/^\/+|\/+$/g, '')}`));
  if (wanted) {
    const hit = find(wanted);
    if (!hit)
      throw new UserInputError(`unknown calendar "${wanted}"; calendars: ${cals.map((c) => c.name).join(', ')}`);
    return hit;
  }
  for (const w of cfg.calendars) {
    const hit = find(w);
    if (hit) return hit;
  }
  return cals[0]!;
}

function watched(cals: CalendarInfo[], cfg: DavConfig): CalendarInfo[] {
  if (!cfg.calendars.length) return cals;
  const want = new Set(cfg.calendars.map((w) => w.toLowerCase()));
  return cals.filter((c) => want.has(c.name.toLowerCase()) || want.has(c.url.toLowerCase()));
}

/**
 * Resolve which calendar owns an event URL by canonicalizing both URLs and requiring identical
 * origin plus a slash-terminated path prefix (prevents prefix/path-traversal confusion).
 */
export function calendarOf(cals: CalendarInfo[], url: string): CalendarInfo | undefined {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return undefined;
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return undefined;
  if (target.username || target.password) return undefined;
  const targetPath = target.pathname;
  let best: { cal: CalendarInfo; prefixLen: number } | undefined;
  for (const c of cals) {
    let calUrl: URL;
    try {
      calUrl = new URL(c.url);
    } catch {
      continue;
    }
    if (calUrl.origin !== target.origin) continue;
    const prefix = calUrl.pathname.endsWith('/') ? calUrl.pathname : `${calUrl.pathname}/`;
    if (targetPath.startsWith(prefix) && targetPath.length > prefix.length) {
      if (!best || prefix.length > best.prefixLen) best = { cal: c, prefixLen: prefix.length };
    }
  }
  return best?.cal;
}

const zoneOf = (cal: CalendarInfo, tz: string) => (isValidTimeZone(cal.timeZone) ? cal.timeZone : tz);

function metaOf(obj: CalObject, cal: CalendarInfo, cfg: DavConfig, tz: string): ObjectMeta {
  return {
    url: obj.url,
    calendarId: cal.url,
    calendarName: cal.name,
    fallbackTz: zoneOf(cal, tz),
    ...(cfg.email ? { self: [cfg.email] } : {}),
  };
}

function eventsIn(
  objs: CalObject[],
  cal: CalendarInfo,
  cfg: DavConfig,
  tz: string,
  from: number,
  to: number,
): CalEvent[] {
  const out: CalEvent[] = [];
  for (const obj of objs) {
    try {
      out.push(...eventsOfObject(obj.data, metaOf(obj, cal, cfg, tz), from, to));
    } catch {
      // A malformed object must not hide the rest of the calendar.
    }
  }
  return out;
}

function caldavTools(conn: ConnectionCtx, o: CaldavAppOptions): Tool[] {
  const now = o.now ?? Date.now;
  const tzOf = () => o.timeZone?.() ?? systemTimeZone();
  const store = <T>(fn: (s: DavStore, cfg: DavConfig) => Promise<T>) => withStore(conn, o, fn);

  const locate = async (s: DavStore, eventId: string) => {
    const cals = await s.calendars();
    const cal = calendarOf(cals, eventId);
    if (!cal) throw new UserInputError(`"${eventId}" is not an event of this account (use the id from list_events)`);
    const obj = await s.object(cal, eventId);
    if (!obj) throw new ConnectorError(`event ${eventId} not found (deleted?)`, { status: 404 });
    return { cal, obj };
  };
  /** The event of an object (the series itself, not expanded), or one occurrence of it. */
  const eventOf = (obj: CalObject, cal: CalendarInfo, cfg: DavConfig, instance?: string) => {
    let ev: CalEvent | undefined;
    try {
      ev = objectEvent(obj.data, metaOf(obj, cal, cfg, tzOf()), instance);
    } catch (err) {
      throw new ConnectorError(`the calendar object could not be read: ${(err as Error).message}`);
    }
    if (!ev && instance !== undefined)
      throw new UserInputError(`no occurrence ${instance} of ${obj.url} (use the instance from list_events)`);
    if (!ev) throw new ConnectorError('the calendar object holds no event');
    return ev;
  };

  return [
    defineTool(conn, {
      name: 'list_calendars',
      description: 'List the calendars of this CalDAV account.',
      args: z.object({}),
      annotations: { readOnlyHint: true },
      run: () =>
        store(async (s) => {
          const cals = await s.calendars();
          return result(
            cals.map((c) => `- ${c.name}${c.timeZone ? ` (${c.timeZone})` : ''}: ${c.url}`).join('\n') ||
              'No calendars.',
            {
              calendars: cals.map((c) => ({
                id: c.url,
                name: c.name,
                ...(c.timeZone ? { time_zone: c.timeZone } : {}),
              })),
            },
          );
        }),
    }),
    defineTool(conn, {
      name: 'list_events',
      description: 'List events in a time window (default: the next 7 days) across all calendars, or one calendar.',
      args: ListEventsArgs.extend({ calendar: z.string().optional().describe('Calendar name or id; default: all') }),
      annotations: { readOnlyHint: true },
      run: (a, ctx) =>
        store(async (s, cfg) => {
          const tz = tzOf();
          const w = resolveWindow(a, tz, now());
          const all = await s.calendars();
          const cals = a.calendar ? [pickCalendar(all, a.calendar, cfg)] : all;
          const lists = await mapLimit(cals, 3, async (c) =>
            eventsIn(await s.objects(c, w), c, cfg, tz, w.start, w.end),
          );
          const q = a.query?.toLowerCase();
          const events = lists
            .flat()
            .filter((e) => e.status !== 'cancelled')
            .filter((e) => !q || [e.title, e.description, e.location].some((x) => x?.toLowerCase().includes(q)))
            .sort((x, y) => x.start - y.start)
            .slice(0, a.max_results);
          ctx.progress(`${events.length} events`);
          return result(
            events.length
              ? `${events.length} event(s) between ${isoLocal(w.start, tz)} and ${isoLocal(w.end, tz)}:\n\n${events.map((e) => `[${e.id}${e.instance ? ` instance ${e.instance}` : ''}] ${describeEvent(e, { descriptionMax: 300 })}`).join('\n\n')}`
              : `No events between ${isoLocal(w.start, tz)} and ${isoLocal(w.end, tz)}.`,
            { time_zone: tz, events: events.map(eventData) },
          );
        }),
    }),
    defineTool(conn, {
      name: 'create_event',
      description:
        'Create an event in a calendar (default: the first watched calendar). Guests are added as attendees.',
      args: NewEventArgs.extend({ calendar: z.string().optional().describe('Calendar name or id') }),
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: (a) =>
        store(async (s, cfg) => {
          const cal = pickCalendar(await s.calendars(), a.calendar, cfg);
          const t = resolveNewTimes(a, zoneOf(cal, tzOf()));
          const name = crypto.randomUUID();
          const uid = `${name}@opentruffle`;
          const ics = buildEvent({
            uid,
            title: a.title,
            ...t,
            location: a.location,
            description: a.description,
            attendees: a.attendees?.map(bareAddress),
            organizer: cfg.email,
            now: now(),
          });
          const created = await s.create(cal, `${name}.ics`, ics);
          const ev = eventOf({ url: created.url, etag: created.etag, data: ics }, cal, cfg);
          return result(`Created event ${created.url}:\n${describeEvent(ev)}`, eventData(ev));
        }),
    }),
    defineTool(conn, {
      name: 'update_event',
      description:
        'Change an event (id from list_events): title, time (moving the start keeps the duration), location, description or guests. For a recurring event pass `instance` (from list_events) to change that one occurrence; without it the whole series changes, and a new start/end only changes its time of day and duration (the series keeps its dates).',
      args: EventPatchArgs.extend({
        event_id: z.string().min(1),
        instance: z
          .string()
          .optional()
          .describe('Occurrence of a recurring event to change alone (the instance from list_events)'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: (a) =>
        store(async (s, cfg) => {
          if (a.instance !== undefined && Number.isNaN(Date.parse(a.instance)))
            throw new UserInputError('instance must be the ISO time from list_events');
          const { cal, obj } = await locate(s, a.event_id);
          const cur = eventOf(obj, cal, cfg, a.instance);
          let times = resolvePatchTimes(a, cur);
          if (times && cur.recurring && a.instance === undefined) times = keepSeriesDate(times, cur.start);
          if (
            !times &&
            a.title === undefined &&
            a.location === undefined &&
            a.description === undefined &&
            !a.add_attendees?.length &&
            !a.remove_attendees?.length
          ) {
            throw new UserInputError('nothing to change');
          }
          let ics: string;
          try {
            ics = patchEvent(obj.data, {
              title: a.title,
              times,
              location: a.location,
              description: a.description,
              addAttendees: a.add_attendees?.map(bareAddress),
              removeAttendees: a.remove_attendees?.map(bareAddress),
              instance: a.instance,
              fallbackTz: zoneOf(cal, tzOf()),
              now: now(),
            });
          } catch (err) {
            throw new UserInputError((err as Error).message);
          }
          await s.update(obj, ics);
          const ev = eventOf({ ...obj, data: ics }, cal, cfg, a.instance);
          const what = a.instance ? `the ${a.instance} occurrence of ${obj.url}` : `event ${obj.url}`;
          return result(`Updated ${what}:\n${describeEvent(ev)}`, eventData(ev));
        }),
    }),
    defineTool(conn, {
      name: 'delete_event',
      description:
        'Delete an event. For a recurring event pass `instance` (from list_events) to delete one occurrence only.',
      args: z.object({ event_id: z.string().min(1), instance: z.string().optional() }),
      annotations: { readOnlyHint: false, destructiveHint: true },
      run: (a) =>
        store(async (s) => {
          const { cal, obj } = await locate(s, a.event_id);
          if (a.instance) {
            if (Number.isNaN(Date.parse(a.instance)))
              throw new UserInputError('instance must be the ISO time from list_events');
            let ics: string;
            try {
              ics = excludeOccurrence(obj.data, a.instance, now(), zoneOf(cal, tzOf()));
            } catch (err) {
              throw new UserInputError((err as Error).message);
            }
            await s.update(obj, ics);
            return result(`Deleted the ${a.instance} occurrence of ${obj.url}.`, { id: obj.url, instance: a.instance });
          }
          await s.remove(obj);
          return result(`Deleted event ${obj.url}.`, { id: obj.url });
        }),
    }),
    defineTool(conn, {
      name: 'respond_to_invitation',
      description:
        'Accept, decline or tentatively accept an invitation stored in this calendar (needs your email address in the connection settings).',
      args: z.object({ event_id: z.string().min(1), response: z.enum(['accepted', 'declined', 'tentative']) }),
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: (a) =>
        store(async (s, cfg) => {
          if (!cfg.email) throw new UserInputError('set your email address in the connection settings first');
          const { cal, obj } = await locate(s, a.event_id);
          let ics: string;
          try {
            ics = patchEvent(obj.data, { respond: { emails: [cfg.email], status: a.response }, now: now() });
          } catch (err) {
            throw new UserInputError((err as Error).message);
          }
          await s.update(obj, ics);
          const ev = eventOf({ ...obj, data: ics }, cal, cfg);
          return result(`Responded "${a.response}" to "${ev.title}".`, eventData(ev));
        }),
    }),
    defineTool(conn, {
      name: 'find_free_time',
      description: 'Find free slots of a given length in working hours, based on the events in your calendars.',
      args: FreeTimeArgs,
      annotations: { readOnlyHint: true },
      run: (a) =>
        store(async (s, cfg) => {
          const tz = zoneOr(a.time_zone, tzOf());
          const w = resolveWindow(a, tz, now());
          const cals = watched(await s.calendars(), cfg);
          const lists = await mapLimit(cals, 3, async (c) =>
            eventsIn(await s.objects(c, w), c, cfg, tz, w.start, w.end),
          );
          const busy = lists
            .flat()
            .filter((e) => e.status !== 'cancelled' && e.selfStatus !== 'declined' && !e.allDay)
            .map((e) => ({ start: e.start, end: e.end }));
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
          return result(
            slots.length
              ? `Free slots of at least ${a.duration_minutes} min (${tz}):\n${slots.map((x) => `- ${slotText(x, tz)}`).join('\n')}`
              : `No free slot of ${a.duration_minutes} min in that window.`,
            { time_zone: tz, slots: slots.map((x) => ({ start: isoLocal(x.start, tz), end: isoLocal(x.end, tz) })) },
          );
        }),
    }),
    defineTool(conn, {
      name: 'search_contacts',
      description: "Search this account's CardDAV address books by name, email, phone or company.",
      args: z.object({ query: z.string().min(1), max_results: z.number().int().min(1).max(50).default(10) }),
      annotations: { readOnlyHint: true },
      run: (a) =>
        store(async (s) => {
          const cards = (await s.vcards()).map((v) => parseVCard(v.data));
          const hits = matchContacts(cards, a.query, a.max_results);
          if (!hits.length) return result(`No contacts match "${a.query}".`, { contacts: [] });
          return result(
            hits
              .map(
                (c) =>
                  `- ${c.name ?? '(no name)'}: ${c.emails.join(', ') || '(no email)'}${c.phones.length ? `; ${c.phones.join(', ')}` : ''}${c.organization ? ` — ${c.organization}` : ''}`,
              )
              .join('\n'),
            { contacts: hits },
          );
        }),
    }),
  ];
}

// --- background cycle ----------------------------------------------------------------------------

async function caldavCycle(
  conn: ConnectionCtx,
  sink: ContextSink,
  signal: AbortSignal,
  o: CaldavAppOptions,
): Promise<CycleResult> {
  const progress = { items: 0 };
  return guardCycle(conn, progress, signal, () =>
    withStore(conn, o, async (s, cfg) => {
      const now = (o.now ?? Date.now)();
      const tz = o.timeZone?.() ?? systemTimeZone();
      const prev = parseCursor(conn.cursor.get(), CalendarCursor);
      const windowEnd = addDays(now, o.lookaheadDays ?? 14, tz);
      const all = await s.calendars();
      const cals = watched(all, cfg);
      const markers: Record<string, string> = {};
      const listed: CalEvent[] = [];
      const refreshed = new Set<string>();
      const unreadable: ConnectorError[] = [];
      const fullEvery = o.fullRefreshMs ?? 6 * 3600_000;
      for (const c of cals) {
        if (signal.aborted) return { items: 0 };
        const before = prev?.cals?.[c.url];
        const [ctag, at] = before
          ? [before.slice(0, before.lastIndexOf('|')), Number(before.slice(before.lastIndexOf('|') + 1))]
          : [];
        if (c.ctag && ctag === c.ctag && Number.isFinite(at) && now - at! < fullEvery) {
          markers[c.url] = before!;
          continue;
        }
        let objs: CalObject[];
        try {
          objs = await s.objects(c, { start: now, end: windowEnd });
        } catch (err) {
          // One calendar the server will not list (a withdrawn share, a broken subscription) must not
          // stop the others. It gets no marker, so the next cycle tries it again.
          if (!(err instanceof ConnectorError) || err.auth || signal.aborted) throw err;
          conn.log.warn('could not read calendar; skipping it this cycle', { calendar: c.name, err: err.message });
          unreadable.push(err);
          continue;
        }
        listed.push(...eventsIn(objs, c, cfg, tz, now, windowEnd));
        refreshed.add(c.url);
        markers[c.url] = `${c.ctag ?? ''}|${now}`;
      }
      // Every calendar failed: that is the account or the server, so report it.
      if (cals.length && unreadable.length === cals.length) throw unreadable[0];
      const { changes, deferred, cursor } = await reconcile({
        prev,
        listed,
        refreshed,
        windowStart: now,
        windowEnd,
        now,
        fallbackTz: tz,
        limit: o.maxPerCycle ?? 100,
        resolveMissing: async (missing) => {
          const out = new Map<string, CalEvent | null>();
          for (const { key, snap } of missing) {
            const cal = cals.find((c) => c.url === snap.c);
            if (!cal) continue;
            try {
              const obj = await s.object(cal, snap.id);
              if (!obj) {
                out.set(key, null);
                continue;
              }
              const evs = eventsIn([obj], cal, cfg, tz, snap.s - 86_400_000, Math.max(snap.e, now) + 400 * 86_400_000);
              out.set(key, evs.find((e) => e.key === key) ?? null);
            } catch (err) {
              if (err instanceof ConnectorError && err.status === 404) out.set(key, null);
              else if (err instanceof ConnectorError && err.auth) throw err;
            }
          }
          return out;
        },
      });
      // Calendars with held-back changes are listed again next cycle even when their CTag is unchanged.
      for (const c of deferred) delete markers[c.event.calendarId];
      progress.items = await submitChanges(sink, changes, {
        appId: conn.appId,
        source: source(conn),
        now,
        idPrefix: 'caldav',
        signal,
      });
      if (signal.aborted) return { items: progress.items };
      return { items: progress.items, cursor: JSON.stringify({ ...cursor, cals: markers }) };
    }),
  );
}

export function createCaldavApp(o: CaldavAppOptions = {}): BuiltinApp {
  return {
    manifest: {
      manifest_version: 1,
      bundle_id: CALDAV_APP_ID,
      name: 'Calendar (CalDAV)',
      version: '1.0.0',
      description:
        'Calendars and contacts over CalDAV/CardDAV (iCloud, Fastmail, Nextcloud, Radicale, …): list, create and change events, find free time; upcoming and changed events feed the Home feed.',
      phosphor_icon: 'Calendar',
      connections: 'multi',
      permissions_default: 'read_only',
      categories: ['calendar', 'contacts'],
      requires_internet: true,
    },
    foreground: (conn) => caldavTools(conn, o),
    background: {
      defaultSchedule: o.schedule ?? { kind: 'interval', every: '15m' },
      cycle: (conn, sink, signal) => caldavCycle(conn, sink, signal, o),
    },
    installSteps: DAV_INSTALL_STEPS,
  };
}

export const caldavApp: BuiltinApp = createCaldavApp();
