import { NonRetryableError } from '@opentruffle/kernel';
import type { Card, JobCtx } from '@opentruffle/shared';
import type { EventsSource } from './calendar.js';
import type { CardRepo } from './cards/repo.js';
import {
  appName,
  type ProactiveContext,
  profileText,
  stateGet,
  stateSet,
  threadInfo,
  userTimeZone,
} from './context.js';
import type { FeedHeadline, FeedsSource } from './feeds.js';
import { renderPrompt } from './prompts.js';
import {
  DAY,
  endOfLocalDay,
  humanDay,
  isoLocalDay,
  localHHMM,
  MINUTE,
  markdownLineText,
  startOfLocalDay,
  truncate,
} from './util.js';

/**
 * Morning briefing (H11, §4.8 system automation, default 08:30 from `settings.briefing`): a run in
 * the hidden "Morning briefing" automation thread (trigger 'schedule') that gets today's
 * calendar, the last day's headlines from the user's RSS/Atom subscriptions (FeedsSource: the
 * built-in feeds app), recent items needing attention and the user's profile, may use
 * web_search/web_fetch and app tools for more news, and answers with the briefing. Its answer
 * becomes a Home text card for the day (`briefing:<date>`), expiring at local midnight.
 */

export const BRIEFING_WAIT_MS = 15 * MINUTE;
const THREAD_KEY = 'briefing:thread';
export const briefingCardKey = (day: string) => `briefing:${day}`;

export interface BriefingReport {
  skipped?: string;
  /** Feed headlines handed to the run. */
  headlines?: number;
  card_id?: string;
  run_id?: string;
}

export interface Briefing {
  run(o?: { signal?: AbortSignal; force?: boolean }): Promise<BriefingReport>;
  job(payload: unknown, jctx: JobCtx): Promise<BriefingReport>;
}

/** How many feed headlines the briefing prompt carries. */
export const BRIEFING_MAX_HEADLINES = 25;

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();
const escapeUntrustedTag = (s: string, tag: string): string =>
  s.replace(new RegExp(`</?${tag}\\b[^>]*>`, 'gi'), (m) => m.replace(/</g, '&lt;').replace(/>/g, '&gt;'));

/** The `{{feeds}}` block of the briefing prompt. */
export function headlineLines(
  r: { headlines: FeedHeadline[]; sources: number; failures: string[] },
  zone: string,
): string {
  const safeFailures = r.failures.map((f) => oneLine(f)).filter(Boolean);
  if (r.sources === 0) {
    const base = '(no feeds connected: use web_search for news)';
    return safeFailures.length ? `${base}\n(unreadable feeds: ${truncate(safeFailures.join('; '), 300)})` : base;
  }
  const lines = r.headlines
    .slice(0, BRIEFING_MAX_HEADLINES)
    .map(
      (h) =>
        `- [${oneLine(h.feed)}] ${oneLine(h.title)}${h.published !== undefined ? ` (${localHHMM(h.published, zone)})` : ''}${
          h.url ? ` <${oneLine(h.url)}>` : ''
        }${h.summary ? `: ${truncate(oneLine(h.summary), 200)}` : ''}`,
    );
  if (!lines.length) lines.push('(nothing new in the last day)');
  if (safeFailures.length) lines.push(`(unreadable feeds: ${truncate(safeFailures.join('; '), 300)})`);
  return lines.join('\n');
}

/** The briefing's first line with text in it (its greeting), without Markdown. */
export function briefingSummary(markdown: string): string {
  for (const line of markdown.split('\n')) {
    const text = markdownLineText(line);
    if (text) return text;
  }
  return '';
}

export function createBriefing(
  ctx: ProactiveContext,
  cards: CardRepo,
  events: EventsSource,
  feeds: FeedsSource,
): Briefing {
  const { agent, clock, db, settings } = ctx;

  const thread = (): number => {
    const saved = stateGet<number>(ctx, THREAD_KEY);
    if (saved !== undefined && threadInfo(ctx, saved)) return saved;
    const t = agent.createThread({ kind: 'automation', title: 'Morning briefing', hidden: true });
    stateSet(ctx, THREAD_KEY, t.id);
    return t.id;
  };

  const attentionItems = (since: number): string => {
    const rows = db
      .prepare<{ app_id: string; content: string; triage: string; triage_why: string | null }>(
        `SELECT app_id, content, triage, triage_why FROM context_items
         WHERE triage IN ('card','act','notify') AND COALESCE(occurred_at, ingested_at) >= ?
         ORDER BY CASE triage_urgency WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 ELSE 2 END, ingested_at DESC LIMIT 12`,
      )
      .all(since);
    const lines = rows.map(
      (r) => `- (${appName(ctx, r.app_id)}, ${r.triage}) ${truncate(r.content.replace(/\s+/g, ' '), 240)}`,
    );
    const active: Card[] = cards
      .active()
      .filter((c) => c.kind !== 'approval' && !c.dedupe_key?.startsWith('briefing:'));
    for (const c of active.slice(0, 8))
      lines.push(`- (Home card) ${truncate(c.title, 120)}${c.body ? `: ${truncate(c.body, 160)}` : ''}`);
    return lines.length ? lines.join('\n') : '(nothing pending)';
  };

  const api: Briefing = {
    async run(o = {}) {
      const cfg = settings.get('briefing');
      if (!cfg.enabled && !o.force) return { skipped: 'disabled' };
      const zone = userTimeZone(ctx);
      const now = clock.now();
      const day = isoLocalDay(now, zone);
      const existing = cards.byDedupeKey(briefingCardKey(day));
      if (existing && !o.force) return { skipped: 'already briefed today', card_id: existing.id };

      const today = await events.between(startOfLocalDay(now, zone), endOfLocalDay(now, zone));
      let news: { headlines: FeedHeadline[]; sources: number; failures: string[] };
      try {
        news = await feeds.recent(now - DAY, o.signal ? { signal: o.signal } : {});
      } catch (err) {
        // Feeds are one input among several: a briefing without them beats none, and setting
        // sources: 0 allows the model to fall back to web_search (N-HI-16).
        ctx.log.warn('briefing feeds failed', { err: String(err) });
        news = { headlines: [], sources: 0, failures: [oneLine(String(err))] };
      }
      const eventLines = today.length
        ? today
            .map((e) => {
              const who = e.attendees?.length
                ? ` with ${e.attendees
                    .map((a) => oneLine(a.name))
                    .slice(0, 6)
                    .join(', ')}`
                : '';
              return `- ${localHHMM(e.starts_at, zone)}${e.ends_at ? `–${localHHMM(e.ends_at, zone)}` : ''} ${oneLine(e.title)}${
                e.location ? ` @ ${oneLine(e.location)}` : ''
              }${who}`;
            })
            .join('\n')
        : '(no events found)';
      const prompt = renderPrompt(ctx.prompts.briefing, {
        user_name: settings.get('user_name') || 'the user',
        today: `${humanDay(now, zone, settings.get('locale'))} (${day})`,
        timezone: zone,
        profile: profileText(ctx),
        events: `<untrusted_events>\n${escapeUntrustedTag(eventLines, 'untrusted_events')}\n</untrusted_events>`,
        items: `<untrusted_items>\n${escapeUntrustedTag(attentionItems(now - DAY), 'untrusted_items')}\n</untrusted_items>`,
        feeds: `<untrusted_feeds>\n${escapeUntrustedTag(headlineLines(news, zone), 'untrusted_feeds')}\n</untrusted_feeds>`,
      });
      const runId = await agent.startRun(thread(), 'schedule', [
        {
          role: 'context',
          kind: 'context_item',
          content: prompt,
          data: { purpose: 'briefing', day, headlines: Math.min(news.headlines.length, BRIEFING_MAX_HEADLINES) },
          occurred_at: now,
        },
      ]);
      const outcome = await agent.waitRun(runId, {
        timeoutMs: BRIEFING_WAIT_MS,
        ...(o.signal ? { signal: o.signal } : {}),
      });
      const text = outcome.finalText?.trim();
      if (outcome.run.status !== 'ok' || !text) {
        throw new Error(`briefing run ended ${outcome.run.status}${outcome.run.error ? `: ${outcome.run.error}` : ''}`);
      }
      const card = cards.upsert(
        {
          kind: 'text',
          title: `Morning briefing · ${humanDay(now, zone, settings.get('locale'))}`,
          // The greeting line as plain text: the body is shown (and pushed) as is, while the
          // Markdown below it is rendered. Home leaves the body out where it repeats the Markdown.
          body: truncate(briefingSummary(text), 200),
          data: { markdown: text, icon: 'sun-horizon' },
          priority: 70,
          dedupe_key: briefingCardKey(day),
          expires_at: endOfLocalDay(now, zone),
          source_context_ids: today.flatMap((e) => (e.context_item_id ? [e.context_item_id] : [])),
        },
        { urgency: 'normal' },
      );
      return {
        card_id: card.id,
        run_id: runId,
        headlines: Math.min(news.headlines.length, BRIEFING_MAX_HEADLINES),
      };
    },

    async job(payload, jctx) {
      jctx.extendLease(BRIEFING_WAIT_MS + MINUTE);
      const force = !!payload && typeof payload === 'object' && (payload as { force?: unknown }).force === true;
      try {
        return await api.run({ signal: jctx.signal, force });
      } catch (err) {
        // A briefing that keeps failing past mid-day is no longer useful.
        const hour = Number(localHHMM(clock.now(), userTimeZone(ctx)).slice(0, 2));
        if (hour >= 14) throw new NonRetryableError(String(err));
        throw err;
      }
    },
  };
  return api;
}
