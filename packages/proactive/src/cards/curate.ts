import { JOB_TYPES, type JobCtx, THREAD_IDS } from '@opentruffle/shared';
import { type ProactiveContext, stateGet, stateSet } from '../context.js';
import { DAY } from '../util.js';
import type { CardRepo } from './repo.js';

/**
 * Card curation (§4.8, hourly and on change): expire due cards, rescore every active card,
 * enforce the 12-card cap, and feed engagement/dismissal rates by kind to the reflector as an
 * observation (a System-thread context node plus `memory.reflect`), so insights learn what the
 * user values. Observations are only written when something changed since the last one.
 */

export interface CurationReport {
  expired: number;
  rescored: number;
  active: number;
  observation: boolean;
}

export interface Curation {
  run(): CurationReport;
  job(payload: unknown, jctx: JobCtx): Promise<CurationReport>;
}

const OBS_KEY = 'curation:observed';
/** Minimum cards of a kind (in the 30-day window) before a rate is worth reporting. */
const MIN_SAMPLE = 3;

interface Observed {
  at: number;
  engaged: number;
  dismissed: number;
}

export function createCuration(ctx: ProactiveContext, cards: CardRepo): Curation {
  const { db, clock, log, agent, jobs } = ctx;

  const counts = () =>
    db
      .prepare<{ engaged: number; dismissed: number }>(
        `SELECT SUM(CASE WHEN engaged_at IS NOT NULL THEN 1 ELSE 0 END) AS engaged,
                SUM(CASE WHEN state = 'dismissed' THEN 1 ELSE 0 END) AS dismissed
         FROM cards WHERE kind != 'approval' AND created_at >= ?`,
      )
      .get(clock.now() - 30 * DAY) ?? { engaged: 0, dismissed: 0 };

  const observe = (): boolean => {
    const now = clock.now();
    const c = counts();
    const cur = { engaged: c.engaged ?? 0, dismissed: c.dismissed ?? 0 };
    const prev = stateGet<Observed>(ctx, OBS_KEY);
    if (prev && prev.engaged === cur.engaged && prev.dismissed === cur.dismissed) return false;
    if (prev && now - prev.at < DAY) return false;
    const lines: string[] = [];
    for (const [key, s] of cards.stats()) {
      if (s.shown < MIN_SAMPLE) continue;
      const [app, kind] = key.split('|');
      const pct = (n: number) => `${Math.round((n / s.shown) * 100)}%`;
      lines.push(
        `- ${kind} cards${app ? ` from ${app}` : ''}: ${s.shown} shown, ${pct(s.engaged)} opened or acted on, ${pct(s.dismissed)} dismissed unopened`,
      );
    }
    stateSet(ctx, OBS_KEY, { at: now, ...cur } satisfies Observed);
    if (lines.length === 0) return false;
    try {
      const nodeId = agent.appendNode(THREAD_IDS.system, {
        role: 'context',
        kind: 'context_item',
        content: `Home card engagement over the last 30 days (an observation of what the user values on Home):\n${lines.join('\n')}`,
        data: { purpose: 'card_engagement' },
        occurred_at: now,
      });
      jobs.enqueue(
        JOB_TYPES.memoryReflect,
        { thread_id: THREAD_IDS.system, since_node: nodeId },
        { dedupeKey: `${JOB_TYPES.memoryReflect}:${THREAD_IDS.system}`, priority: 20 },
      );
      return true;
    } catch (err) {
      log.warn('card engagement observation failed', { err: String(err) });
      return false;
    }
  };

  const api: Curation = {
    run() {
      const expired = cards.expireDue();
      const rescored = cards.rescoreAll();
      const observation = observe();
      return { expired, rescored, active: cards.active().length, observation };
    },
    async job(_payload, jctx) {
      const r = api.run();
      jctx.log.info('card curation finished', { ...r });
      return r;
    },
  };
  return api;
}
