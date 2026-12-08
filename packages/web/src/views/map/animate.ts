import type { MapGraph, PointAttrs } from './graph';
import { hashString, type MapIndex } from './model';

/**
 * Point animation (M1 "dots animating into labelled clusters"): the map's one graphology graph
 * is moved to new targets with a requestAnimationFrame tween on its node attributes, in the
 * style of graphology-layout's `animateNodes`. Sigma redraws on the graph's batched update
 * events, so the canvas instance survives rebuilds and only the dots move.
 */

/** Length of the first reveal (dots spreading out into their clusters). */
export const REVEAL_MS = 950;
/** Length of the move between layouts (a rebuild, All time ↔ Now, new recency sizes). */
export const UPDATE_MS = 700;
/** The reveal starts from a disc this share of the map's extent around its centre. */
export const REVEAL_SPREAD = 0.08;

export interface Scheduler {
  raf(cb: () => void): number;
  caf(handle: number): void;
  now(): number;
}

export const browserScheduler: Scheduler = {
  raf: (cb) => requestAnimationFrame(cb),
  caf: (h) => cancelAnimationFrame(h),
  now: () => performance.now(),
};

export const cubicInOut = (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

interface Motion {
  x: number;
  y: number;
  size: number;
}

const TWEENED = ['x', 'y', 'size'] as const;

export interface SyncOptions {
  /** 0 applies the targets at once (reduced motion). */
  duration: number;
  /** Where an added point starts (default: its own target position, growing from nothing). */
  origin?: ((id: string, target: PointAttrs) => { x: number; y: number }) | undefined;
  onDone?: (() => void) | undefined;
}

export class GraphAnimator {
  private frame = 0;
  /** Points on their way out: dropped when the tween that shrinks them ends. */
  private readonly leaving = new Set<string>();

  constructor(
    private readonly graph: MapGraph,
    private readonly sched: Scheduler = browserScheduler,
  ) {}

  get running(): boolean {
    return this.frame !== 0;
  }

  /**
   * Moves the graph to `targets`. A tween already running is interrupted where it is, so the
   * next one starts from the points' current positions.
   */
  sync(targets: ReadonlyMap<string, PointAttrs>, o: SyncOptions): void {
    this.cancel();
    const g = this.graph;
    const animate = o.duration > 0;

    for (const id of g.nodes()) {
      if (targets.has(id)) this.leaving.delete(id);
      else if (animate) this.leaving.add(id);
      else g.dropNode(id);
    }
    if (!animate) {
      for (const id of this.leaving) if (g.hasNode(id)) g.dropNode(id);
      this.leaving.clear();
    }
    for (const [id, t] of targets) {
      if (g.hasNode(id)) continue;
      if (!animate) {
        g.addNode(id, { ...t });
        continue;
      }
      const start = o.origin?.(id, t) ?? { x: t.x, y: t.y };
      g.addNode(id, { ...t, x: start.x, y: start.y, size: 0 });
    }

    if (!animate) {
      g.updateEachNodeAttributes((id, a) => ({ ...(targets.get(id) ?? a) }));
      o.onDone?.();
      return;
    }

    const from = new Map<string, Motion>();
    const to = new Map<string, Motion>();
    // Colours and cluster membership switch at once; positions and sizes tween. (No hints here:
    // sigma would skip re-indexing, which points added just above still need.)
    g.updateEachNodeAttributes((id, a) => {
      from.set(id, { x: a.x, y: a.y, size: a.size });
      const t = targets.get(id);
      if (!t) {
        to.set(id, { x: a.x, y: a.y, size: 0 });
        return a;
      }
      to.set(id, { x: t.x, y: t.y, size: t.size });
      return { ...a, color: t.color, cluster: t.cluster, type: t.type };
    });

    const startedAt = this.sched.now();
    const tick = () => {
      const t = Math.min(1, (this.sched.now() - startedAt) / o.duration);
      const k = cubicInOut(t);
      g.updateEachNodeAttributes(
        (id, a) => {
          const f = from.get(id);
          const e = to.get(id);
          if (!f || !e) return a;
          return t >= 1
            ? { ...a, x: e.x, y: e.y, size: e.size }
            : { ...a, x: f.x + (e.x - f.x) * k, y: f.y + (e.y - f.y) * k, size: f.size + (e.size - f.size) * k };
        },
        { attributes: [...TWEENED] },
      );
      if (t < 1) {
        this.frame = this.sched.raf(tick);
        return;
      }
      this.frame = 0;
      this.dropLeaving();
      o.onDone?.();
    };
    this.frame = this.sched.raf(tick);
  }

  /** Stops a running tween where it is. */
  cancel(): void {
    if (this.frame !== 0) this.sched.caf(this.frame);
    this.frame = 0;
  }

  /** Stops and drops the points that were on their way out. */
  dispose(): void {
    this.cancel();
    this.dropLeaving();
  }

  private dropLeaving(): void {
    for (const id of this.leaving) if (this.graph.hasNode(id)) this.graph.dropNode(id);
    this.leaving.clear();
  }
}

/**
 * Start positions of the first reveal: a small disc around the map's centre, each point at a
 * stable pseudo-random spot (from its id) so the burst looks scattered, not stacked.
 */
export function revealOrigin(index: MapIndex): (id: string) => { x: number; y: number } {
  const b = index.bounds;
  const cx = b ? (b.minX + b.maxX) / 2 : 0;
  const cy = b ? (b.minY + b.maxY) / 2 : 0;
  const spread = b ? Math.max(b.maxX - b.minX, b.maxY - b.minY) * REVEAL_SPREAD : 0;
  return (id) => {
    const h = hashString(id);
    const angle = ((h & 0xffff) / 0x10000) * Math.PI * 2;
    const r = spread * Math.sqrt((h >>> 16) / 0x10000);
    return { x: cx + Math.cos(angle) * r, y: cy + Math.sin(angle) * r };
  };
}
