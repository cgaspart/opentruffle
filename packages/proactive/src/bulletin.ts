import { RetryAfterError } from '@opentruffle/kernel';
import { type JobCtx, type RunOutcome, THREAD_IDS } from '@opentruffle/shared';
import type { CardRepo } from './cards/repo.js';
import { type ProactiveContext, userTimeZone } from './context.js';
import { renderPrompt } from './prompts.js';
import { errorMessage, localStamp, MINUTE, truncate } from './util.js';

/**
 * Bulletin runs (§4.8): the proactive context (thread −1, slot 1). Triage posts card/act/notify
 * items there as context nodes and enqueues `proactive.run`; one job starts one run with trigger
 * 'proactive' and waits for it, so runs never pile up (the job's dedupe key folds every request
 * made meanwhile into a single follow-up run). The run sees the full tool index; card writes go
 * through `home_card_upsert`, and app writes default to approval cards (§4.3, H8).
 */

/** The agent's run wall clock is 10 min; allow for queueing behind another Bulletin run. */
export const BULLETIN_WAIT_MS = 15 * MINUTE;

export interface BulletinReport {
  run_id: string;
  status: string;
  final_text: string | null;
}

export interface Bulletin {
  /** `proactive.run` job handler. */
  job(payload: unknown, jctx: JobCtx): Promise<BulletinReport>;
  /** Start one Bulletin run now and wait for it. */
  run(o?: { signal?: AbortSignal; reason?: string }): Promise<BulletinReport>;
}

export function createBulletin(ctx: ProactiveContext, cards: CardRepo): Bulletin {
  const { agent, clock } = ctx;

  const instructions = (): string => {
    const active = cards.active();
    const lines = active.length
      ? active
          .map(
            (c) =>
              `- id ${c.id} · ${c.kind} · dedupe_key ${c.dedupe_key ?? '-'} · "${truncate(c.title, 100)}"${
                c.expires_at ? ` · expires ${localStamp(c.expires_at, userTimeZone(ctx))}` : ''
              }`,
          )
          .join('\n')
      : '(none)';
    return renderPrompt(ctx.prompts.bulletin, { now: localStamp(clock.now(), userTimeZone(ctx)), cards: lines });
  };

  const api: Bulletin = {
    async run(o = {}) {
      const runId = await agent.startRun(THREAD_IDS.bulletin, 'proactive', [
        {
          role: 'context',
          kind: 'context_item',
          content: instructions(),
          data: { purpose: 'proactive_check', reason: o.reason ?? 'triage' },
          occurred_at: clock.now(),
        },
      ]);
      let outcome: RunOutcome;
      try {
        outcome = await agent.waitRun(runId, {
          timeoutMs: BULLETIN_WAIT_MS,
          ...(o.signal ? { signal: o.signal } : {}),
        });
      } catch (err) {
        // The run keeps going on its own; report and let later items start the next run.
        ctx.log.warn('bulletin run did not finish in time', { run: runId, err: errorMessage(err) });
        return { run_id: runId, status: 'unknown', final_text: null };
      }
      if (outcome.run.status === 'fence_lost') {
        throw new RetryAfterError('bulletin run lost its engine slot', MINUTE);
      }
      return { run_id: runId, status: outcome.run.status, final_text: outcome.finalText };
    },

    async job(payload, jctx) {
      jctx.extendLease(BULLETIN_WAIT_MS + MINUTE);
      const reason =
        payload && typeof payload === 'object' && typeof (payload as { reason?: unknown }).reason === 'string'
          ? (payload as { reason: string }).reason
          : 'triage';
      return api.run({ signal: jctx.signal, reason });
    },
  };
  return api;
}
