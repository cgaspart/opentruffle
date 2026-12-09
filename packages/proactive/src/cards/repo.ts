import {
  CARD_DATA_BY_KIND,
  type Card,
  CardAction,
  CardDraft,
  type CardDraftParsed,
  CardLive,
  type CardRemoveReason,
  type CardState,
  type CardStore,
  isSafeCardHref,
  isSafeCardUrl,
  type Urgency,
} from '@opentruffle/shared';
import { z } from 'zod';
import { insightsText, type ProactiveContext } from '../context.js';
import { isAllowedReadOnlyTool } from '../tool-index.js';
import { DAY, parseJson } from '../util.js';
import { type EngagementStats, MAX_ACTIVE_CARDS, type ScoreBreakdown, scoreCard } from './score.js';

/**
 * Card store (§3.3 cards, §4.8): typed card drafts, dedupe by `dedupe_key`, expiry, the
 * 12-active-card cap and curation scoring. Every visible change emits `card.upserted` or
 * `card.removed`.
 *
 * Dedupe semantics: one row per `dedupe_key` forever. Upserting an existing key updates the card
 * in place (source items are merged). A card that was removed (`done`) or expired comes back on a
 * fresh upsert (a producer that removed `app-auth:<conn>` on reconnect posts it again on the next
 * auth failure). A card the user dismissed comes back only when its content materially changes
 * (title, data or expiry differ: a rescheduled meeting, a newer app update); re-sending the same
 * content refreshes it silently. A draft that is itself already expired never brings a card back.
 *
 * Live cards only poll read-only tools: a `live.tool` that the tool index marks as writing is
 * rejected, so a Bulletin run cannot turn a card into an unattended write loop (§4.3, H8).
 */

export class CardNotFoundError extends Error {
  override name = 'CardNotFoundError';
}

export class CardValidationError extends Error {
  override name = 'CardValidationError';
  constructor(
    message: string,
    readonly issues: unknown,
  ) {
    super(message);
  }
}

interface CardRow {
  id: string;
  kind: string;
  app_id: string | null;
  connection_id: string | null;
  title: string;
  body: string | null;
  data: string;
  actions: string;
  live: string | null;
  priority: number;
  score: number;
  dedupe_key: string | null;
  thread_id: number | null;
  source_context_ids: string;
  state: CardState;
  engaged_at: number | null;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
  urgency: Urgency | null;
}

const COLS =
  'id, kind, app_id, connection_id, title, body, data, actions, live, priority, score, dedupe_key, thread_id, source_context_ids, state, engaged_at, created_at, updated_at, expires_at, urgency';

const ActionsArray = z.array(CardAction);
const URGENCY_ORDER: Urgency[] = ['low', 'normal', 'high', 'urgent'];

/** Stable JSON (sorted keys) for content comparisons. */
function stableJson(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : x,
  );
}

/** Whether an upsert carries new content compared with the stored card (revives a dismissed card). */
function materiallyChanged(prev: Card, next: Pick<Card, 'title' | 'data' | 'expires_at'>): boolean {
  return (
    prev.title !== next.title || prev.expires_at !== next.expires_at || stableJson(prev.data) !== stableJson(next.data)
  );
}
/** Engagement statistics look back this far (cards created since). */
export const STATS_WINDOW_MS = 30 * DAY;

function rowToCard(r: CardRow): Card {
  const actions = ActionsArray.safeParse(parseJson(r.actions, []));
  const live = r.live ? CardLive.safeParse(parseJson(r.live, null)) : null;
  return {
    id: r.id,
    kind: r.kind as Card['kind'],
    app_id: r.app_id,
    connection_id: r.connection_id,
    title: r.title,
    body: r.body,
    data: parseJson<Record<string, unknown>>(r.data, {}),
    actions: actions.success ? actions.data : [],
    live: live?.success ? live.data : null,
    priority: r.priority,
    score: r.score,
    dedupe_key: r.dedupe_key,
    thread_id: r.thread_id,
    source_context_ids: parseJson<string[]>(r.source_context_ids, []),
    state: r.state,
    engaged_at: r.engaged_at,
    created_at: r.created_at,
    updated_at: r.updated_at,
    expires_at: r.expires_at,
  };
}

export type CardChange =
  | { type: 'upserted'; card: Card; previous: Card | null }
  | { type: 'removed'; card: Card; reason: CardRemoveReason };

export interface CardRepo extends CardStore {
  get(id: string): Card | undefined;
  /** Throws CardNotFoundError. */
  require(id: string): Card;
  byDedupeKey(key: string): Card | undefined;
  /** Upsert with an explicit urgency (otherwise derived from the source items' triage). */
  upsert(draft: CardDraft, o?: { urgency?: Urgency }): Card;
  /** Remove (mark done) by id or dedupe key; returns the card or undefined when absent. */
  removeBy(q: { id?: string; dedupe_key?: string }, reason?: CardRemoveReason): Card | undefined;
  dismiss(id: string): Card;
  engage(id: string): Card;
  setThread(id: string, threadId: number): Card;
  /** Apply a live-poll update (data merge, title/body, live state) without touching priority. */
  patch(
    id: string,
    p: { data?: Record<string, unknown>; title?: string; body?: string | null; live?: Card['live'] },
  ): Card;
  /** Active cards, best first (expires due cards first). */
  active(): Card[];
  list(o?: { state?: CardState; limit?: number }): Card[];
  /** Expire active cards whose `expires_at` passed; returns how many. */
  expireDue(): number;
  /** Rescore every active card and enforce the cap; returns how many scores changed. */
  rescoreAll(): number;
  /** Engagement statistics by `app_id|kind` over the last 30 days. */
  stats(): Map<string, EngagementStats>;
  scoreOf(card: Card): ScoreBreakdown;
  onChange(fn: (c: CardChange) => void): () => void;
}

export const statsKey = (appId: string | null, kind: string) => `${appId ?? ''}|${kind}`;

export function createCardRepo(ctx: ProactiveContext): CardRepo {
  const { db, bus, clock, log } = ctx;
  const listeners = new Set<(c: CardChange) => void>();

  const fire = (c: CardChange) => {
    for (const fn of listeners) {
      try {
        fn(c);
      } catch (err) {
        log.warn('card listener failed', { err: String(err) });
      }
    }
  };

  const get = (id: string): Card | undefined => {
    const r = db.prepare<CardRow>(`SELECT ${COLS} FROM cards WHERE id = ?`).get(id);
    return r ? rowToCard(r) : undefined;
  };

  const require = (id: string): Card => {
    const c = get(id);
    if (!c) throw new CardNotFoundError(`card ${id} not found`);
    return c;
  };

  const byDedupeKey = (key: string): Card | undefined => {
    const r = db.prepare<CardRow>(`SELECT ${COLS} FROM cards WHERE dedupe_key = ?`).get(key);
    return r ? rowToCard(r) : undefined;
  };

  const sourceUrgency = (ids: string[]): Urgency | null => {
    if (ids.length === 0) return null;
    const rows = db
      .prepare<{ u: string | null; p: string }>(
        `SELECT triage_urgency AS u, priority AS p FROM context_items WHERE id IN (${ids.map(() => '?').join(',')})`,
      )
      .all(...ids);
    let best = -1;
    for (const r of rows) {
      const u = (r.u ?? (r.p === 'high' || r.p === 'urgent' ? r.p : null)) as Urgency | null;
      if (u) best = Math.max(best, URGENCY_ORDER.indexOf(u));
    }
    return best >= 0 ? URGENCY_ORDER[best]! : null;
  };

  const storedUrgency = (id: string): Urgency | null =>
    db.prepare<{ urgency: Urgency | null }>('SELECT urgency FROM cards WHERE id = ?').get(id)?.urgency ?? null;

  const urgencyOf = (c: Card, explicit?: Urgency | null): Urgency | null => {
    if (explicit) return explicit;
    if (c.kind === 'approval') return 'high';
    return sourceUrgency(c.source_context_ids);
  };

  const stats = (): Map<string, EngagementStats> => {
    const rows = db
      .prepare<{ app_id: string | null; kind: string; shown: number; engaged: number; dismissed: number }>(
        `SELECT app_id, kind, COUNT(*) AS shown,
                SUM(CASE WHEN engaged_at IS NOT NULL THEN 1 ELSE 0 END) AS engaged,
                SUM(CASE WHEN state = 'dismissed' AND engaged_at IS NULL THEN 1 ELSE 0 END) AS dismissed
         FROM cards WHERE created_at >= ? AND kind != 'approval' GROUP BY app_id, kind`,
      )
      .all(clock.now() - STATS_WINDOW_MS);
    return new Map(
      rows.map((r) => [statsKey(r.app_id, r.kind), { shown: r.shown, engaged: r.engaged, dismissed: r.dismissed }]),
    );
  };

  const scoreWith = (c: Card, s: Map<string, EngagementStats>, insights: string[], urgency?: Urgency | null) =>
    scoreCard({
      card: c,
      now: clock.now(),
      urgency: urgencyOf(c, urgency),
      stats: s.get(statsKey(c.app_id, c.kind)),
      insights,
    });

  const scoreOf = (c: Card): ScoreBreakdown => scoreWith(c, stats(), insightsText(ctx).list, storedUrgency(c.id));

  const setState = (c: Card, state: CardState, reason: CardRemoveReason): Card => {
    const now = clock.now();
    db.prepare('UPDATE cards SET state = ?, updated_at = ? WHERE id = ?').run(state, now, c.id);
    const next = { ...c, state, updated_at: now };
    bus.emit('card.removed', { id: c.id, reason });
    fire({ type: 'removed', card: next, reason });
    return next;
  };

  const activeRaw = (): CardRow[] =>
    db.prepare<CardRow>(`SELECT ${COLS} FROM cards WHERE state = 'active' ORDER BY score DESC, created_at DESC`).all();
  const activeRows = (): Card[] => activeRaw().map(rowToCard);

  const expireDue = (): number => {
    const now = clock.now();
    const due = db
      .prepare<CardRow>(
        `SELECT ${COLS} FROM cards WHERE state = 'active' AND expires_at IS NOT NULL AND expires_at <= ?`,
      )
      .all(now)
      .map(rowToCard);
    for (const c of due) setState(c, 'expired', 'expired');
    return due.length;
  };

  /** Keep at most MAX_ACTIVE_CARDS active; approval cards are never pushed out. */
  const enforceCap = (): void => {
    // Cards past their expiry go first, or one of them would hold a place while a live card is pushed out.
    expireDue();
    const active = activeRows();
    if (active.length <= MAX_ACTIVE_CARDS) return;
    const keepApprovals = active.filter((c) => c.kind === 'approval').length;
    const room = Math.max(0, MAX_ACTIVE_CARDS - keepApprovals);
    const others = active.filter((c) => c.kind !== 'approval');
    for (const c of others.slice(room)) setState(c, 'expired', 'expired');
  };

  const writeScore = (id: string, score: number) =>
    db.prepare('UPDATE cards SET score = ? WHERE id = ?').run(score, id);

  const api: CardRepo = {
    get,
    require,
    byDedupeKey,

    upsert(input, o = {}) {
      const r = CardDraft.safeParse(input);
      if (!r.success) throw new CardValidationError(`invalid card: ${z.prettifyError(r.error)}`, r.error.issues);
      const d: CardDraftParsed = r.data;
      // Defense-in-depth server-side URL scheme validation for actions and card data.
      for (const a of d.actions) {
        if (a.type === 'navigate' && !isSafeCardHref(a.href)) {
          throw new CardValidationError(`invalid card: unsafe action href ${a.href}`, [
            { path: ['actions', a.id, 'href'], message: 'unsafe card href' },
          ]);
        }
      }
      validateCardDataUrls(d.data);
      if (d.live) {
        // Background polls run unattended: fail closed unless the tool is a known read-only app tool
        // or in the explicit local read-only built-in allowlist.
        if (!isAllowedReadOnlyTool(db, d.live.tool)) {
          throw new CardValidationError(`invalid card: live.tool ${d.live.tool} is not a read-only tool`, [
            { path: ['live', 'tool'], message: 'live cards can only poll known read-only tools' },
          ]);
        }
      }
      const now = clock.now();
      const existing = byDedupeKey(d.dedupe_key);
      const expired = d.expires_at !== null && d.expires_at !== undefined && d.expires_at <= now;
      const data = d.data as Record<string, unknown>;
      const urgency = o.urgency ?? (existing ? storedUrgency(existing.id) : null);
      let card: Card;
      if (existing) {
        const expiresAt = d.expires_at === undefined ? existing.expires_at : d.expires_at;
        let state: CardState = existing.state;
        if (expiresAt !== null && expiresAt <= now) {
          if (state === 'active') state = 'expired';
        } else if (state === 'expired' || state === 'done') {
          state = 'active';
        } else if (
          state === 'dismissed' &&
          materiallyChanged(existing, { title: d.title, data, expires_at: expiresAt })
        ) {
          state = 'active';
        }
        const sources = [...new Set([...existing.source_context_ids, ...d.source_context_ids])];
        card = {
          ...existing,
          kind: d.kind,
          app_id: d.app_id === undefined ? existing.app_id : d.app_id,
          connection_id: d.connection_id === undefined ? existing.connection_id : d.connection_id,
          title: d.title,
          body: d.body === undefined ? existing.body : d.body,
          data,
          actions: d.actions,
          live: d.live === undefined ? existing.live : d.live,
          priority: d.priority,
          thread_id: d.thread_id === undefined ? existing.thread_id : d.thread_id,
          source_context_ids: sources,
          state,
          updated_at: now,
          expires_at: expiresAt,
        };
        db.prepare(
          `UPDATE cards SET kind = ?, app_id = ?, connection_id = ?, title = ?, body = ?, data = ?, actions = ?,
             live = ?, priority = ?, thread_id = ?, source_context_ids = ?, state = ?, updated_at = ?, expires_at = ?,
             urgency = ?
           WHERE id = ?`,
        ).run(
          card.kind,
          card.app_id,
          card.connection_id,
          card.title,
          card.body,
          JSON.stringify(card.data),
          JSON.stringify(card.actions),
          card.live ? JSON.stringify(card.live) : null,
          card.priority,
          card.thread_id,
          JSON.stringify(card.source_context_ids),
          card.state,
          card.updated_at,
          card.expires_at,
          urgency,
          card.id,
        );
      } else {
        card = {
          id: ctx.newId(),
          kind: d.kind,
          app_id: d.app_id ?? null,
          connection_id: d.connection_id ?? null,
          title: d.title,
          body: d.body ?? null,
          data,
          actions: d.actions,
          live: d.live ?? null,
          priority: d.priority,
          score: 0,
          dedupe_key: d.dedupe_key,
          thread_id: d.thread_id ?? null,
          source_context_ids: d.source_context_ids,
          state: expired ? 'expired' : 'active',
          engaged_at: null,
          created_at: now,
          updated_at: now,
          expires_at: d.expires_at ?? null,
        };
        db.prepare(
          `INSERT INTO cards(id, kind, app_id, connection_id, title, body, data, actions, live, priority, score,
             dedupe_key, thread_id, source_context_ids, state, engaged_at, created_at, updated_at, expires_at, urgency)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
        ).run(
          card.id,
          card.kind,
          card.app_id,
          card.connection_id,
          card.title,
          card.body,
          JSON.stringify(card.data),
          JSON.stringify(card.actions),
          card.live ? JSON.stringify(card.live) : null,
          card.priority,
          0,
          card.dedupe_key,
          card.thread_id,
          JSON.stringify(card.source_context_ids),
          card.state,
          card.created_at,
          card.updated_at,
          card.expires_at,
          urgency,
        );
      }
      card.score = scoreWith(card, stats(), insightsText(ctx).list, urgency).score;
      writeScore(card.id, card.score);
      if (card.state === 'active') {
        bus.emit('card.upserted', { card });
        fire({ type: 'upserted', card, previous: existing ?? null });
        enforceCap();
        return get(card.id) ?? card;
      }
      if (existing?.state === 'active' && card.state === 'expired') {
        bus.emit('card.removed', { id: card.id, reason: 'expired' });
        fire({ type: 'removed', card, reason: 'expired' });
      }
      return card;
    },

    remove(id) {
      api.removeBy({ id });
    },

    removeBy(q, reason = 'removed') {
      const c = q.id ? get(q.id) : q.dedupe_key ? byDedupeKey(q.dedupe_key) : undefined;
      if (!c) return undefined;
      if (c.state !== 'active') return c;
      return setState(c, reason === 'dismissed' ? 'dismissed' : reason === 'expired' ? 'expired' : 'done', reason);
    },

    dismiss(id) {
      const c = require(id);
      if (c.state !== 'active') return c;
      return setState(c, 'dismissed', 'dismissed');
    },

    engage(id) {
      const c = require(id);
      if (c.engaged_at !== null) return c;
      const now = clock.now();
      db.prepare('UPDATE cards SET engaged_at = ? WHERE id = ?').run(now, id);
      const next = { ...c, engaged_at: now };
      if (next.state === 'active') {
        bus.emit('card.upserted', { card: next });
        fire({ type: 'upserted', card: next, previous: c });
      }
      return next;
    },

    setThread(id, threadId) {
      const c = require(id);
      db.prepare('UPDATE cards SET thread_id = ? WHERE id = ?').run(threadId, id);
      return { ...c, thread_id: threadId };
    },

    patch(id, p) {
      const c = require(id);
      const now = clock.now();
      let nextData = c.data;
      if (p.data) {
        const merged = { ...c.data, ...p.data };
        const parsed = CARD_DATA_BY_KIND[c.kind].safeParse(merged);
        if (!parsed.success) {
          throw new CardValidationError(`invalid card patch: ${z.prettifyError(parsed.error)}`, parsed.error.issues);
        }
        validateCardDataUrls(parsed.data);
        nextData = parsed.data as Record<string, unknown>;
      }
      if (p.live && !isAllowedReadOnlyTool(db, p.live.tool)) {
        throw new CardValidationError(`invalid card: live.tool ${p.live.tool} is not a read-only tool`, [
          { path: ['live', 'tool'], message: 'live cards can only poll known read-only tools' },
        ]);
      }
      const next: Card = {
        ...c,
        data: nextData,
        ...(p.title !== undefined ? { title: p.title } : {}),
        ...(p.body !== undefined ? { body: p.body } : {}),
        ...(p.live !== undefined ? { live: p.live } : {}),
        updated_at: now,
      };
      db.prepare('UPDATE cards SET data = ?, title = ?, body = ?, live = ?, updated_at = ? WHERE id = ?').run(
        JSON.stringify(next.data),
        next.title,
        next.body,
        next.live ? JSON.stringify(next.live) : null,
        now,
        id,
      );
      if (next.state === 'active') {
        bus.emit('card.upserted', { card: next });
        fire({ type: 'upserted', card: next, previous: c });
      }
      return next;
    },

    active() {
      expireDue();
      return activeRows();
    },

    list(o = {}) {
      const rows = o.state
        ? db
            .prepare<CardRow>(`SELECT ${COLS} FROM cards WHERE state = ? ORDER BY updated_at DESC LIMIT ?`)
            .all(o.state, o.limit ?? 200)
        : db.prepare<CardRow>(`SELECT ${COLS} FROM cards ORDER BY updated_at DESC LIMIT ?`).all(o.limit ?? 200);
      return rows.map(rowToCard);
    },

    expireDue,

    rescoreAll() {
      expireDue();
      const s = stats();
      const insights = insightsText(ctx).list;
      let changed = 0;
      for (const row of activeRaw()) {
        const c = rowToCard(row);
        const score = scoreWith(c, s, insights, row.urgency).score;
        if (score === c.score) continue;
        writeScore(c.id, score);
        changed++;
        if (Math.abs(score - c.score) >= 1) bus.emit('card.upserted', { card: { ...c, score } });
      }
      enforceCap();
      return changed;
    },

    stats,
    scoreOf,

    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  return api;
}

const URL_KEYS = new Set(['url', 'art_url', 'map_url', 'avatar_url', 'image_url', 'href']);

/** Recursively check URL-bearing properties inside card data for safe http(s)/relative schemes. */
function validateCardDataUrls(value: unknown, path: (string | number)[] = ['data']): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) validateCardDataUrls(value[i], [...path, i]);
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (URL_KEYS.has(k) && typeof v === 'string' && !isSafeCardUrl(v)) {
      throw new CardValidationError(`invalid card: unsafe URL in ${[...path, k].join('.')}`, [
        { path: [...path, k], message: 'unsafe card url' },
      ]);
    }
    if (v && typeof v === 'object') validateCardDataUrls(v, [...path, k]);
  }
}
