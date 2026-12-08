import type { Card } from '@opentruffle/shared';

/**
 * Masonry placement for the card canvas (§5.3 CardCanvas). Cards are dealt into columns in
 * score order, each into the currently shortest column, so the most important cards sit in the
 * top row and reading order (left to right, top to bottom) follows priority. Columns are offset
 * vertically by a small stagger so the canvas reads as floating cards rather than a grid.
 */

export const COLUMN_GAP = 18;
/** Content max width of the canvas. */
export const CANVAS_MAX = 1180;
/** Vertical stagger of each column, in px (index = column). */
export const STAGGER = [0, 46, 18, 62] as const;

/** Columns for a canvas width: one on phones, up to four on wide screens. */
export function columnCount(width: number): number {
  if (width < 620) return 1;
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
 * Deal items into `columns` columns: each goes to the shortest column so far (ties to the left),
 * counting each column's stagger offset. Order inside a column follows input order.
 */
export function distribute<T>(items: readonly T[], columns: number, height: (item: T) => number): T[][] {
  const n = Math.max(1, Math.floor(columns));
  const out: T[][] = Array.from({ length: n }, () => []);
  const heights = Array.from({ length: n }, (_, i) => staggerFor(i, n));
  for (const item of items) {
    let best = 0;
    for (let i = 1; i < n; i++) if (heights[i]! < heights[best]!) best = i;
    out[best]!.push(item);
    heights[best]! += height(item) + COLUMN_GAP;
  }
  return out;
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
