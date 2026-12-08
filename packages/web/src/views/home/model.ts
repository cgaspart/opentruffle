import {
  CARD_DATA_BY_KIND,
  type Card,
  type CardAction,
  type CardDataByKind,
  type CardKind,
  type CardRemoveReason,
} from '@opentruffle/shared';
import type { Row } from '../convo/grouping';

/**
 * Pure Home-feed logic (§4.8, §5.3): ordering, cache patches from `card.upserted` /
 * `card.removed`, per-kind data validation, live-card state and the player's transport controls.
 * Kept free of React and the DOM so it is unit tested directly.
 */

/** The words of a Markdown string without its markup, whitespace collapsed and lowercased. */
function plainWords(md: string): string {
  return md
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}|>|[-+*]|\d+[.)])\s+/gm, '')
    .replace(/[*_`~#<>]/g, '')
    .replace(/(?:…|\.\.\.)\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * True when a text card's body only repeats the start of its Markdown, which the card shows
 * right below it (a summary line such as the briefing's greeting). The shell then leaves the
 * body out instead of printing the same words twice.
 */
export function bodyRepeatsMarkdown(body: string | null | undefined, markdown: string | null | undefined): boolean {
  if (!body || !markdown) return false;
  const b = plainWords(body);
  return b.length > 0 && plainWords(markdown).startsWith(b);
}

/** At most this many cards are active (§4.8 curation); the client never shows more. */
export const MAX_ACTIVE_CARDS = 12;

/** Highest score first; ties go to the most recently updated card, then the id for stability. */
export function compareCards(a: Card, b: Card): number {
  if (b.score !== a.score) return b.score - a.score;
  if (b.updated_at !== a.updated_at) return b.updated_at - a.updated_at;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** True when the card belongs on Home at `now`: active and not past its expiry. */
export function isVisibleCard(card: Card, now: number): boolean {
  if (card.state !== 'active') return false;
  return card.expires_at === null || card.expires_at > now;
}

/** The cards Home shows, in order. */
export function visibleCards(cards: readonly Card[], now: number): Card[] {
  return cards
    .filter((c) => isVisibleCard(c, now))
    .sort(compareCards)
    .slice(0, MAX_ACTIVE_CARDS);
}

/**
 * Apply `card.upserted`. A card that is no longer active leaves the list; an older copy (events
 * replayed after a fresher snapshot) never overwrites a newer one.
 */
export function upsertCard(list: readonly Card[] | undefined, card: Card): Card[] {
  const cur = list ?? [];
  const i = cur.findIndex((c) => c.id === card.id);
  if (i >= 0 && cur[i]!.updated_at > card.updated_at) return [...cur];
  if (card.state !== 'active') return cur.filter((c) => c.id !== card.id);
  if (i < 0) return [...cur, card];
  const next = [...cur];
  next[i] = card;
  return next;
}

/** Apply `card.removed` (or a local dismiss). */
export function removeCard(list: readonly Card[] | undefined, id: string): Card[] {
  return (list ?? []).filter((c) => c.id !== id);
}

// --- snapshot vs live events --------------------------------------------------------------

/** A `card.*` event (or a confirmed local dismiss) as remembered by {@link CardJournal}. */
export type JournalEntry =
  | { seq: number; at: number; kind: 'upsert'; card: Card }
  | { seq: number; at: number; kind: 'remove'; id: string };

/**
 * A short memory of the live changes applied to the cards cache, so a `GET /home/cards` snapshot
 * that was built before them cannot undo them when it lands (a reconnect refetch racing
 * `card.upserted` / `card.removed`). Entries are numbered: a fetch notes {@link seq} when it
 * starts and replays everything recorded after that over its result ({@link reconcileSnapshot}).
 *
 * `dismissing` holds cards the person dismissed whose request is still in flight: they stay off
 * Home whatever a snapshot or a stray `card.upserted` says, until the server answers.
 */
export class CardJournal {
  seq = 0;
  private entries: JournalEntry[] = [];
  readonly dismissing = new Set<string>();

  constructor(
    private readonly clock: () => number = Date.now,
    /** Entries older than this are dropped (no snapshot request takes that long). */
    private readonly keepMs = 120_000,
    private readonly maxEntries = 500,
  ) {}

  upsert(card: Card): void {
    this.push({ seq: ++this.seq, at: this.clock(), kind: 'upsert', card });
  }

  remove(id: string): void {
    this.push({ seq: ++this.seq, at: this.clock(), kind: 'remove', id });
  }

  /** What was recorded after `seq`, oldest first. */
  since(seq: number): JournalEntry[] {
    return this.entries.filter((e) => e.seq > seq);
  }

  /** True when `id` was removed after `seq`. */
  removedSince(id: string, seq: number): boolean {
    return this.entries.some((e) => e.seq > seq && e.kind === 'remove' && e.id === id);
  }

  /** The newest copy of a card upserted after `seq`, if any. */
  latestSince(id: string, seq: number): Card | null {
    let best: Card | null = null;
    for (const e of this.entries) {
      if (e.seq <= seq || e.kind !== 'upsert' || e.card.id !== id) continue;
      if (!best || e.card.updated_at >= best.updated_at) best = e.card;
    }
    return best;
  }

  private push(e: JournalEntry): void {
    const cutoff = e.at - this.keepMs;
    this.entries = this.entries.filter((x) => x.at >= cutoff);
    this.entries.push(e);
    if (this.entries.length > this.maxEntries) this.entries = this.entries.slice(-this.maxEntries);
  }
}

/**
 * Merge a cards snapshot with the live changes recorded since its request started: removals
 * win over the snapshot, and of two copies of a card the newer one (`updated_at`) is kept. Cards
 * being dismissed stay out.
 */
export function reconcileSnapshot(
  snapshot: readonly Card[],
  entries: readonly JournalEntry[],
  dismissing: ReadonlySet<string> = new Set(),
): Card[] {
  let list: Card[] = [...snapshot];
  for (const e of entries) list = e.kind === 'upsert' ? upsertCard(list, e.card) : removeCard(list, e.id);
  return dismissing.size > 0 ? list.filter((c) => !dismissing.has(c.id)) : list;
}

/** Toast-free words for why a focused card went away. */
export function removalPhrase(reason: CardRemoveReason): string {
  switch (reason) {
    case 'dismissed':
      return 'This card was dismissed.';
    case 'expired':
      return 'This card has expired.';
    case 'done':
      return 'This card is done.';
    default:
      return 'This card was removed.';
  }
}

export type ParsedCard<K extends CardKind = CardKind> =
  | { ok: true; kind: K; data: CardDataByKind[K] }
  | { ok: false; kind: K; error: string };

/**
 * Validate `card.data` against its kind's schema. `Card.data` is a plain JSON object on the wire
 * (validated by the server on write), so a renderer never trusts it blindly: a mismatch shows a
 * fallback instead of crashing the feed.
 */
export function parseCardData<K extends CardKind>(card: Pick<Card, 'data'> & { kind: K }): ParsedCard<K> {
  const schema = CARD_DATA_BY_KIND[card.kind];
  const r = schema.safeParse(card.data);
  if (r.success) return { ok: true, kind: card.kind, data: r.data as CardDataByKind[K] };
  return { ok: false, kind: card.kind, error: r.error.issues[0]?.message ?? 'invalid data' };
}

/** Parse a duration like `30s`, `1m`, `250ms`, `2h`, `1d` (shared `Duration`) to milliseconds. */
export function durationMs(d: string): number | null {
  const m = /^(\d+)(ms|s|m|h|d)$/.exec(d);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2] as 'ms' | 's' | 'm' | 'h' | 'd';
  const mult = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[unit];
  return n * mult;
}

/** A live card is still being re-polled by the server (§4.8 `cards/live.ts`). */
export function isLive(card: Pick<Card, 'live'>, now: number): boolean {
  if (!card.live) return false;
  return card.live.until === undefined || card.live.until > now;
}

// --- player ---------------------------------------------------------------------------------

export type TransportRole = 'toggle' | 'play' | 'pause' | 'next' | 'previous';

const TRANSPORT: [RegExp, TransportRole][] = [
  [/^(play_?pause|toggle(_?play(back)?)?)$/, 'toggle'],
  [/^(play|resume)$/, 'play'],
  [/^pause$/, 'pause'],
  [/^(next|skip|skip_?next|skip_?forward|next_?track)$/, 'next'],
  [/^(prev|previous|back|skip_?prev(ious)?|skip_?back|previous_?track)$/, 'previous'],
];

const normaliseKey = (s: string) =>
  s
    .replace(/([a-z])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[\s-]+/g, '_');

/** The transport role of a player card action, from its id, icon or label. */
export function transportRole(a: CardAction): TransportRole | null {
  for (const key of [a.id, a.icon, a.label]) {
    if (!key) continue;
    const k = normaliseKey(key);
    for (const [re, role] of TRANSPORT) if (re.test(k)) return role;
  }
  return null;
}

export interface PlayerControls {
  previous: CardAction | null;
  /** Play or pause, whichever applies to the current state. */
  primary: { action: CardAction; shows: 'play' | 'pause' } | null;
  next: CardAction | null;
  /** Everything that is not a transport control (rendered as ordinary buttons). */
  rest: CardAction[];
}

export function playerControls(actions: readonly CardAction[], isPlaying: boolean): PlayerControls {
  const by: Partial<Record<TransportRole, CardAction>> = {};
  const rest: CardAction[] = [];
  for (const a of actions) {
    const role = transportRole(a);
    if (role && !by[role]) by[role] = a;
    else rest.push(a);
  }
  let primary: PlayerControls['primary'] = null;
  if (isPlaying && by.pause) primary = { action: by.pause, shows: 'pause' };
  else if (!isPlaying && by.play) primary = { action: by.play, shows: 'play' };
  else if (by.toggle) primary = { action: by.toggle, shows: isPlaying ? 'pause' : 'play' };
  else if (by.pause ?? by.play) {
    // Only the "wrong" one exists (play while playing): offer it as-is.
    const a = (by.pause ?? by.play)!;
    primary = { action: a, shows: a === by.pause ? 'pause' : 'play' };
  }
  return { previous: by.previous ?? null, primary, next: by.next ?? null, rest };
}

/**
 * Playback position at `now`, extrapolated from the card's last update while playing so the
 * progress bar moves between live polls. Clamped to the track length.
 */
export function playerPosition(
  d: Pick<CardDataByKind['player'], 'is_playing' | 'progress_ms' | 'duration_ms'>,
  updatedAt: number,
  now: number,
): number | null {
  if (d.progress_ms === undefined) return null;
  const pos = d.is_playing ? d.progress_ms + Math.max(0, now - updatedAt) : d.progress_ms;
  return d.duration_ms !== undefined ? Math.min(pos, d.duration_ms) : pos;
}

/** Tool actions that would be posted; navigate actions are handled by the PWA. */
export const isToolAction = (a: CardAction): a is Extract<CardAction, { type: 'tool' }> => a.type === 'tool';

/** Mini-thread rows: no separators or context, only the last `max` (with how many were left out). */
export function trimRows(rows: readonly Row[], max: number): { rows: Row[]; hidden: number } {
  const visible = rows.filter((r) => r.kind !== 'separator' && r.kind !== 'context');
  const start = Math.max(0, visible.length - max);
  return { rows: visible.slice(start), hidden: start };
}
