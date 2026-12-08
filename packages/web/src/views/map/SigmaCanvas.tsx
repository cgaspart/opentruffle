import { SigmaContainer, useSigma } from '@react-sigma/core';
import { useReducedMotion } from 'motion/react';
import { type ReactNode, useCallback, useEffect, useMemo, useRef } from 'react';
import type { Camera } from 'sigma';
import type { CameraState, SigmaOptions } from 'sigma/types';
import { flightDuration, MAX_CAMERA_RATIO, MIN_CAMERA_RATIO, shouldPopFocus } from './camera';
import { type DisplayState, type MapGraph, type PointAttrs, pointDisplay } from './graph';
import type { MapIndex } from './model';
import {
  circleCameraState,
  homeCameraState,
  type Insets,
  isAlive,
  pointCameraState,
  screenRadius,
} from './sigma-camera';
import { useMapUi } from './store';

export interface FocusChange {
  /** Replace the history entry instead of pushing one. */
  replace: boolean;
}

export interface SigmaCanvasProps {
  index: MapIndex;
  graph: MapGraph;
  display: DisplayState;
  focusId: string | null;
  insets: Insets;
  onFocus: (id: string | null, o: FocusChange) => void;
  onPoint: (id: string) => void;
  onStage: () => void;
  children?: ReactNode;
}

/** Zoom ratio used when flying to a single item. */
const ITEM_ZOOM = 0.06;

/**
 * The WebGL canvas (§5.3 `SigmaCanvas`): sigma 4 through `@react-sigma/core`, one node per item,
 * coloured by top-level cluster and sized by recency. Overlays (labels, constellation) render as
 * children so they can read the sigma instance.
 */
export function SigmaCanvas({
  index,
  graph,
  display,
  focusId,
  insets,
  onFocus,
  onPoint,
  onStage,
  children,
}: SigmaCanvasProps) {
  const displayRef = useRef(display);
  displayRef.current = display;

  // Stable options: SigmaContainer re-creates sigma whenever they change.
  const options = useMemo<Partial<SigmaOptions>>(
    () => ({
      settings: {
        renderLabels: false,
        renderEdgeLabels: false,
        enableEdgeEvents: false,
        itemSizesReference: 'screen',
        // Points grow gently when zooming in, so deep zoom still reads as dots, not blobs.
        zoomToSizeRatioFunction: (ratio: number) => ratio ** 0.3,
        minCameraRatio: MIN_CAMERA_RATIO,
        maxCameraRatio: MAX_CAMERA_RATIO,
        enableCameraRotation: false,
        enableCameraMouseRotation: false,
        stagePadding: 40,
        nodePickingPadding: 5,
        zoomDuration: 220,
        // No pan boundaries: they would stop the camera from centring clusters near the map's edge.
      },
      nodeReducer: (key, _data, attrs, state) => ({
        ...pointDisplay(key, attrs as PointAttrs, displayRef.current, state.isHovered),
        cursor: 'pointer',
      }),
    }),
    [],
  );

  return (
    <SigmaContainer
      graph={graph}
      options={options}
      className="relative size-full bg-transparent [&>.sigma-container]:absolute [&>.sigma-container]:inset-0"
      style={{ background: 'transparent' }}
    >
      <MapController
        index={index}
        display={display}
        focusId={focusId}
        insets={insets}
        onFocus={onFocus}
        onPoint={onPoint}
        onStage={onStage}
      />
      {children}
    </SigmaContainer>
  );
}

/** Events, reducer refreshes and the camera director (flies to the breadcrumb focus). */
function MapController({
  index,
  display,
  focusId,
  insets,
  onFocus,
  onPoint,
  onStage,
}: Omit<SigmaCanvasProps, 'graph' | 'children'>) {
  const sigma = useSigma();
  const reduce = useReducedMotion() ?? false;
  const latest = useRef({ index, focusId, insets, onFocus, onPoint, onStage, reduce });
  latest.current = { index, focusId, insets, onFocus, onPoint, onStage, reduce };
  /** A focus change caused by zooming out by hand: the camera is already where it should be. */
  const skipFlight = useRef<{ id: string | null } | null>(null);
  const firstFlight = useRef(true);
  /**
   * Bumped by each flight the controller starts; non-zero while one is in the air. Sigma's own
   * wheel and pinch zooms are animations too, so `camera.isAnimating()` cannot tell them apart.
   */
  const flight = useRef(0);
  const flying = useRef(false);
  const startFlight = useCallback((camera: Camera, target: CameraState, duration: number) => {
    const id = ++flight.current;
    flying.current = true;
    void camera.animate(target, { duration, easing: 'cubicInOut' }).finally(() => {
      if (flight.current === id) flying.current = false;
    });
  }, []);

  // Re-run the node reducer when the emphasis changes (the reducer reads it from a ref).
  // biome-ignore lint/correctness/useExhaustiveDependencies: `display` is the trigger, not an input
  useEffect(() => {
    if (isAlive(sigma)) sigma.refresh();
  }, [sigma, display]);

  useEffect(() => {
    const clickNode = ({ node }: { node: string }) => latest.current.onPoint(node);
    const clickStage = () => latest.current.onStage();
    sigma.on('clickNode', clickNode);
    sigma.on('clickStage', clickStage);
    return () => {
      sigma.off('clickNode', clickNode);
      sigma.off('clickStage', clickStage);
    };
  }, [sigma]);

  // Fly to the focus: a cluster's bounding circle, or the whole map at "All". A rebuild (new
  // `index`) re-frames; insets are read live so a resize alone never moves the camera.
  useEffect(() => {
    if (!isAlive(sigma)) return;
    const skip = skipFlight.current;
    skipFlight.current = null;
    if (skip && skip.id === focusId) return;
    const camera = sigma.getCamera();
    const { insets: ins, reduce: rm } = latest.current;
    const c = focusId ? index.clusters.get(focusId) : undefined;
    const target = c ? circleCameraState(sigma, c, ins) : homeCameraState(sigma, ins);
    const duration = firstFlight.current ? 0 : flightDuration(camera.ratio, target.ratio, rm);
    firstFlight.current = false;
    if (duration === 0) {
      flight.current++;
      flying.current = false;
      camera.cancelAnimation();
      camera.setState(target);
    } else {
      startFlight(camera, target, duration);
    }
  }, [sigma, index, focusId, startFlight]);

  // Zooming out by hand past the focused cluster pops the breadcrumb.
  useEffect(() => {
    const camera = sigma.getCamera();
    const onUpdate = () => {
      const { focusId: f, index: idx } = latest.current;
      if (!f || flying.current || !isAlive(sigma)) return;
      const c = idx.clusters.get(f);
      if (!c) return;
      const { width, height } = sigma.getDimensions();
      if (!shouldPopFocus(screenRadius(sigma, c), Math.min(width, height))) return;
      const parent = c.parent_id !== null && idx.clusters.has(c.parent_id) ? c.parent_id : null;
      skipFlight.current = { id: parent };
      latest.current.focusId = parent;
      latest.current.onFocus(parent, { replace: true });
    };
    camera.on('updated', onUpdate);
    return () => {
      camera.off('updated', onUpdate);
    };
  }, [sigma]);

  // One-shot flights to an item (search results, "Show on map").
  const fly = useMapUi((s) => s.fly);
  useEffect(() => {
    if (!fly || !isAlive(sigma)) return;
    const camera = sigma.getCamera();
    const { insets: ins, reduce: rm } = latest.current;
    const target = pointCameraState(sigma, { x: fly.x, y: fly.y }, Math.min(camera.ratio, ITEM_ZOOM), ins);
    startFlight(camera, target, flightDuration(camera.ratio, target.ratio, rm));
  }, [sigma, fly, startFlight]);

  return null;
}
