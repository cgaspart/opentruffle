import { type ContextItem, EventCardData } from '@opentruffle/shared';
import type { z } from 'zod';
import type { ProactiveContext } from './context.js';
import { rowToItem } from './ingest.js';
import { DAY, isRecord } from './util.js';

/**
 * Calendar events for the morning briefing and meeting prep (§4.8). There is no dedicated
 * calendar contract between connectors and proactive, so events are read from ingested context
 * items: a calendar connector submits each event as a context item whose content is (or
 * contains, in a ```json fence) a JSON object shaped like the `event` card data —
 * `{title, starts_at, ends_at?, location?, url?, attendees?: [{name, email?, status?}]}` — with an
 * optional `id`, `status: 'cancelled'`, or the same object under an `event` key. Re-submitting the
 * item with the same external id (a reschedule) replaces it. Times are Unix ms (seconds and ISO
 * strings are accepted). A different source can be injected (ProactiveOptions.events).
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
    const attendees = Array.isArray(ev.attendees)
      ? ev.attendees
          .map((a) => {
            if (typeof a === 'string') return { name: a };
            if (!isRecord(a)) return null;
            const name = typeof a.name === 'string' ? a.name : typeof a.email === 'string' ? a.email : null;
            if (!name) return null;
            const status = typeof a.status === 'string' && STATUSES.has(a.status) ? a.status : undefined;
            return {
              name,
              ...(typeof a.email === 'string' ? { email: a.email } : {}),
              ...(status ? { status } : {}),
            };
          })
          .filter((a): a is NonNullable<typeof a> => a !== null)
      : undefined;
    const endsAt = toMs(ev.ends_at ?? ev.end);
    const parsed = EventCardData.safeParse({
      title,
      starts_at: startsAt,
      ...(endsAt !== undefined ? { ends_at: endsAt } : {}),
      ...(typeof ev.location === 'string' ? { location: ev.location } : {}),
      ...(typeof ev.url === 'string' ? { url: ev.url } : {}),
      ...(typeof ev.change === 'string' ? { change: ev.change } : {}),
      ...(attendees?.length ? { attendees } : {}),
    });
    if (!parsed.success) continue;
    const id = typeof ev.id === 'string' || typeof ev.id === 'number' ? String(ev.id) : (item.external_id ?? item.id);
    return { ...parsed.data, key: `${item.app_id}:${id}`, app_id: item.app_id, context_item_id: item.id };
  }
  return null;
}

/** The default EventsSource: calendar events found in ingested context items. */
export function contextItemEvents(ctx: Pick<ProactiveContext, 'db' | 'clock'>): EventsSource {
  return {
    async between(from, to) {
      const rows = ctx.db
        .prepare<Parameters<typeof rowToItem>[0]>(
          `SELECT id, app_id, connection_id, external_id, content, uris, priority, occurred_at, ingested_at, triage,
                  triaged_at, node_id, content_hash
           FROM context_items WHERE content LIKE '%"start%' AND ingested_at >= ?
           ORDER BY ingested_at DESC, id DESC LIMIT ?`,
        )
        .all(ctx.clock.now() - LOOKBACK_MS, MAX_CANDIDATES);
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
