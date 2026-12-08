import type { Adapter } from '@opentruffle/shared';

/**
 * Orb colours (§4.7.5 Summary, §1.4 L20). The backend derives each adapter's palette by hashing
 * the lesson categories and mixing it with the parent's palette, so colours accumulate. The
 * gallery adds one more cue: an orb's saturation grows with its depth in the adapter tree, so
 * the first dream is a faint tint over the grey base orb and later ones are fully lit.
 */

/** The base model's orb: no personalization yet (§5.3 "base orb is grey"). */
export const BASE_GREY: readonly string[] = ['#c9c7d3', '#a9a6b8', '#dedce6', '#8f8c9f'];

/** The neutral the palette is mixed toward for shallow adapters. */
const NEUTRAL = '#aaa7b8';

/** Number of colour stops an orb paints with. */
export const ORB_STOPS = 4;

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

const HEX = /^#?([0-9a-f]{6})$/i;

export function hexToRgb(hex: string): Rgb | null {
  const m = HEX.exec(hex.trim());
  if (!m?.[1]) return null;
  const n = Number.parseInt(m[1], 16);
  return { r: (n >> 16) & 0xff, g: (n >> 8) & 0xff, b: n & 0xff };
}

export function rgbToHex({ r, g, b }: Rgb): string {
  const c = (v: number) =>
    Math.round(Math.min(255, Math.max(0, v)))
      .toString(16)
      .padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`;
}

/** Linear mix in sRGB: `t = 0` gives `a`, `t = 1` gives `b`. Invalid input falls back to the other side. */
export function mixHex(a: string, b: string, t: number): string {
  const x = hexToRgb(a);
  const y = hexToRgb(b);
  if (!x) return y ? rgbToHex(y) : NEUTRAL;
  if (!y) return rgbToHex(x);
  const k = Math.min(1, Math.max(0, t));
  return rgbToHex({ r: x.r + (y.r - x.r) * k, g: x.g + (y.g - x.g) * k, b: x.b + (y.b - x.b) * k });
}

/** How much of the palette shows through at a given depth (1 = the first dream). */
export function colourIntensity(depth: number): number {
  if (depth <= 0) return 0;
  return Math.min(1, 0.45 + 0.11 * (depth - 1));
}

/**
 * The colour stops of an orb. `palette` null or empty paints the grey base orb; otherwise the
 * palette is cycled to ORB_STOPS colours and mixed toward neutral by the adapter's depth.
 */
export function orbColors(palette: readonly string[] | null | undefined, depth = 1): string[] {
  const valid = (palette ?? []).filter((c) => hexToRgb(c) !== null);
  if (valid.length === 0 || depth <= 0) return [...BASE_GREY];
  const k = colourIntensity(depth);
  return Array.from({ length: ORB_STOPS }, (_, i) => mixHex(NEUTRAL, valid[i % valid.length]!, k));
}

/**
 * Depth of each adapter in the version tree: an adapter trained from the base has depth 1, its
 * child 2, and so on. Parents missing from the list count as base; cycles are cut.
 */
export function adapterDepths(adapters: readonly Pick<Adapter, 'id' | 'parent_id'>[]): Map<string, number> {
  const byId = new Map(adapters.map((a) => [a.id, a]));
  const memo = new Map<string, number>();
  const depthOf = (id: string, seen: Set<string>): number => {
    const known = memo.get(id);
    if (known !== undefined) return known;
    const a = byId.get(id);
    if (!a) return 0;
    if (seen.has(id)) return 1;
    seen.add(id);
    const d = a.parent_id && byId.has(a.parent_id) ? depthOf(a.parent_id, seen) + 1 : 1;
    memo.set(id, d);
    return d;
  };
  for (const a of adapters) depthOf(a.id, new Set());
  return memo;
}
