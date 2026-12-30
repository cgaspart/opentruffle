/**
 * Camera and zoom maths for the Map (pure). Screen distances in sigma scale with 1 / camera
 * ratio, so a cluster's on-screen radius at any ratio follows from its radius at ratio 1.
 */

export interface Viewport {
  width: number;
  height: number;
}

export const MIN_CAMERA_RATIO = 0.0008;
export const MAX_CAMERA_RATIO = 2.5;

/** Share of the smaller viewport side a focused cluster's diameter fills. */
export const FOCUS_FILL = 0.78;

export const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/**
 * Camera ratio that makes a circle of `radiusAtRatio1` screen px (measured at ratio 1) fill
 * `fill` of the smaller viewport side. `reserved` px are kept free at the top and bottom
 * (breadcrumb, bottom bar), so the usable height shrinks.
 */
export function fitRatio(
  radiusAtRatio1: number,
  vp: Viewport,
  o: { fill?: number; reserved?: number; min?: number; max?: number } = {},
): number {
  const fill = o.fill ?? FOCUS_FILL;
  const usableH = Math.max(80, vp.height - (o.reserved ?? 0));
  const side = Math.max(1, Math.min(vp.width, usableH));
  const desired = (side * fill) / 2;
  if (!(radiusAtRatio1 > 0) || !Number.isFinite(radiusAtRatio1)) return 1;
  return clamp(radiusAtRatio1 / desired, o.min ?? MIN_CAMERA_RATIO, o.max ?? MAX_CAMERA_RATIO);
}

/** On-screen radius at camera ratio `ratio`, given the radius at ratio 1. */
export const radiusAt = (radiusAtRatio1: number, ratio: number): number => radiusAtRatio1 / Math.max(ratio, 1e-9);

/** Room kept above the whole map for the topmost cluster's label (a pill plus its clearance). */
export const HOME_LABEL_ROOM = 48;
/** Room kept below the whole map, clear of the Ask bar. */
export const HOME_MARGIN = 20;

/**
 * Camera ratio that shows the whole map between the breadcrumb row and the Ask bar.
 * `heightAtRatio1` is the map's height on screen at ratio 1, where sigma has already fitted it to
 * the viewport, so the ratio never goes below 1 (that would push the sides out of view). A map
 * that is wider than the screen is tall needs no zooming out at all: it is short enough already.
 */
export function homeRatio(heightAtRatio1: number, room: number): number {
  if (!(heightAtRatio1 > 0) || !Number.isFinite(heightAtRatio1)) return 1;
  return clamp(heightAtRatio1 / Math.max(80, room), 1, MAX_CAMERA_RATIO);
}

/** Smoothstep between edges a and b (a < b). */
function ramp(x: number, a: number, b: number): number {
  if (x <= a) return 0;
  if (x >= b) return 1;
  const t = (x - a) / (b - a);
  return t * t * (3 - 2 * t);
}

/** Screen radius below which a sub-cluster's label is hidden (it would collide with siblings). */
export const LABEL_MIN_RADIUS = 34;

/**
 * Cluster label opacity by zoom (§5.3 "fading by zoom level"). Labels fade in once their cluster
 * is big enough on screen to own a label (top-level ones always can), and a cluster with
 * sub-clusters fades out as it fills the screen, handing over to its children's labels.
 */
export function labelOpacity(o: {
  radiusPx: number;
  depth: number;
  hasChildren: boolean;
  viewportMin: number;
  /** Depth of the breadcrumb focus (-1 at "All"). */
  focusDepth: number;
}): number {
  // Ancestors of the focus and the focus itself are in the breadcrumb already.
  if (o.depth <= o.focusDepth) return 0;
  const fadeIn = o.depth === o.focusDepth + 1 ? 1 : ramp(o.radiusPx, LABEL_MIN_RADIUS, LABEL_MIN_RADIUS * 1.7);
  const fadeOut = o.hasChildren ? 1 - ramp(o.radiusPx, o.viewportMin * 0.32, o.viewportMin * 0.55) : 1;
  return Math.round(fadeIn * fadeOut * 100) / 100;
}

/** Space between a label and the top of its cluster's dots (px). */
export const LABEL_CLEARANCE = 6;
/**
 * A cluster whose on-screen radius is up to this many label heights has its label above it; by
 * twice that the label is back on the cluster's centre.
 */
export const LABEL_LIFT_UNTIL = 2;

/**
 * How far above its cluster's centre a label's own centre sits (px). A pill centred on the
 * cluster hides the cluster whenever the dots take less room on screen than the pill (tight
 * clusters, or any cluster seen from far out), so the name floated over nothing. The pill of a
 * small cluster sits just above its dots instead; as the cluster grows on screen the pill eases
 * back to the centre, where it names a region and hides little of it.
 */
export function labelLift(radiusPx: number, labelHeight: number): number {
  const r = radiusPx > 0 && Number.isFinite(radiusPx) ? radiusPx : 0;
  const h = labelHeight > 0 && Number.isFinite(labelHeight) ? labelHeight : 0;
  if (h === 0) return 0;
  const until = h * LABEL_LIFT_UNTIL;
  const above = Math.min(r, until) + h / 2 + LABEL_CLEARANCE;
  return above * (1 - ramp(r, until, until * 2));
}

/** Zooming out by hand this many times past the focus's framing pops the breadcrumb. */
export const POP_ZOOM_OUT = 2.4;

/**
 * Whether a manual zoom-out has left the focused cluster behind. It compares the camera with the
 * ratio the focus was framed at, rather than the cluster's size on screen, so the decision does
 * not depend on the insets (an answer sheet opening or closing) or on the cluster's radius (a
 * singleton leaf has none).
 */
export function shouldPopFocus(ratio: number, framedRatio: number, maxRatio: number = MAX_CAMERA_RATIO): boolean {
  if (!(framedRatio > 0) || !Number.isFinite(framedRatio) || !Number.isFinite(ratio)) return false;
  // The camera cannot zoom out past `maxRatio`, so a focus framed (or handed over by a manual
  // zoom) at a wide ratio must pop before that limit, or zooming out would never leave it. It
  // still never pops close to its own framing.
  const threshold = Math.max(framedRatio * POP_MIN_MARGIN, Math.min(framedRatio * POP_ZOOM_OUT, maxRatio * POP_AT_MAX));
  if (ratio > threshold) return true;
  // Zoomed all the way out: whatever the focus, the person has left it.
  return ratio >= maxRatio * 0.995 && ratio > framedRatio * 1.01;
}

/** A focus framed wide pops this far out at least (and never at its own framing). */
export const POP_MIN_MARGIN = 1.15;
/** Share of the camera's zoom-out limit by which a focus pops at the latest. */
export const POP_AT_MAX = 0.9;

/**
 * Share of the usable viewport side a sub-cluster's radius must reach before a manual zoom-in
 * hands the breadcrumb to it (the framing fills `FOCUS_FILL / 2`, so this is ~77% of a framing).
 * It sits well above the pop point (`FOCUS_FILL / 2 / POP_ZOOM_OUT` ≈ 0.16) so the two never
 * fight.
 */
export const PUSH_FILL = 0.3;

/** The free part of the viewport (between the breadcrumb and the bottom bar or sheet). */
export interface Band {
  width: number;
  height: number;
  top: number;
  bottom: number;
}

/** Shorter side of the free band, as `fitRatio` measures it. */
export function usableSide(b: Band): number {
  return Math.max(1, Math.min(b.width, Math.max(80, b.height - b.top - b.bottom)));
}

export interface OnScreenCircle {
  id: string;
  /** Centre in viewport px. */
  x: number;
  y: number;
  radiusPx: number;
}

/**
 * The sub-cluster a manual zoom-in has moved into, if any: one that contains the point the
 * person is zooming at (the mouse pointer, or the centre of the free band for touch and
 * keyboard) and fills at least `PUSH_FILL` of the band's shorter side. When several do, the one
 * whose centre is closest to that point wins.
 */
export function zoomedChild(
  children: readonly OnScreenCircle[],
  band: Band,
  at?: { x: number; y: number } | null,
  near?: (id: string, at: { x: number; y: number }, within: number) => boolean,
): string | null {
  const side = usableSide(band);
  const ax = at ? at.x : band.width / 2;
  const ay = at ? at.y : band.top + (band.height - band.top - band.bottom) / 2;
  let best: { id: string; d: number } | null = null;
  for (const c of children) {
    if (!(c.radiusPx >= side * PUSH_FILL) || !Number.isFinite(c.radiusPx)) continue;
    const d = Math.hypot(c.x - ax, c.y - ay);
    if (d > c.radiusPx) continue;
    if (best && d >= best.d) continue;
    // A circle is only an outline: zooming at empty space inside it is not zooming into it.
    if (near && !near(c.id, { x: ax, y: ay }, pushReach(c.radiusPx))) continue;
    best = { id: c.id, d };
  }
  return best?.id ?? null;
}

/**
 * How close (viewport px) one of a sub-cluster's points must be to where the person zooms for
 * the zoom to count as going into it.
 */
export const pushReach = (radiusPx: number): number => Math.max(48, radiusPx * 0.7);

/** A cluster label's box on screen: centre and size (px). */
export interface LabelBox {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Space kept between two labels (px). */
export const LABEL_GAP = 4;

/** What decides which of two colliding labels stays. */
export interface LabelRank {
  id: string;
  depth: number;
  size: number;
  /** Zoom fade (`labelOpacity`). */
  opacity: number;
}

/**
 * Label importance, most important first: the ask's focus cluster, then labels that are fully in
 * (not fading), then shallower clusters (a top-level label before its sub-clusters'), then
 * bigger ones; the id breaks ties so the choice is stable from frame to frame.
 */
export function compareLabels(a: LabelRank, b: LabelRank, accent: string | null = null): number {
  if ((a.id === accent) !== (b.id === accent)) return a.id === accent ? -1 : 1;
  const sa = a.opacity >= 0.5;
  const sb = b.opacity >= 0.5;
  if (sa !== sb) return sa ? -1 : 1;
  return a.depth - b.depth || b.size - a.size || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * Label collision handling: labels are placed in the given order (most important first) and one
 * that would overlap a label already placed is left out, so pills never pile up and a tap always
 * lands on the label it shows; zooming in spreads the clusters and brings the others back.
 * Labels are kept inside `area` (the viewport between the breadcrumb row and the Ask bar).
 * Returns the centre of every placed label; ids not in the result are hidden.
 */
export function placeLabels(
  boxes: readonly LabelBox[],
  area: { left: number; top: number; right: number; bottom: number },
  gap: number = LABEL_GAP,
): Map<string, { x: number; y: number }> {
  const out = new Map<string, { x: number; y: number }>();
  const placed: { l: number; t: number; r: number; b: number }[] = [];
  const fit = (v: number, half: number, lo: number, hi: number) =>
    hi - lo < 2 * half ? (lo + hi) / 2 : Math.min(hi - half, Math.max(lo + half, v));
  for (const b of boxes) {
    if (!Number.isFinite(b.x) || !Number.isFinite(b.y)) continue;
    const x = fit(b.x, b.w / 2, area.left, area.right);
    const y = fit(b.y, b.h / 2, area.top, area.bottom);
    const box = { l: x - b.w / 2, t: y - b.h / 2, r: x + b.w / 2, b: y + b.h / 2 };
    const hit = placed.some((p) => box.l < p.r + gap && box.r > p.l - gap && box.t < p.b + gap && box.b > p.t - gap);
    if (hit) continue;
    placed.push(box);
    out.set(b.id, { x, y });
  }
  return out;
}

/**
 * Card scale of the constellation relative to the zoom it was laid out at. Cards zoom with the
 * map but within limits; below `hideBelow` they are hidden (the dots are clearer).
 */
export function constellationScale(layoutRatio: number, ratio: number): number {
  return clamp(layoutRatio / Math.max(ratio, 1e-9), 0, 1.6);
}

export const CONSTELLATION_HIDE_BELOW = 0.45;

/** Animation length for camera moves, shorter for small hops, none with reduced motion. */
export function flightDuration(fromRatio: number, toRatio: number, reducedMotion: boolean): number {
  if (reducedMotion) return 0;
  const zoomSteps = Math.abs(Math.log2(Math.max(toRatio, 1e-9) / Math.max(fromRatio, 1e-9)));
  // Leaf cards wait for the camera to settle before they can be tapped.
  return Math.round(clamp(240 + zoomSteps * 45, 240, 560));
}
