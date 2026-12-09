import {
  CALENDAR_LIST_EVENTS_TOOL,
  type CalendarListEventsArgs,
  type ContextItem,
  EventCardData,
  THREAD_IDS,
} from '@opentruffle/shared';
import type { z } from 'zod';
import { type ProactiveContext, userTimeZone } from './context.js';
import { rowToItem } from './ingest.js';
import { readOnlyTools } from './tool-index.js';
import { DAY, errorMessage, isRecord, truncate, zonedTime } from './util.js';

/**
 * Calendar events for the morning briefing and meeting prep (§4.8).
 *
 * The calendar events API is the shared calendar tool contract (shared/apps.ts): every connected,
 * read-only `CALENDAR_LIST_EVENTS_TOOL` in the tool index (the CalDAV and Google Calendar
 * connectors) is called through AgentApi.callTool (trigger 'proactive') with
 * `CalendarListEventsArgs` for the window, and its `CalendarListEventsResult` (`data.events[]` of
 * `CalendarEventRecord`) is read. The reader stays lenient (one malformed event is skipped, not the
 * whole listing), since third-party apps can expose a tool with the same name.
 *
 * Context items that carry an event as JSON (content that is, or contains in a ```json fence,
 * `{title, starts_at, ends_at?, location?, url?, attendees?}`, optionally under an `event` key) are
 * merged in as a fallback for apps without such a tool (container apps, fixtures): those apps only
 * submit ContextItemDrafts, which carry text, not structured data. A different source can be
 * injected (ProactiveOptions.events).
 *
 * Event URLs come from untrusted data and end up as card links: only http(s) URLs are kept.
 */

export type CalendarEventData = z.infer<typeof EventCardData>;

export interface CalendarEvent extends CalendarEventData {
  /** Stable identity across re-ingests (`<app>:<event id>`). */
  key: string;
  app_id: string;
  context_item_id?: string;
}

export interface EventsSource {
  /** Events starting in `[from, to)`, ascending. */
  between(from: number, to: number): Promise<CalendarEvent[]>;
}

/** How far back ingested calendar items are considered. */
const LOOKBACK_MS = 120 * DAY;
const MAX_CANDIDATES = 3000;

function toMs(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e11 ? Math.round(v * 1000) : Math.round(v);
  if (typeof v === 'string' && v.trim()) {
    const t = Date.parse(v);
    return Number.isNaN(t) ? undefined : t;
  }
  return undefined;
}

function jsonCandidates(content: string): unknown[] {
  const out: unknown[] = [];
  const t = content.trim();
  const tryParse = (s: string) => {
    try {
      out.push(JSON.parse(s));
    } catch {
      // not JSON
    }
  };
  if (t.startsWith('{')) tryParse(t);
  for (const m of t.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) tryParse(m[1]!.trim());
  return out;
}

const STATUSES = new Set(['accepted', 'declined', 'tentative', 'needs_action']);

/** `url` when it is an absolute http(s) URL, else undefined (no javascript:, data:, relative …). */
export function safeHttpUrl(url: unknown): string | undefined {
  if (typeof url !== 'string' || !url.trim()) return undefined;
  try {
    const u = new URL(url.trim());
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

type Attendee = NonNullable<CalendarEventData['attendees']>[number];

function parseAttendees(v: unknown): Attendee[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: Attendee[] = [];
  for (const a of v) {
    if (typeof a === 'string') {
      if (a.trim()) out.push({ name: a });
      continue;
    }
    if (!isRecord(a)) continue;
    const name = typeof a.name === 'string' && a.name.trim() ? a.name : typeof a.email === 'string' ? a.email : null;
    if (!name) continue;
    const status = typeof a.status === 'string' && STATUSES.has(a.status) ? a.status : undefined;
    out.push({
      name,
      ...(typeof a.email === 'string' ? { email: a.email } : {}),
      ...(status ? { status: status as Attendee['status'] } : {}),
    } as Attendee);
  }
  return out;
}

/** The calendar event a context item carries, if any. */
export function parseCalendarItem(
  item: Pick<ContextItem, 'id' | 'app_id' | 'external_id' | 'content'>,
): CalendarEvent | null {
  for (const cand of jsonCandidates(item.content)) {
    if (!isRecord(cand)) continue;
    const ev = isRecord(cand.event) ? cand.event : cand;
    if (typeof ev.status === 'string' && ev.status.toLowerCase() === 'cancelled') return null;
    const startsAt = toMs(ev.starts_at ?? ev.start);
    const title = typeof ev.title === 'string' ? ev.title : typeof ev.summary === 'string' ? ev.summary : undefined;
    if (startsAt === undefined || !title) continue;
    const attendees = parseAttendees(ev.attendees);
    const endsAt = toMs(ev.ends_at ?? ev.end);
    const parsed = EventCardData.safeParse({
      title,
      starts_at: startsAt,
      ...(endsAt !== undefined ? { ends_at: endsAt } : {}),
      ...(typeof ev.location === 'string' ? { location: ev.location } : {}),
      ...(safeHttpUrl(ev.url) ? { url: safeHttpUrl(ev.url) } : {}),
      ...(typeof ev.change === 'string' ? { change: ev.change } : {}),
      ...(attendees?.length ? { attendees } : {}),
    });
    if (!parsed.success) continue;
    const id = typeof ev.id === 'string' || typeof ev.id === 'number' ? String(ev.id) : (item.external_id ?? item.id);
    return { ...parsed.data, key: `${item.app_id}:${id}`, app_id: item.app_id, context_item_id: item.id };
  }
  return null;
}

/**
 * App ids whose context items may supply JSON fallback events. Only ids no installed app can hold:
 * a bundle id has a dot (`AppManifest.bundle_id`), these do not, so they are the dev world's and
 * the fixtures' calendars. A reverse-DNS id must not be listed unless it is a built-in's (the
 * installer reserves those, packages/apps installer.ts `refuseReservedId`), and the built-in
 * calendars are not listed either: they answer `list_events`, and their context items are prose
 * that quotes the invite's description, where a sender could plant a JSON event.
 */
export const TRUSTED_CALENDAR_APP_IDS: readonly string[] = ['google-calendar', 'caldav', 'gcal'];

/** The default EventsSource: calendar events found in ingested context items from trusted calendar apps only. */
export function contextItemEvents(
  ctx: Pick<ProactiveContext, 'db' | 'clock'>,
  allowedAppIds: readonly string[] = TRUSTED_CALENDAR_APP_IDS,
): EventsSource {
  return {
    async between(from, to) {
      if (allowedAppIds.length === 0) return [];
      const rows = ctx.db
        .prepare<Parameters<typeof rowToItem>[0]>(
          `SELECT id, app_id, connection_id, external_id, content, uris, priority, occurred_at, ingested_at, triage,
                  triaged_at, node_id, content_hash
           FROM context_items WHERE app_id IN (${allowedAppIds.map(() => '?').join(', ')}) AND content LIKE '%"start%' AND ingested_at >= ?
           ORDER BY ingested_at DESC, id DESC LIMIT ?`,
        )
        .all(...allowedAppIds, ctx.clock.now() - LOOKBACK_MS, MAX_CANDIDATES);
      const byKey = new Map<string, CalendarEvent>();
      for (const r of rows) {
        const ev = parseCalendarItem(rowToItem(r));
        if (!ev || byKey.has(ev.key)) continue; // newest ingest wins
        byKey.set(ev.key, ev);
      }
      return [...byKey.values()]
        .filter((e) => e.starts_at >= from && e.starts_at < to)
        .sort((a, b) => a.starts_at - b.starts_at);
    },
  };
}

// ---------------------------------------------------------------------------
// Calendar tools (list_events of connected calendar apps)
// ---------------------------------------------------------------------------

/** Bare name of the calendar connectors' read-only event listing tool. */
export const LIST_EVENTS_TOOL = CALENDAR_LIST_EVENTS_TOOL;
const LIST_EVENTS_MAX = 250;

/** `2026-12-08` (all-day) or an ISO date-time → Unix ms (all-day dates at local midnight of `tz`). */
function eventTime(v: unknown, tz: string): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return toMs(v);
  if (typeof v !== 'string') return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v.trim());
  if (m) return zonedTime(Number(m[1]), Number(m[2]), Number(m[3]), 0, 0, tz);
  return toMs(v);
}

/** Events from one `list_events` result (`data.events[]`), keyed per app and connection. */
export function parseListEvents(
  data: unknown,
  source: { app_id: string; connection_id: string | null },
  tz: string,
): CalendarEvent[] {
  if (!isRecord(data) || !Array.isArray(data.events)) return [];
  const zone = typeof data.time_zone === 'string' ? data.time_zone : tz;
  const out: CalendarEvent[] = [];
  for (const e of data.events) {
    if (!isRecord(e)) continue;
    if (typeof e.status === 'string' && e.status.toLowerCase() === 'cancelled') continue;
    if (e.your_response === 'declined') continue;
    const evZone = typeof e.time_zone === 'string' ? e.time_zone : zone;
    let startsAt: number | undefined;
    let endsAt: number | undefined;
    try {
      startsAt = eventTime(e.start ?? e.starts_at, evZone);
      endsAt = eventTime(e.end ?? e.ends_at, evZone);
    } catch {
      continue; // unknown zone
    }
    const title = typeof e.title === 'string' && e.title.trim() ? e.title : '(no title)';
    if (startsAt === undefined) continue;
    const id = typeof e.id === 'string' || typeof e.id === 'number' ? String(e.id) : `${title}@${startsAt}`;
    const instance = typeof e.instance === 'string' ? `#${e.instance}` : '';
    // The meeting link: a conference URL (the event's own `url` is often the provider's API resource).
    const url = safeHttpUrl(e.conference_url) ?? safeHttpUrl(e.html_link);
    const attendees = parseAttendees(e.attendees);
    const parsed = EventCardData.safeParse({
      title: truncate(title, 500),
      starts_at: startsAt,
      ...(endsAt !== undefined && endsAt >= startsAt ? { ends_at: endsAt } : {}),
      ...(typeof e.location === 'string' && e.location.trim() ? { location: e.location } : {}),
      ...(url ? { url } : {}),
      ...(attendees?.length ? { attendees } : {}),
    });
    if (!parsed.success) continue;
    out.push({
      ...parsed.data,
      key: `${source.app_id}:${source.connection_id ?? '-'}:${id}${instance}`,
      app_id: source.app_id,
    });
  }
  return out;
}

const isoUtc = (ms: number) => new Date(ms).toISOString();

/** The default tool-backed EventsSource: every connected calendar's `list_events`. */
export function calendarToolEvents(
  ctx: Pick<ProactiveContext, 'db' | 'clock' | 'agent' | 'log' | 'settings'>,
): EventsSource {
  return {
    async between(from, to) {
      if (to <= from) return [];
      const tz = userTimeZone(ctx);
      const tools = readOnlyTools(ctx.db, { name: LIST_EVENTS_TOOL });
      const lists = await Promise.all(
        tools.map(async (t) => {
          try {
            const args: CalendarListEventsArgs = { start: isoUtc(from), end: isoUtc(to), max_results: LIST_EVENTS_MAX };
            const res = await ctx.agent.callTool(t.qualified_name, args, {
              runId: `calendar:${ctx.clock.now()}`,
              threadId: THREAD_IDS.system,
              trigger: 'proactive',
            });
            if ('approval' in res) return [];
            if (res.isError) {
              ctx.log.warn('calendar listing failed', { tool: t.qualified_name, err: truncate(res.content, 300) });
              return [];
            }
            return parseListEvents(res.data, { app_id: t.app_id, connection_id: t.connection_id }, tz);
          } catch (err) {
            ctx.log.warn('calendar listing failed', { tool: t.qualified_name, err: errorMessage(err) });
            return [];
          }
        }),
      );
      return lists.flat().filter((e) => e.starts_at >= from && e.starts_at < to);
    },
  };
}

/** Merge sources: events from earlier sources win; the same title at the same start is one event. */
export function mergeEvents(...sources: EventsSource[]): EventsSource {
  return {
    async between(from, to) {
      const seen = new Set<string>();
      const out: CalendarEvent[] = [];
      for (const src of sources) {
        for (const e of await src.between(from, to)) {
          const same = `${e.title.trim().toLowerCase()}|${e.starts_at}`;
          if (seen.has(e.key) || seen.has(same)) continue;
          seen.add(e.key);
          seen.add(same);
          out.push(e);
        }
      }
      return out.sort((a, b) => a.starts_at - b.starts_at);
    },
  };
}

/** The default EventsSource: connected calendars' tools, then JSON events in context items. */
export function defaultEvents(
  ctx: Pick<ProactiveContext, 'db' | 'clock' | 'agent' | 'log' | 'settings'>,
): EventsSource {
  return mergeEvents(calendarToolEvents(ctx), contextItemEvents(ctx));
}
