import { SigmaContainer, useSigma } from '@react-sigma/core';
import { useReducedMotion } from 'motion/react';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Camera } from 'sigma';
import type { CameraState, SigmaOptions } from 'sigma/types';
import { GraphAnimator, REVEAL_MS, revealOrigin, UPDATE_MS } from './animate';
import { flightDuration, MAX_CAMERA_RATIO, MIN_CAMERA_RATIO, shouldPopFocus, zoomedChild } from './camera';
import { FlightContext, FlightTracker, useFlights } from './flights';
import {
  createMapGraph,
  type DisplayState,
  graphBBox,
  type MapGraph,
  type PointAttrs,
  pointDisplay,
  pointTargets,
  type Recency,
} from './graph';
import { childrenOf, focusCircle, type MapIndex, subtreePoints } from './model';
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
  /** What is known about recency (point sizes). */
  recency: Recency;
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
 * coloured by top-level cluster and sized by recency. The canvas keeps one graph for its whole
 * life: new layouts (a rebuild, All time ↔ Now) are tweened into it rather than replacing it, so
 * the dots move instead of jumping. Overlays (labels, constellation) render as children so they
 * can read the sigma instance.
 */
export function SigmaCanvas({
  index,
  recency,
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
  // One graph per canvas: SigmaContainer re-creates sigma whenever the graph prop changes.
  const [graph] = useState(createMapGraph);
  const [flights] = useState(() => new FlightTracker());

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
      <FlightContext.Provider value={flights}>
        <MapController
          graph={graph}
          index={index}
          recency={recency}
          display={display}
          focusId={focusId}
          insets={insets}
          onFocus={onFocus}
          onPoint={onPoint}
          onStage={onStage}
        />
        {children}
      </FlightContext.Provider>
    </SigmaContainer>
  );
}

/**
 * Events, reducer refreshes, the point animation and the camera director: flies to the breadcrumb
 * focus, and keeps the breadcrumb in step with manual zooms (out of the focus pops it, into a
 * sub-cluster pushes it).
 */
function MapController({
  graph,
  index,
  recency,
  display,
  focusId,
  insets,
  onFocus,
  onPoint,
  onStage,
}: Omit<SigmaCanvasProps, 'children'> & { graph: MapGraph }) {
  const sigma = useSigma();
  const flights = useFlights();
  const reduce = useReducedMotion() ?? false;
  const latest = useRef({ index, focusId, insets, onFocus, onPoint, onStage, reduce });
  latest.current = { index, focusId, insets, onFocus, onPoint, onStage, reduce };
  /** A focus change caused by zooming by hand: the camera is already where it should be. */
  const skipFlight = useRef<{ id: string | null } | null>(null);
  const firstFlight = useRef(true);
  /**
   * Camera ratio the focus was framed at (by a flight, or where a manual zoom handed it over).
   * Manual zooms are measured against it, so the insets in force later do not matter.
   */
  const framed = useRef<{ id: string | null; ratio: number } | null>(null);
  const [animator] = useState(() => new GraphAnimator(graph));
  useEffect(() => () => animator.dispose(), [animator]);

  const startFlight = useCallback(
    (camera: Camera, target: CameraState, duration: number) => {
      const id = flights.start();
      void camera.animate(target, { duration, easing: 'cubicInOut' }).finally(() => flights.land(id));
    },
    [flights],
  );

  /** Ratio that frames `id` (or the whole map) with the current insets. */
  const fitFor = useCallback(
    (idx: MapIndex, id: string | null, ins: Insets): number => {
      const circle = id ? focusCircle(idx, id) : null;
      return (circle ? circleCameraState(sigma, circle, ins) : homeCameraState(sigma, ins)).ratio;
    },
    [sigma],
  );

  // Tween the graph to the index's points: a reveal the first time, a move after that. The
  // bounding box is pinned to the final layout so sigma never rescales mid-animation and camera
  // targets computed now stay right.
  useEffect(() => {
    if (!isAlive(sigma)) return;
    const first = graph.order === 0;
    sigma.setCustomBBox(graphBBox(index));
    animator.sync(pointTargets(index, recency), {
      duration: latest.current.reduce ? 0 : first ? REVEAL_MS : UPDATE_MS,
      origin: first ? revealOrigin(index) : undefined,
    });
    // Process now (normalisation included): the camera effect below converts coordinates.
    sigma.refresh();
  }, [sigma, graph, animator, index, recency]);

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
    const circle = focusId ? focusCircle(index, focusId) : null;
    const target = circle ? circleCameraState(sigma, circle, ins) : homeCameraState(sigma, ins);
    framed.current = { id: focusId, ratio: target.ratio };
    const duration = firstFlight.current ? 0 : flightDuration(camera.ratio, target.ratio, rm);
    firstFlight.current = false;
    if (duration === 0) {
      camera.cancelAnimation();
      camera.setState(target);
      flights.land();
    } else {
      startFlight(camera, target, duration);
    }
  }, [sigma, index, focusId, startFlight, flights]);

  // Where the mouse is over the map (viewport px): wheel zooms aim there, not at the centre.
  const pointer = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (e.pointerType === 'touch' || !isAlive(sigma)) {
        pointer.current = null;
        return;
      }
      const r = sigma.getContainer().getBoundingClientRect();
      const x = e.clientX - r.left;
      const y = e.clientY - r.top;
      pointer.current = x >= 0 && y >= 0 && x <= r.width && y <= r.height ? { x, y } : null;
    };
    const onLeave = () => {
      pointer.current = null;
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    document.documentElement.addEventListener('pointerleave', onLeave);
    return () => {
      window.removeEventListener('pointermove', onMove);
      document.documentElement.removeEventListener('pointerleave', onLeave);
    };
  }, [sigma]);

  // Manual zooms move the breadcrumb: out past the focus pops it to the parent, into a
  // sub-cluster that fills the free band pushes it there (the constellation opens at a leaf).
  useEffect(() => {
    const camera = sigma.getCamera();
    const moveFocus = (id: string | null, ratio: number) => {
      skipFlight.current = { id };
      framed.current = { id, ratio };
      latest.current.focusId = id;
      latest.current.onFocus(id, { replace: true });
    };
    const onUpdate = () => {
      if (flights.flying || !isAlive(sigma)) return;
      const { focusId: f, index: idx, insets: ins } = latest.current;
      if (f !== null && !idx.clusters.has(f)) return;
      const ratio = camera.ratio;
      let ref = framed.current;
      if (!ref || ref.id !== f) {
        ref = { id: f, ratio: fitFor(idx, f, ins) };
        framed.current = ref;
      }
      if (f !== null && shouldPopFocus(ratio, ref.ratio)) {
        const parentId = idx.clusters.get(f)?.parent_id ?? null;
        const parent = parentId !== null && idx.clusters.has(parentId) ? parentId : null;
        moveFocus(parent, fitFor(idx, parent, ins));
        return;
      }
      if (!(ratio < ref.ratio)) return;
      const kids = childrenOf(idx, f);
      if (kids.length === 0) return;
      const circles = [];
      for (const k of kids) {
        const circle = focusCircle(idx, k.id);
        if (!circle) continue;
        const p = sigma.graphToViewport(circle);
        circles.push({ id: k.id, x: p.x, y: p.y, radiusPx: screenRadius(sigma, circle) });
      }
      const { width, height } = sigma.getDimensions();
      // Only a zoom at (or near) a sub-cluster's own dots goes into it, not one at empty space
      // that happens to lie inside its bounding circle.
      const near = (id: string, at: { x: number; y: number }, within: number) =>
        subtreePoints(idx, id).some((p) => {
          const v = sigma.graphToViewport({ x: p[1], y: p[2] });
          return (
            Math.abs(v.x - at.x) <= within &&
            Math.abs(v.y - at.y) <= within &&
            Math.hypot(v.x - at.x, v.y - at.y) <= within
          );
        });
      const child = zoomedChild(circles, { width, height, top: ins.top, bottom: ins.bottom }, pointer.current, near);
      if (child) moveFocus(child, ratio);
    };
    camera.on('updated', onUpdate);
    return () => {
      camera.off('updated', onUpdate);
    };
  }, [sigma, flights, fitFor]);

  // One-shot flights to an item (search results, "Show on map"). The request is consumed, so a
  // later rebuild or view switch never replays it with stale coordinates.
  const fly = useMapUi((s) => s.fly);
  const handledFly = useRef(0);
  useEffect(() => {
    if (!fly || handledFly.current === fly.nonce || !isAlive(sigma)) return;
    handledFly.current = fly.nonce;
    useMapUi.getState().clearFly(fly.nonce);
    const camera = sigma.getCamera();
    const { insets: ins, reduce: rm } = latest.current;
    const target = pointCameraState(sigma, { x: fly.x, y: fly.y }, Math.min(camera.ratio, ITEM_ZOOM), ins);
    startFlight(camera, target, flightDuration(camera.ratio, target.ratio, rm));
  }, [sigma, fly, startFlight]);

  return null;
}
