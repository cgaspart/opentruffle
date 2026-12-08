import { CARD_DATA_BY_KIND, type Card, THREAD_IDS } from '@opentruffle/shared';
import type { z } from 'zod';
import type { ProactiveContext } from '../context.js';
import { indexedTool, isReadOnlyTool } from '../tool-index.js';
import { durationMs, errorMessage, isRecord, MINUTE, truncate } from '../util.js';
import type { CardRepo } from './repo.js';

/**
 * Live cards (§4.8 `cards/live.ts`, H5): an active card with `live: {tool, args, every, until?}` is
 * polled through AgentApi.callTool every `every` until `until` or completion, and each change is
 * applied to the card, which emits `card.upserted` (a delivery ETA, now-playing state).
 *
 * Polls are background work nobody clicked: they run with trigger 'proactive' (so the gate treats
 * any write as a proactive write needing approval, §4.3) and without the card id (so a poll never
 * posts an approval card). Indexed app tools must be read-only (enforced on upsert and re-checked
 * before every poll); a tool that still asks for approval stops the polling.
 *
 * The tool's structured result (`ToolResult.data`, or JSON content) updates the card:
 * - `{data: {...}}` merges into the card's data; otherwise top-level keys that belong to the
 *   card kind's data schema are merged (e.g. a Spotify tool returning `{track, is_playing}` for a
 *   player card). The merged data must still validate for the kind.
 * - `title` / `body` replace the card's.
 * - `done: true` (or a tracker reaching `progress: 1`) completes the card: polling stops.
 * Errors back off exponentially and polling stops after MAX_LIVE_ERRORS in a row; a tool that
 * needs approval is not polled.
 */

export const MIN_LIVE_INTERVAL_MS = 10_000;
export const MAX_LIVE_BACKOFF_MS = 30 * MINUTE;
export const MAX_LIVE_ERRORS = 5;

export interface LivePoller {
  start(): void;
  stop(): void;
  /** Poll one card now (tests, "refresh"). Resolves when the poll finished. */
  pollNow(cardId: string): Promise<void>;
  /** Card ids currently being polled. */
  tracked(): string[];
}

interface Track {
  cancel: (() => void) | null;
  errors: number;
  key: string;
  busy: boolean;
}

const liveKey = (c: Card) => JSON.stringify(c.live);

function dataKeys(kind: Card['kind']): Set<string> {
  const schema = CARD_DATA_BY_KIND[kind] as unknown as z.ZodObject;
  return new Set(Object.keys(schema.shape ?? {}));
}

/** The card changes a live tool result implies (or null when it carries nothing usable). */
export function liveUpdate(
  card: Card,
  result: { content: string; data?: unknown },
): { data?: Record<string, unknown>; title?: string; body?: string | null; done: boolean; invalid?: string } | null {
  let payload: unknown = result.data;
  if (!isRecord(payload)) {
    try {
      payload = JSON.parse(result.content);
    } catch {
      return null;
    }
  }
  if (!isRecord(payload)) return null;
  const src = isRecord(payload.card) ? payload.card : payload;
  let fields: Record<string, unknown> | undefined;
  if (isRecord(src.data)) fields = src.data;
  else {
    const keys = dataKeys(card.kind);
    const picked = Object.fromEntries(Object.entries(src).filter(([k]) => keys.has(k)));
    if (Object.keys(picked).length) fields = picked;
  }
  const out: { data?: Record<string, unknown>; title?: string; body?: string | null; done: boolean; invalid?: string } =
    { done: src.done === true };
  if (fields) {
    const merged = { ...card.data, ...fields };
    const parsed = CARD_DATA_BY_KIND[card.kind].safeParse(merged);
    if (parsed.success) {
      out.data = parsed.data as Record<string, unknown>;
      if (card.kind === 'tracker' && (parsed.data as { progress?: number }).progress === 1) out.done = true;
    } else {
      out.invalid = parsed.error.message;
    }
  }
  if (typeof src.title === 'string' && src.title.trim()) out.title = truncate(src.title.trim(), 200);
  if (typeof src.body === 'string' || src.body === null) out.body = src.body as string | null;
  return out;
}

export function createLivePoller(ctx: ProactiveContext, cards: CardRepo): LivePoller {
  const { clock, log, agent } = ctx;
  const tracks = new Map<string, Track>();
  let running = false;
  let unsubscribe: (() => void) | null = null;

  const untrack = (id: string) => {
    const t = tracks.get(id);
    t?.cancel?.();
    tracks.delete(id);
  };

  const intervalOf = (c: Card) => Math.max(MIN_LIVE_INTERVAL_MS, c.live ? durationMs(c.live.every) : MINUTE);

  const finish = (c: Card, why: string) => {
    untrack(c.id);
    // Persist the end so a restart does not resume polling.
    if (c.live && (c.live.until === undefined || c.live.until > clock.now())) {
      cards.patch(c.id, { live: { ...c.live, until: clock.now() } });
    }
    log.info('live card stopped', { card: c.id, why });
  };

  const schedule = (c: Card, delay: number) => {
    const t = tracks.get(c.id);
    if (!t) return;
    t.cancel?.();
    t.cancel = clock.setTimeout(() => {
      t.cancel = null;
      void poll(c.id);
    }, delay);
  };

  const shouldPoll = (c: Card | undefined): c is Card & { live: NonNullable<Card['live']> } =>
    !!c && c.state === 'active' && !!c.live && (c.live.until === undefined || c.live.until > clock.now());

  const track = (c: Card) => {
    if (!running) return;
    if (!shouldPoll(c)) {
      untrack(c.id);
      return;
    }
    const existing = tracks.get(c.id);
    if (existing && existing.key === liveKey(c)) return;
    if (existing) untrack(c.id);
    tracks.set(c.id, { cancel: null, errors: 0, key: liveKey(c), busy: false });
    schedule(c, intervalOf(c));
  };

  const poll = async (id: string): Promise<void> => {
    const t = tracks.get(id);
    const c = cards.get(id);
    if (!t || !shouldPoll(c)) {
      if (c?.live && t) finish(c, 'ended');
      else untrack(id);
      return;
    }
    if (t.busy) return;
    t.busy = true;
    let nextDelay = intervalOf(c);
    try {
      const indexed = indexedTool(ctx.db, c.live.tool);
      if (indexed && !isReadOnlyTool(indexed)) {
        finish(c, `tool ${c.live.tool} is not read-only`);
        return;
      }
      const res = await agent.callTool(c.live.tool, c.live.args, {
        runId: `live:${c.id}`,
        threadId: c.thread_id ?? THREAD_IDS.bulletin,
        trigger: 'proactive',
      });
      if ('approval' in res) {
        finish(c, `tool ${c.live.tool} needs approval`);
        return;
      }
      if (res.isError) throw new Error(truncate(res.content, 300));
      t.errors = 0;
      const cur = cards.get(id);
      if (!shouldPoll(cur)) return;
      const u = liveUpdate(cur, res);
      if (u?.invalid) log.warn('live card update does not fit the card kind', { card: id, err: u.invalid });
      if (u) {
        const changed =
          (u.data !== undefined && JSON.stringify(u.data) !== JSON.stringify(cur.data)) ||
          (u.title !== undefined && u.title !== cur.title) ||
          (u.body !== undefined && u.body !== cur.body);
        if (changed) {
          cards.patch(id, {
            ...(u.data ? { data: u.data } : {}),
            ...(u.title !== undefined ? { title: u.title } : {}),
            ...(u.body !== undefined ? { body: u.body } : {}),
          });
        }
        if (u.done) {
          finish(cards.get(id) ?? cur, 'completed');
          return;
        }
      }
    } catch (err) {
      t.errors++;
      log.warn('live card poll failed', { card: id, errors: t.errors, err: errorMessage(err) });
      if (t.errors >= MAX_LIVE_ERRORS) {
        finish(c, 'too many errors');
        return;
      }
      nextDelay = Math.min(MAX_LIVE_BACKOFF_MS, intervalOf(c) * 2 ** t.errors);
    } finally {
      t.busy = false;
    }
    const after = cards.get(id);
    if (tracks.get(id) === t && shouldPoll(after)) {
      const until = after.live.until;
      schedule(after, until !== undefined ? Math.min(nextDelay, Math.max(0, until - clock.now())) : nextDelay);
    } else if (tracks.get(id) === t && after?.live) finish(after, 'ended');
  };

  return {
    start() {
      if (running) return;
      running = true;
      unsubscribe = cards.onChange((ch) => {
        if (ch.type === 'removed') untrack(ch.card.id);
        else track(ch.card);
      });
      for (const c of cards.active()) if (c.live) track(c);
    },
    stop() {
      running = false;
      unsubscribe?.();
      unsubscribe = null;
      for (const id of [...tracks.keys()]) untrack(id);
    },
    async pollNow(cardId) {
      const c = cards.get(cardId);
      if (!c) return;
      if (!tracks.has(cardId)) {
        if (!shouldPoll(c)) return;
        tracks.set(cardId, { cancel: null, errors: 0, key: liveKey(c), busy: false });
      }
      tracks.get(cardId)!.cancel?.();
      await poll(cardId);
    },
    tracked: () => [...tracks.keys()],
  };
}
