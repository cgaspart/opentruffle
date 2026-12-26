import type { Card } from '@opentruffle/shared';

/**
 * Masonry placement for the card canvas (§5.3 CardCanvas). Cards are dealt into columns in
 * score order: the first ones fill the top row left to right, the rest each go into the currently
 * shortest column, so the most important cards sit in the top row and reading order (left to
 * right, top to bottom) follows priority. After that first
 * deal a card keeps its column ({@link placeStable}); a later arrival goes to the shortest
 * column, and since each column is ordered by score, a card that outranks the rest still lands
 * in the top row. Columns are offset vertically by a small stagger so the canvas reads as
 * floating cards rather than a grid.
 */

export const COLUMN_GAP = 18;
/** Content max width of the canvas. */
export const CANVAS_MAX = 1180;
/** Vertical stagger of each column, in px (index = column). */
export const STAGGER = [0, 46, 18, 62] as const;

/** Columns for a canvas width: one on phones, two on unfolded foldables/tablets, up to four on wide screens. */
export function columnCount(width: number): number {
  if (width < 560) return 1;
  if (width < 960) return 2;
  if (width < 1500) return 3;
  return 4;
}

/** Stagger offset of a column (none in a single column). */
export function staggerFor(column: number, columns: number): number {
  if (columns <= 1) return 0;
  return STAGGER[column % STAGGER.length] ?? 0;
}

const rowsOf = (v: unknown): number => (Array.isArray(v) ? v.length : 0);

/** Rough rendered height of a card, enough to balance columns before measuring anything. */
export function estimateHeight(card: Pick<Card, 'kind' | 'data' | 'body' | 'actions'>): number {
  const d = card.data as Record<string, unknown>;
  let h = 76; // header and padding
  if (card.body) h += Math.min(5, Math.ceil(card.body.length / 52)) * 22;
  switch (card.kind) {
    case 'text':
      h += Math.min(10, Math.ceil(String(d.markdown ?? '').length / 48)) * 24;
      break;
    case 'media':
      h += rowsOf(d.items) > 1 ? 220 : 200;
      break;
    case 'player':
      h += 150;
      break;
    case 'tracker':
      h += 96 + rowsOf(d.steps) * 26;
      break;
    case 'table':
      h += 40 + rowsOf(d.rows) * 34;
      break;
    case 'event':
      h += 70 + Math.min(5, rowsOf(d.attendees)) * 34;
      break;
    case 'tiles':
      h += Math.ceil(rowsOf(d.tiles) / 2) * 78;
      break;
    case 'action':
      h += d.image_url ? 190 : 50;
      break;
    case 'approval':
      h += 120;
      break;
    case 'link':
      h += 92 + (d.image_url ? 120 : 0) + rowsOf(d.attachments) * 30;
      break;
    case 'moodboard':
      h += 230;
      break;
  }
  if (card.actions.length > 0) h += 52;
  return h;
}

/**
 * The column the next card goes to: the leftmost one still empty, else the shortest (ties to the
 * left), counting each column's stagger offset. Empty columns come first because the stagger
 * alone would send the second card past the first empty column: two cards on a wide screen then
 * sat at the far left and the far right with a hole between them.
 */
function nextColumn(heights: readonly number[], filled: readonly number[]): number {
  const empty = filled.indexOf(0);
  if (empty !== -1) return empty;
  let best = 0;
  for (let i = 1; i < heights.length; i++) if (heights[i]! < heights[best]!) best = i;
  return best;
}

/**
 * Deal items into `columns` columns: the top row left to right, then each to the shortest column
 * so far ({@link nextColumn}). Order inside a column follows input order.
 */
export function distribute<T>(items: readonly T[], columns: number, height: (item: T) => number): T[][] {
  const n = Math.max(1, Math.floor(columns));
  const out: T[][] = Array.from({ length: n }, () => []);
  const heights = Array.from({ length: n }, (_, i) => staggerFor(i, n));
  for (const item of items) {
    const best = nextColumn(
      heights,
      out.map((c) => c.length),
    );
    out[best]!.push(item);
    heights[best]! += height(item) + COLUMN_GAP;
  }
  return out;
}

/** Which column each placed item is in, for a given column count. */
export interface Placement {
  columns: number;
  byId: ReadonlyMap<string, number>;
}

/**
 * {@link distribute}, but stable across changes: items already placed (in `prev`, for the same
 * column count) stay in their column, and only new items are dealt, each to an empty column if
 * there is one, else to the column that is shortest counting everything already in it. Order
 * inside a column still follows input order.
 *
 * Moving a card to another column would remount it (each column is its own list), which drops
 * whatever the person was doing in it (a two-step confirm, a reject note) and replays its entry
 * animation, so one card arriving, leaving or changing score never moves the others between
 * columns. Without `prev`, or after the column count changes, everything is dealt afresh, which
 * gives exactly {@link distribute}'s layout.
 */
export function placeStable<T>(
  items: readonly T[],
  columns: number,
  idOf: (item: T) => string,
  height: (item: T) => number,
  prev?: Placement,
): { columns: T[][]; placement: Placement } {
  const n = Math.max(1, Math.floor(columns));
  const keep = prev && prev.columns === n ? prev.byId : undefined;
  const heights = Array.from({ length: n }, (_, i) => staggerFor(i, n));
  const filled = Array.from({ length: n }, () => 0);
  const byId = new Map<string, number>();
  const put = (item: T, col: number) => {
    byId.set(idOf(item), col);
    heights[col]! += height(item) + COLUMN_GAP;
    filled[col]! += 1;
  };
  for (const item of items) {
    const col = keep?.get(idOf(item));
    if (col === undefined || col < 0 || col >= n) continue;
    put(item, col);
  }
  for (const item of items) {
    if (!byId.has(idOf(item))) put(item, nextColumn(heights, filled));
  }
  const out: T[][] = Array.from({ length: n }, () => []);
  for (const item of items) out[byId.get(idOf(item))!]!.push(item);
  return { columns: out, placement: { columns: n, byId } };
}

/** Deterministic idle-drift timing per card (seconds), so cards never move in lockstep. */
export function driftFor(id: string): { duration: number; delay: number; dx: number; dy: number } {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  const r = (shift: number) => ((h >>> shift) & 0xff) / 255;
  return {
    duration: 7 + r(0) * 5,
    delay: -r(8) * 6,
    dx: (r(16) - 0.5) * 4,
    dy: -(2.5 + r(24) * 3),
  };
}
