import { hashString } from './model';

/**
 * Leaf-level constellation layout (§5.3 `Constellation`, M3): item cards placed near their map
 * positions but never overlapping, with a parallax depth from each item's `z`. Pure so the
 * layout is deterministic and testable.
 */

export interface Point {
  x: number;
  y: number;
}

export interface CardSeed extends Point {
  id: string;
}

export interface Size {
  w: number;
  h: number;
}

/** Half extents of the area the cards may use, centred on the cluster (px). */
export interface Bounds {
  halfW: number;
  halfH: number;
}

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

/** Seeds closer than this (px) count as stacked and are fanned out on a spiral. */
const STACK_EPS = 0.5;

/**
 * Lays out cards around (0, 0). Seeds are the items' projected offsets from the cluster centre;
 * they are scaled to use the bounds, then pushed apart until no two cards (plus `gap`) overlap,
 * with a weak pull back to where the map put them so neighbours stay neighbours.
 */
export function layoutConstellation(
  seeds: readonly CardSeed[],
  card: Size,
  bounds: Bounds,
  o: { gap?: number; iterations?: number } = {},
): Map<string, Point> {
  const gap = o.gap ?? 12;
  const iterations = o.iterations ?? 90;
  const out = new Map<string, Point>();
  if (seeds.length === 0) return out;

  // Deterministic order regardless of the server's ordering.
  const items = [...seeds].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const n = items.length;
  const cw = card.w + gap;
  const ch = card.h + gap;

  // Grow the bounds when the cards cannot fit (the person can zoom out to see the rest).
  const need = n * cw * ch;
  const have = 4 * bounds.halfW * bounds.halfH * 0.62;
  const grow = need > have ? Math.sqrt(need / have) : 1;
  const halfW = bounds.halfW * grow;
  const halfH = bounds.halfH * grow;
  const limX = Math.max(0, halfW - card.w / 2);
  const limY = Math.max(0, halfH - card.h / 2);

  // Fan out stacked seeds on a golden-angle spiral (also covers items without coordinates).
  const anchors: Point[] = items.map((s) => ({ x: Number.isFinite(s.x) ? s.x : 0, y: Number.isFinite(s.y) ? s.y : 0 }));
  const spiral = Math.min(cw, ch) * 0.6;
  for (let i = 0; i < n; i++) {
    const a = anchors[i]!;
    let k = 0;
    for (let j = 0; j < i; j++) {
      const b = anchors[j]!;
      if (Math.abs(a.x - b.x) < STACK_EPS && Math.abs(a.y - b.y) < STACK_EPS) k++;
    }
    if (k > 0) {
      const r = spiral * Math.sqrt(k);
      const t = k * GOLDEN_ANGLE + (hashString(items[i]!.id) % 360) * (Math.PI / 180) * 0.01;
      a.x += r * Math.cos(t);
      a.y += r * Math.sin(t);
    }
  }

  // Scale (about the centroid) so the spread uses ~72% of the bounds.
  const cx = anchors.reduce((s, p) => s + p.x, 0) / n;
  const cy = anchors.reduce((s, p) => s + p.y, 0) / n;
  let spread = 0;
  for (const p of anchors)
    spread = Math.max(spread, Math.abs(p.x - cx) / (limX || 1), Math.abs(p.y - cy) / (limY || 1));
  const scale = spread > 1e-9 ? 0.72 / spread : 1;
  for (const p of anchors) {
    p.x = (p.x - cx) * scale;
    p.y = (p.y - cy) * scale;
  }

  const pos = anchors.map((p) => ({ ...p }));
  for (let it = 0; it < iterations; it++) {
    let moved = false;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const a = pos[i]!;
        const b = pos[j]!;
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        const ox = cw - Math.abs(dx);
        const oy = ch - Math.abs(dy);
        if (ox <= 0 || oy <= 0) continue;
        moved = true;
        if (dx === 0 && dy === 0) {
          // Exactly coincident: separate along a stable direction.
          const t = ((i * 7 + j * 13) % 16) * (Math.PI / 8);
          dx = Math.cos(t);
          dy = Math.sin(t);
        }
        // Resolve along the axis needing the smaller push (keeps rows and columns tidy).
        if (ox / cw < oy / ch) {
          const push = (ox / 2) * Math.sign(dx || 1);
          a.x -= push;
          b.x += push;
        } else {
          const push = (oy / 2) * Math.sign(dy || 1);
          a.y -= push;
          b.y += push;
        }
      }
    }
    const pull = moved ? 0.04 : 0.12;
    for (let i = 0; i < n; i++) {
      const p = pos[i]!;
      const a = anchors[i]!;
      p.x += (a.x - p.x) * pull;
      p.y += (a.y - p.y) * pull;
      p.x = Math.max(-limX, Math.min(limX, p.x));
      p.y = Math.max(-limY, Math.min(limY, p.y));
    }
    if (!moved && it > 4) break;
  }
  // A last separation pass without the pull, so the result is overlap-free whenever it fits.
  for (let pass = 0; pass < 40; pass++) {
    let moved = false;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const a = pos[i]!;
        const b = pos[j]!;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const ox = cw - Math.abs(dx);
        const oy = ch - Math.abs(dy);
        if (ox <= 0.01 || oy <= 0.01) continue;
        moved = true;
        if (ox / cw < oy / ch) {
          const push = (ox / 2 + 0.01) * Math.sign(dx || (i % 2 ? 1 : -1));
          a.x -= push;
          b.x += push;
        } else {
          const push = (oy / 2 + 0.01) * Math.sign(dy || (j % 2 ? 1 : -1));
          a.y -= push;
          b.y += push;
        }
      }
    }
    if (!moved) break;
  }

  items.forEach((s, i) => {
    out.set(s.id, pos[i]!);
  });
  return out;
}

/** True when two laid-out cards overlap (used by tests and the dev overlay). */
export function overlaps(a: Point, b: Point, card: Size, gap = 0): boolean {
  return Math.abs(a.x - b.x) < card.w + gap - 0.02 && Math.abs(a.y - b.y) < card.h + gap - 0.02;
}

/**
 * Parallax depth (CSS translateZ px) per item from its `z`, normalised over the constellation to
 * ±range. Items without `z` get a stable pseudo-depth from their id; if every z is equal the
 * cards sit on one plane.
 */
export function depthOffsets(items: readonly { id: string; z: number | null }[], range = 120): Map<string, number> {
  const out = new Map<string, number>();
  const zs = items.map((i) => i.z).filter((z): z is number => z !== null && Number.isFinite(z));
  const min = zs.length ? Math.min(...zs) : 0;
  const max = zs.length ? Math.max(...zs) : 0;
  for (const it of items) {
    let t: number;
    if (it.z !== null && Number.isFinite(it.z)) t = max > min ? ((it.z - min) / (max - min)) * 2 - 1 : 0;
    else t = ((hashString(it.id) % 1000) / 999) * 1.2 - 0.6;
    out.set(it.id, Math.round(t * range * 10) / 10 || 0);
  }
  return out;
}

/** Card scale for a depth: nearer cards are a little larger. */
export function depthScale(z: number, range = 120): number {
  return 1 + (z / range) * 0.08;
}

/** Scene tilt (deg) from a pointer position normalised to [-1, 1] on both axes. */
export function tiltFor(px: number, py: number, maxDeg = 4): { rx: number; ry: number } {
  const cx = Math.max(-1, Math.min(1, px));
  const cy = Math.max(-1, Math.min(1, py));
  return { rx: Math.round(-cy * maxDeg * 100) / 100 || 0, ry: Math.round(cx * maxDeg * 100) / 100 || 0 };
}
