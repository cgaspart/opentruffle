import type Sigma from 'sigma';
import type { CameraState, Coordinates } from 'sigma/types';
import { fitRatio, HOME_LABEL_ROOM, HOME_MARGIN, homeRatio, MAX_CAMERA_RATIO, MIN_CAMERA_RATIO } from './camera';

/**
 * Camera targets computed through sigma's own coordinate conversions, so they stay right whatever
 * normalisation sigma applied to the graph.
 */

/** Screen space kept clear of the map's content: breadcrumb above, Ask bar below, side safe areas. */
export interface Insets {
  top: number;
  bottom: number;
  left?: number;
  right?: number;
}

export interface Circle {
  x: number;
  y: number;
  radius: number;
}

export const DEFAULT_CAMERA: CameraState = { x: 0.5, y: 0.5, ratio: 1, angle: 0 };

const dist = (a: Coordinates, b: Coordinates) => Math.hypot(a.x - b.x, a.y - b.y);

const processed = new WeakSet<Sigma>();
const seen = new WeakSet<Sigma>();
const killed = new WeakSet<Sigma>();

/**
 * Whether a sigma instance can still be used. `SigmaContainer` kills its instance on unmount
 * (and would on a new graph or options) before its children's effects are cleaned up, so every
 * effect and event handler checks this first.
 */
export function isAlive(sigma: Sigma): boolean {
  if (!seen.has(sigma)) {
    seen.add(sigma);
    sigma.once('kill', () => killed.add(sigma));
  }
  return !killed.has(sigma);
}

/**
 * Sigma normalises the graph lazily, on its first frame. Coordinate conversions before that use
 * a stale normalisation, so the first conversion on an instance forces a synchronous refresh.
 */
export function ensureProcessed(sigma: Sigma): void {
  if (processed.has(sigma)) return;
  processed.add(sigma);
  sigma.refresh();
}

/**
 * Camera state that frames `c` in the free part of the viewport: centred between the insets and
 * filling most of the smaller side.
 */
export function circleCameraState(sigma: Sigma, c: Circle, insets: Insets): CameraState {
  ensureProcessed(sigma);
  const { width, height } = sigma.getDimensions();
  const center = sigma.graphToFramedGraph({ x: c.x, y: c.y });
  const at1: CameraState = { x: center.x, y: center.y, ratio: 1, angle: 0 };
  const r1 = dist(
    sigma.graphToViewport({ x: c.x, y: c.y }, { cameraState: at1 }),
    sigma.graphToViewport({ x: c.x + Math.max(c.radius, 1e-9), y: c.y }, { cameraState: at1 }),
  );
  const ratio = fitRatio(r1, { width, height }, { reserved: insets.top + insets.bottom });
  // Shift so the circle sits in the middle of the free band rather than the whole viewport.
  const dy = (insets.top - insets.bottom) / 2;
  const target: CameraState = { x: center.x, y: center.y, ratio, angle: 0 };
  const shifted = sigma.viewportToFramedGraph({ x: width / 2, y: height / 2 - dy }, { cameraState: target });
  return { x: shifted.x, y: shifted.y, ratio, angle: 0 };
}

/** Current on-screen radius of a circle in graph coordinates. */
export function screenRadius(sigma: Sigma, c: Circle): number {
  ensureProcessed(sigma);
  return dist(sigma.graphToViewport({ x: c.x, y: c.y }), sigma.graphToViewport({ x: c.x + c.radius, y: c.y }));
}

/** Centres a single point at the given zoom ratio. */
export function pointCameraState(sigma: Sigma, p: Coordinates, ratio: number, insets: Insets): CameraState {
  ensureProcessed(sigma);
  const { width, height } = sigma.getDimensions();
  const center = sigma.graphToFramedGraph(p);
  const r = Math.min(MAX_CAMERA_RATIO, Math.max(MIN_CAMERA_RATIO, ratio));
  const target: CameraState = { x: center.x, y: center.y, ratio: r, angle: 0 };
  const dy = (insets.top - insets.bottom) / 2;
  const shifted = sigma.viewportToFramedGraph({ x: width / 2, y: height / 2 - dy }, { cameraState: target });
  return { x: shifted.x, y: shifted.y, ratio: r, angle: 0 };
}

/**
 * The whole map in the free band: below the breadcrumb row (with room for the topmost cluster's
 * label) and above the Ask bar. It zooms out only as far as the map's height needs, so a map
 * that is bound by the viewport's width (most maps on a phone) keeps sigma's own fit.
 */
export function homeCameraState(sigma: Sigma, insets: Insets): CameraState {
  ensureProcessed(sigma);
  const { width, height } = sigma.getDimensions();
  const top = insets.top + HOME_LABEL_ROOM;
  const bottom = insets.bottom + HOME_MARGIN;
  // The pinned layout box (`setCustomBBox`), not the live extent: the dots may still be moving.
  const box = sigma.getCustomBBox() ?? sigma.getBBox();
  const at1 = { cameraState: DEFAULT_CAMERA };
  const heightAt1 = Math.abs(
    sigma.graphToViewport({ x: box.x[0], y: box.y[0] }, at1).y -
      sigma.graphToViewport({ x: box.x[0], y: box.y[1] }, at1).y,
  );
  const base: CameraState = { ...DEFAULT_CAMERA, ratio: homeRatio(heightAt1, height - top - bottom) };
  const dy = (top - bottom) / 2;
  const shifted = sigma.viewportToFramedGraph({ x: width / 2, y: height / 2 - dy }, { cameraState: base });
  return { ...base, x: shifted.x, y: shifted.y };
}

/**
 * Overlays (labels, cards) sit above sigma's mouse layer; wheel gestures over them would stop
 * zooming the map. Re-dispatch them to sigma so zoom works wherever the pointer is.
 */
export function forwardWheel(sigma: Sigma, e: WheelEvent): void {
  if (!isAlive(sigma)) return;
  sigma.getMouseLayer().dispatchEvent(
    new WheelEvent('wheel', {
      deltaX: e.deltaX,
      deltaY: e.deltaY,
      deltaZ: e.deltaZ,
      deltaMode: e.deltaMode,
      clientX: e.clientX,
      clientY: e.clientY,
      screenX: e.screenX,
      screenY: e.screenY,
      ctrlKey: e.ctrlKey,
      metaKey: e.metaKey,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
      bubbles: true,
      cancelable: true,
    }),
  );
}
