import { RetryAfterError } from '@opentruffle/kernel';
import { JOB_TYPES, type JobCtx } from '@opentruffle/shared';
import { z } from 'zod';
import type { CardRepo } from './cards/repo.js';
import { appName, completeJson, type ProactiveContext, stateGet, stateSet, userTimeZone } from './context.js';
import type { Ingest } from './ingest.js';
import { renderPrompt } from './prompts.js';
import { DAY, errorMessage, localStamp, MINUTE, truncate } from './util.js';

/**
 * Onboarding research (H10): when a connection is added (`app.installed` with a connection id),
 * a job waits for the connection's first background cycles, then reads its last 90 days of
 * context items. The items go to the reflector in batches (`memory.reflect` with
 * `context_item_ids`), which writes profile entries, memories and entities; a summary of the
 * history becomes the "I've been getting to know you from …" Home card, which lists every
 * connection researched recently.
 */

export const RESEARCH_DELAY_MS = 10 * MINUTE;
export const RESEARCH_WINDOW_MS = 90 * DAY;
/** Waits for the first items before giving up (each RESEARCH_DELAY_MS apart). */
export const RESEARCH_MAX_WAITS = 6;
const MAX_ITEMS = 1000;
const REFLECT_BATCH = 200;
const SAMPLE_ITEMS = 60;
const SAMPLE_CHARS = 400;
/** Connections researched within a week share one card; a later wave gets a fresh card. */
export const onboardingCardKey = (started: number) => `onboarding:research:${started}`;

const ResearchPayload = z.object({ connection_id: z.string().min(1), app_id: z.string().optional() });
const ResearchSummary = z.object({
  summary: z.string(),
  highlights: z.array(z.string()).max(10).default([]),
});

interface ResearchState {
  status: 'done' | 'empty';
  at: number;
  items: number;
  app_id: string;
  summary?: string;
}

interface CardState {
  apps: string[];
  summaries: { app: string; summary: string; highlights: string[] }[];
  at: number;
  /** When this onboarding wave started (part of the card's dedupe key). */
  started: number;
}

export const researchKey = (connectionId: string) => `onboarding:${connectionId}`;

export interface OnboardingResearchReport {
  connection_id: string;
  items: number;
  reflect_jobs: number;
  card_id?: string;
  skipped?: string;
}

export interface OnboardingResearch {
  /** Enqueue research for a new connection (deduped per connection). */
  enqueue(connectionId: string, appId?: string, o?: { delayMs?: number }): string;
  job(payload: unknown, jctx: JobCtx): Promise<OnboardingResearchReport>;
  /** Listen for `app.installed`; returns the unsubscribe function. */
  watch(): () => void;
}

function englishList(xs: string[]): string {
  if (xs.length <= 1) return xs[0] ?? '';
  return `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`;
}

export function createOnboardingResearch(ctx: ProactiveContext, cards: CardRepo, ingest: Ingest): OnboardingResearch {
  const { db, clock, jobs, bus, log } = ctx;

  const appOf = (connectionId: string, fallback?: string): string => {
    try {
      const r = db.prepare<{ app_id: string }>('SELECT app_id FROM connections WHERE id = ?').get(connectionId);
      if (r) return r.app_id;
    } catch {
      // connections table unavailable
    }
    const item = db
      .prepare<{ app_id: string }>('SELECT app_id FROM context_items WHERE connection_id = ? LIMIT 1')
      .get(connectionId);
    return item?.app_id ?? fallback ?? 'app';
  };

  const api: OnboardingResearch = {
    enqueue(connectionId, appId, o = {}) {
      return jobs.enqueue(
        JOB_TYPES.onboardingResearch,
        { connection_id: connectionId, ...(appId ? { app_id: appId } : {}) },
        {
          runAt: clock.now() + (o.delayMs ?? RESEARCH_DELAY_MS),
          dedupeKey: `${JOB_TYPES.onboardingResearch}:${connectionId}`,
          priority: 20,
          maxAttempts: RESEARCH_MAX_WAITS + 3,
        },
      );
    },

    watch() {
      return bus.on('app.installed', (e) => {
        const conn = e.payload.connection_id;
        if (!conn) return;
        if (stateGet<ResearchState>(ctx, researchKey(conn))?.status === 'done') return;
        api.enqueue(conn, e.payload.app_id);
      });
    },

    async job(payload, jctx) {
      const p = ResearchPayload.parse(payload ?? {});
      const prior = stateGet<ResearchState>(ctx, researchKey(p.connection_id));
      if (prior?.status === 'done')
        return { connection_id: p.connection_id, items: prior.items, reflect_jobs: 0, skipped: 'already researched' };
      const appId = p.app_id ?? appOf(p.connection_id);
      const now = clock.now();
      const items = ingest.byConnection(p.connection_id, { since: now - RESEARCH_WINDOW_MS, limit: MAX_ITEMS });
      if (items.length === 0) {
        if (jctx.attempt <= RESEARCH_MAX_WAITS) {
          throw new RetryAfterError('no items ingested from the connection yet', RESEARCH_DELAY_MS);
        }
        stateSet(ctx, researchKey(p.connection_id), {
          status: 'empty',
          at: now,
          items: 0,
          app_id: appId,
        } satisfies ResearchState);
        return { connection_id: p.connection_id, items: 0, reflect_jobs: 0, skipped: 'no history' };
      }

      // Structured memory (profile, memories, entities) from the reflector, oldest first.
      const ids = items.map((i) => i.id).reverse();
      let reflectJobs = 0;
      for (let i = 0; i < ids.length; i += REFLECT_BATCH) {
        jobs.enqueue(JOB_TYPES.memoryReflect, { context_item_ids: ids.slice(i, i + REFLECT_BATCH) }, { priority: 15 });
        reflectJobs++;
      }

      const name = appName(ctx, appId);
      const zone = userTimeZone(ctx);
      const sample = items
        .slice(0, SAMPLE_ITEMS)
        .reverse()
        .map(
          (it) =>
            `- ${localStamp(it.occurred_at ?? it.ingested_at, zone)}: ${truncate(it.content.replace(/\s+/g, ' '), SAMPLE_CHARS)}`,
        )
        .join('\n');
      let summary: z.infer<typeof ResearchSummary>;
      try {
        summary = await completeJson(ctx, ResearchSummary, {
          name: 'onboarding_research',
          system: renderPrompt(ctx.prompts['onboarding-research'], { app_name: name }),
          user: `${items.length} items from ${name} in the last 90 days. Sample:\n${sample}`,
          signal: jctx.signal,
          maxTokens: 700,
        });
      } catch (err) {
        log.warn('onboarding research summary failed', { connection: p.connection_id, err: errorMessage(err) });
        throw err;
      }

      const prev = stateGet<CardState>(ctx, 'onboarding:card');
      const recent: CardState =
        prev && now - prev.at < 7 * DAY ? prev : { apps: [], summaries: [], at: now, started: now };
      const apps = [...new Set([...recent.apps, name])];
      const summaries = [
        ...recent.summaries.filter((s) => s.app !== name),
        { app: name, summary: summary.summary.trim(), highlights: summary.highlights.slice(0, 6) },
      ];
      const markdown = summaries
        .map(
          (s) =>
            `**${s.app}**: ${s.summary}${s.highlights.length ? `\n${s.highlights.map((h) => `- ${h}`).join('\n')}` : ''}`,
        )
        .join('\n\n');
      const card = cards.upsert({
        kind: 'text',
        title: `I've been getting to know you from ${englishList(apps)}`,
        body: truncate(summary.summary.trim(), 400),
        data: { markdown, icon: 'sparkle' },
        actions: [{ type: 'navigate', id: 'memory', label: 'See what I learned', href: '/settings/memory' }],
        priority: 65,
        dedupe_key: onboardingCardKey(recent.started),
        expires_at: now + 3 * DAY,
        source_context_ids: [],
      });
      stateSet(ctx, 'onboarding:card', { apps, summaries, at: now, started: recent.started } satisfies CardState);
      stateSet(ctx, researchKey(p.connection_id), {
        status: 'done',
        at: now,
        items: items.length,
        app_id: appId,
        summary: summary.summary,
      } satisfies ResearchState);
      return { connection_id: p.connection_id, items: items.length, reflect_jobs: reflectJobs, card_id: card.id };
    },
  };
  return api;
}
