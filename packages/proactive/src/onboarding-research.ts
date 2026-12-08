import { RetryAfterError } from '@opentruffle/kernel';
import { JOB_TYPES, type JobCtx } from '@opentruffle/shared';
import { z } from 'zod';
import type { CardRepo } from './cards/repo.js';
import {
  appName,
  completeJson,
  extractJson,
  type ProactiveContext,
  stateDelete,
  stateGet,
  stateSet,
  threadInfo,
  userTimeZone,
} from './context.js';
import type { Ingest } from './ingest.js';
import { renderPrompt } from './prompts.js';
import { readOnlyTools } from './tool-index.js';
import { DAY, errorMessage, localStamp, MINUTE, truncate } from './util.js';

/**
 * Onboarding research (H10): when a connection is added (`app.installed` with a connection id),
 * a job researches its last 90 days of history:
 *
 * 1. Connectors only backfill a few days (Gmail ingests `newer_than:3d`), so the history is read
 *    directly: a run in a hidden automation thread (trigger 'proactive', so any write would need
 *    approval) pages through the 90 days with the connection's read-only tools from the tool
 *    index and answers with a JSON summary. A connection without indexed tools skips this step.
 * 2. The reflector (`memory.reflect`) reads the run's thread (the tool results) and the
 *    connection's ingested context items, and writes profile entries, memories and entities.
 * 3. The summary becomes the "I've been getting to know you from …" Home card, which lists every
 *    connection researched recently.
 *
 * Progress is kept in proactive_state, so a retried job waits on the same run and never enqueues
 * the reflector twice. Without tools, the job waits for the connection's first items.
 */

export const RESEARCH_DELAY_MS = 10 * MINUTE;
/** How long one attempt waits for the history run. */
export const RESEARCH_RUN_WAIT_MS = 30 * MINUTE;
export const RESEARCH_DAYS = 90;
export const RESEARCH_WINDOW_MS = RESEARCH_DAYS * DAY;
/** Waits for the first items before giving up (each RESEARCH_DELAY_MS apart). */
export const RESEARCH_MAX_WAITS = 6;
const MAX_ITEMS = 1000;
const REFLECT_BATCH = 200;
const SAMPLE_ITEMS = 60;
const SAMPLE_CHARS = 400;
const MAX_LISTED_TOOLS = 40;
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
export const researchProgressKey = (connectionId: string) => `onboarding:progress:${connectionId}`;

/** Where a research job got to (survives retries). */
interface ResearchProgress {
  thread_id?: number;
  run?: { id: string; done?: boolean; status?: string; text?: string | null };
  /** The reflector jobs were enqueued (never twice). */
  reflect_jobs?: number;
}

export interface OnboardingResearchReport {
  connection_id: string;
  items: number;
  reflect_jobs: number;
  /** The history run (when the connection has read-only tools). */
  run_id?: string;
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

/** The run's JSON answer as a summary, or null when it is missing or malformed. */
function fromRunText(text: string | null): z.infer<typeof ResearchSummary> | null {
  if (!text) return null;
  try {
    const r = ResearchSummary.safeParse(extractJson(text));
    return r.success && r.data.summary.trim() ? r.data : null;
  } catch {
    return null;
  }
}

export function createOnboardingResearch(ctx: ProactiveContext, cards: CardRepo, ingest: Ingest): OnboardingResearch {
  const { db, clock, jobs, bus, log, agent } = ctx;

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
      const conn = p.connection_id;
      const prior = stateGet<ResearchState>(ctx, researchKey(conn));
      if (prior?.status === 'done')
        return { connection_id: conn, items: prior.items, reflect_jobs: 0, skipped: 'already researched' };
      const appId = p.app_id ?? appOf(conn);
      const name = appName(ctx, appId);
      const zone = userTimeZone(ctx);
      const now = clock.now();
      const progress = stateGet<ResearchProgress>(ctx, researchProgressKey(conn)) ?? {};
      const saveProgress = () => stateSet(ctx, researchProgressKey(conn), progress);
      const tools = readOnlyTools(db, { connectionId: conn });
      const items = ingest.byConnection(conn, { since: now - RESEARCH_WINDOW_MS, limit: MAX_ITEMS });

      if (!progress.run && tools.length === 0 && items.length === 0) {
        if (jctx.attempt <= RESEARCH_MAX_WAITS) {
          throw new RetryAfterError('the connection has no tools or items yet', RESEARCH_DELAY_MS);
        }
        stateSet(ctx, researchKey(conn), { status: 'empty', at: now, items: 0, app_id: appId } satisfies ResearchState);
        stateDelete(ctx, researchProgressKey(conn));
        return { connection_id: conn, items: 0, reflect_jobs: 0, skipped: 'no history' };
      }

      // 1. Read the 90 days of history directly through the connection's read-only tools.
      if (tools.length > 0 && !progress.run?.done) {
        if (progress.thread_id === undefined || !threadInfo(ctx, progress.thread_id)) {
          progress.thread_id = agent.createThread({
            kind: 'automation',
            title: `Getting to know you · ${name}`,
            hidden: true,
          }).id;
          delete progress.run;
        }
        if (!progress.run) {
          const prompt = renderPrompt(ctx.prompts['onboarding-history'], {
            app_name: name,
            from: localStamp(now - RESEARCH_WINDOW_MS, zone),
            to: localStamp(now, zone),
            days: RESEARCH_DAYS,
            tools: tools
              .slice(0, MAX_LISTED_TOOLS)
              .map((t) => `- ${t.qualified_name}: ${truncate(t.description.replace(/\s+/g, ' '), 240)}`)
              .join('\n'),
          });
          const runId = await agent.startRun(progress.thread_id, 'proactive', [
            {
              role: 'context',
              kind: 'context_item',
              content: prompt,
              data: { purpose: 'onboarding_research', connection_id: conn },
              occurred_at: now,
            },
          ]);
          progress.run = { id: runId };
          saveProgress();
        }
        jctx.extendLease(RESEARCH_RUN_WAIT_MS + MINUTE);
        // A timeout throws: the retried job waits on the same run.
        const outcome = await agent.waitRun(progress.run.id, { timeoutMs: RESEARCH_RUN_WAIT_MS, signal: jctx.signal });
        const ok = outcome.run.status === 'ok';
        if (!ok) {
          log.warn('onboarding history run did not finish', {
            connection: conn,
            status: outcome.run.status,
            err: outcome.run.error,
          });
          if (items.length === 0) {
            // Nothing else to learn from: the next attempt starts a fresh run.
            delete progress.run;
            saveProgress();
            throw new Error(`onboarding history run ended ${outcome.run.status}`);
          }
        }
        progress.run = {
          id: progress.run.id,
          done: true,
          status: outcome.run.status,
          text: ok ? (outcome.finalText?.trim() ?? null) : null,
        };
        saveProgress();
      }
      const runText = progress.run?.text ?? null;

      // 2. Structured memory (profile, memories, entities) from the reflector: once per connection.
      if (progress.reflect_jobs === undefined) {
        let n = 0;
        if (progress.thread_id !== undefined && progress.run?.status === 'ok') {
          jobs.enqueue(JOB_TYPES.memoryReflect, { thread_id: progress.thread_id }, { priority: 15 });
          n++;
        }
        const ids = items.map((i) => i.id).reverse(); // oldest first
        for (let i = 0; i < ids.length; i += REFLECT_BATCH) {
          jobs.enqueue(
            JOB_TYPES.memoryReflect,
            { context_item_ids: ids.slice(i, i + REFLECT_BATCH) },
            { priority: 15 },
          );
          n++;
        }
        progress.reflect_jobs = n;
        saveProgress();
      }
      const reflectJobs = progress.reflect_jobs;

      if (items.length === 0 && !runText) {
        stateSet(ctx, researchKey(conn), { status: 'empty', at: now, items: 0, app_id: appId } satisfies ResearchState);
        stateDelete(ctx, researchProgressKey(conn));
        return {
          connection_id: conn,
          items: 0,
          reflect_jobs: reflectJobs,
          ...(progress.run ? { run_id: progress.run.id } : {}),
          skipped: 'no history',
        };
      }

      // 3. The summary: the run's answer, else a summary of the ingested items (and run notes).
      let summary = fromRunText(runText);
      if (!summary) {
        const sample = items
          .slice(0, SAMPLE_ITEMS)
          .reverse()
          .map(
            (it) =>
              `- ${localStamp(it.occurred_at ?? it.ingested_at, zone)}: ${truncate(it.content.replace(/\s+/g, ' '), SAMPLE_CHARS)}`,
          )
          .join('\n');
        const user = [
          items.length
            ? `${items.length} items from ${name} in the last ${RESEARCH_DAYS} days. Sample:\n${sample}`
            : null,
          runText ? `Notes from reviewing the history:\n${truncate(runText, 4000)}` : null,
        ]
          .filter((l) => l !== null)
          .join('\n\n');
        try {
          summary = await completeJson(ctx, ResearchSummary, {
            name: 'onboarding_research',
            system: renderPrompt(ctx.prompts['onboarding-research'], { app_name: name }),
            user,
            signal: jctx.signal,
            maxTokens: 700,
          });
        } catch (err) {
          log.warn('onboarding research summary failed', { connection: conn, err: errorMessage(err) });
          throw err; // retried; the run and the reflector jobs are not repeated
        }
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
      stateSet(ctx, researchKey(conn), {
        status: 'done',
        at: now,
        items: items.length,
        app_id: appId,
        summary: summary.summary,
      } satisfies ResearchState);
      stateDelete(ctx, researchProgressKey(conn));
      return {
        connection_id: conn,
        items: items.length,
        reflect_jobs: reflectJobs,
        ...(progress.run ? { run_id: progress.run.id } : {}),
        card_id: card.id,
      };
    },
  };
  return api;
}
