import type { JobCtx } from '@opentruffle/shared';
import { z } from 'zod';
import { type CalendarEvent, type EventsSource, safeHttpUrl } from './calendar.js';
import type { CardRepo } from './cards/repo.js';
import { completeJson, type ProactiveContext, stateGet, stateSet, userTimeZone } from './context.js';
import { errorMessage, HOUR, localHHMM, MINUTE, truncate } from './util.js';

/**
 * Meeting prep (§4.8 system automation): every few minutes, calendar events with attendees that
 * start within LEAD_MS get a briefing card (kind `event`) with what memory knows about the
 * attendees and topic, plus a "Join to take notes" action (see joinHref). Each event is prepared
 * once (re-prepared if it was rescheduled), and the user gets a push notification.
 */

/** T−15 min, plus the check interval so an event is never missed between two checks. */
export const LEAD_MS = 15 * MINUTE;
export const CHECK_EVERY = '5m';
const CHECK_SLACK_MS = 5 * MINUTE;
const RELATED_LIMIT = 8;

const MeetingBrief = z.object({
  brief: z.string(),
  talking_points: z.array(z.string()).max(8).default([]),
});

export const meetingCardKey = (eventKey: string) => `meeting-prep:${eventKey}`;
const preparedKey = (eventKey: string) => `meeting_prep:${eventKey}`;

export interface MeetingPrepReport {
  checked: number;
  prepared: string[];
}

export interface MeetingPrep {
  run(o?: { signal?: AbortSignal }): Promise<MeetingPrepReport>;
  job(payload: unknown, jctx: JobCtx): Promise<MeetingPrepReport>;
  /** Prepare one event now (tests, manual). */
  prepare(ev: CalendarEvent, o?: { signal?: AbortSignal }): Promise<string>;
}

/**
 * The "Join to take notes" link: the Home route (which the PWA serves) with a `meeting=start`
 * request carrying the MeetingCreate fields (`mode`, `title`, `calendar_event_id`). The PWA's Home
 * view (views/home/MeetingStartDialog.tsx) reads it and asks for one click to start recording
 * (capture needs a user gesture), then creates the meeting with those fields (`POST /meetings`),
 * so its notes are tied to the calendar event. The convention is not in shared/cards.ts's
 * CardAction href rules (a contract gap), so both ends name it here and in web/views/home.
 */
export const MEETING_START_PATH = '/';

export function joinHref(ev: CalendarEvent): string {
  const q = new URLSearchParams({
    meeting: 'start',
    mode: safeHttpUrl(ev.url) ? 'online' : 'in_person',
    title: ev.title,
    calendar_event_id: ev.key,
  });
  return `${MEETING_START_PATH}?${q.toString()}`;
}

export function createMeetingPrep(ctx: ProactiveContext, cards: CardRepo, events: EventsSource): MeetingPrep {
  const { clock, log, retriever, notifier } = ctx;

  const related = async (ev: CalendarEvent, signal?: AbortSignal): Promise<string[]> => {
    const names = (ev.attendees ?? []).map((a) => a.name).join(', ');
    const q = `${ev.title}${names ? ` with ${names}` : ''}`;
    try {
      const hits = await retriever.search(q, { limit: RELATED_LIMIT, rerank: false });
      if (signal?.aborted) return [];
      return hits.map((h) => `- ${truncate(h.text.replace(/\s+/g, ' '), 300)}`);
    } catch (err) {
      log.warn('meeting prep retrieval failed', { event: ev.key, err: errorMessage(err) });
      return [];
    }
  };

  const prepare = async (ev: CalendarEvent, o: { signal?: AbortSignal } = {}): Promise<string> => {
    // Event URLs are untrusted (invites from anyone): only http(s) links become card links.
    const url = safeHttpUrl(ev.url);
    const zone = userTimeZone(ctx);
    const notes = await related(ev, o.signal);
    const when = `${localHHMM(ev.starts_at, zone)}${ev.ends_at ? `–${localHHMM(ev.ends_at, zone)}` : ''}`;
    const attendees = (ev.attendees ?? []).map((a) => `${a.name}${a.email ? ` <${a.email}>` : ''}`);
    let body: string;
    try {
      const out = await completeJson(ctx, MeetingBrief, {
        name: 'meeting_prep',
        system: ctx.prompts['meeting-prep'],
        user: [
          `Meeting: ${ev.title}`,
          `When: ${when} (${zone})`,
          ev.location ? `Where: ${ev.location}` : null,
          attendees.length ? `Attendees: ${attendees.join('; ')}` : null,
          '',
          'Related notes:',
          notes.length ? notes.join('\n') : '(nothing found)',
        ]
          .filter((l) => l !== null)
          .join('\n'),
        ...(o.signal ? { signal: o.signal } : {}),
        maxTokens: 600,
      });
      body = out.brief.trim();
      if (out.talking_points.length) body += `\n\n${out.talking_points.map((t) => `- ${t}`).join('\n')}`;
    } catch (err) {
      // The meeting is imminent: a card without the model's brief beats no card.
      log.warn('meeting brief generation failed', { event: ev.key, err: errorMessage(err) });
      body = notes.length ? `Related notes:\n${notes.slice(0, 4).join('\n')}` : 'Starts soon.';
    }
    const card = cards.upsert(
      {
        kind: 'event',
        app_id: ev.app_id,
        title: `Up next: ${truncate(ev.title, 120)}`,
        body: truncate(body, 1500),
        data: {
          title: ev.title,
          starts_at: ev.starts_at,
          ...(ev.ends_at !== undefined ? { ends_at: ev.ends_at } : {}),
          ...(ev.location ? { location: ev.location } : {}),
          ...(url ? { url } : {}),
          ...(ev.attendees?.length ? { attendees: ev.attendees } : {}),
        },
        actions: [
          {
            type: 'navigate',
            id: 'join',
            label: 'Join to take notes',
            style: 'primary',
            icon: 'microphone',
            href: joinHref(ev),
          },
          ...(url ? [{ type: 'navigate' as const, id: 'open', label: 'Open meeting link', href: url }] : []),
        ],
        priority: 85,
        dedupe_key: meetingCardKey(ev.key),
        expires_at: ev.ends_at ?? ev.starts_at + HOUR,
        source_context_ids: ev.context_item_id ? [ev.context_item_id] : [],
      },
      { urgency: 'high' },
    );
    stateSet(ctx, preparedKey(ev.key), { starts_at: ev.starts_at, card_id: card.id, at: clock.now() });
    void notifier
      .notify({
        title: `${truncate(ev.title, 80)} at ${localHHMM(ev.starts_at, zone)}`,
        body: truncate(body.split('\n')[0] ?? '', 160),
        urgency: 'normal',
        link: `/?card=${encodeURIComponent(card.id)}`,
        tag: `meeting:${ev.key}`,
      })
      .catch((err: unknown) => log.warn('meeting prep notification failed', { err: errorMessage(err) }));
    return card.id;
  };

  const api: MeetingPrep = {
    prepare,
    async run(o = {}) {
      const now = clock.now();
      const upcoming = await events.between(now, now + LEAD_MS + CHECK_SLACK_MS);
      const report: MeetingPrepReport = { checked: upcoming.length, prepared: [] };
      for (const ev of upcoming) {
        if (o.signal?.aborted) break;
        if (!ev.attendees?.length) continue;
        if (ev.starts_at - now > LEAD_MS) continue; // next check catches it at T−15
        const done = stateGet<{ starts_at: number }>(ctx, preparedKey(ev.key));
        if (done && done.starts_at === ev.starts_at) continue;
        try {
          report.prepared.push(await prepare(ev, o.signal ? { signal: o.signal } : {}));
        } catch (err) {
          log.warn('meeting prep failed', { event: ev.key, err: errorMessage(err) });
        }
      }
      return report;
    },
    async job(_payload, jctx) {
      return api.run({ signal: jctx.signal });
    },
  };
  return api;
}
