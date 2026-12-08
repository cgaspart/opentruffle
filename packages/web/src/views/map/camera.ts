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

/** Zooming out by hand this many times past the focus's framing pops the breadcrumb. */
export const POP_ZOOM_OUT = 2.4;

/**
 * Whether a manual zoom-out has left the focused cluster behind. It compares the camera with the
 * ratio the focus was framed at, rather than the cluster's size on screen, so the decision does
 * not depend on the insets (an answer sheet opening or closing) or on the cluster's radius (a
 * singleton leaf has none).
 */
export function shouldPopFocus(ratio: number, framedRatio: number): boolean {
  if (!(framedRatio > 0) || !Number.isFinite(framedRatio) || !Number.isFinite(ratio)) return false;
  return ratio > framedRatio * POP_ZOOM_OUT;
}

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
): string | null {
  const side = usableSide(band);
  const ax = at ? at.x : band.width / 2;
  const ay = at ? at.y : band.top + (band.height - band.top - band.bottom) / 2;
  let best: { id: string; d: number } | null = null;
  for (const c of children) {
    if (!(c.radiusPx >= side * PUSH_FILL) || !Number.isFinite(c.radiusPx)) continue;
    const d = Math.hypot(c.x - ax, c.y - ay);
    if (d > c.radiusPx) continue;
    if (!best || d < best.d) best = { id: c.id, d };
  }
  return best?.id ?? null;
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
  return Math.round(clamp(420 + zoomSteps * 90, 420, 1100));
}
