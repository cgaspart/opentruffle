import { useSigma } from '@react-sigma/core';
import { motion, useReducedMotion } from 'motion/react';
import { useEffect, useMemo, useRef } from 'react';
import { cx } from '../../components/ui/cx';
import { REVEAL_MS } from './animate';
import { compareLabels, labelLift, labelOpacity, placeLabels } from './camera';
import { childrenOf, clusterColor, labelCandidates, type MapIndex } from './model';
import { ensureProcessed, forwardWheel, type Insets, isAlive, screenRadius } from './sigma-camera';

const NO_INSETS: Insets = { top: 0, bottom: 0 };

/**
 * Cluster labels (§5.3 `ClusterLabels`): an HTML overlay positioned with `graphToViewport` on
 * every sigma frame, fading by zoom level. The pill of a cluster that is small on screen sits
 * just above its dots (`labelLift`); a big cluster's sits on its centre. Positions are written
 * straight to the DOM so panning never re-renders React.
 * Labels never overlap (`placeLabels`): a less important one that would
 * collide is hidden until zooming in separates them, so every visible pill can be read and a tap
 * opens the cluster it names.
 */
export function ClusterLabels({
  index,
  focusId,
  accentCluster,
  insets = NO_INSETS,
  onOpen,
}: {
  index: MapIndex;
  focusId: string | null;
  /** The ask's focus cluster, drawn in the accent colour. */
  accentCluster: string | null;
  /** Rows kept clear above and below (breadcrumb, Ask bar): labels stay between them. */
  insets?: Insets;
  onOpen: (id: string) => void;
}) {
  const sigma = useSigma();
  const candidates = useMemo(() => labelCandidates(index, focusId), [index, focusId]);
  const focusDepth = focusId ? (index.clusters.get(focusId)?.depth ?? -1) : -1;
  const refs = useRef(new Map<string, HTMLButtonElement>());
  const reduce = useReducedMotion() ?? false;
  const insetTop = insets.top;
  const insetBottom = insets.bottom;
  const insetLeft = insets.left ?? 0;
  const insetRight = insets.right ?? 0;

  useEffect(() => {
    const update = () => {
      if (!isAlive(sigma)) return;
      ensureProcessed(sigma);
      const { width, height } = sigma.getDimensions();
      const vmin = Math.min(width, height);
      // Sizes first (reads), then every write: no layout thrash on each frame.
      const sizes = new Map<string, { w: number; h: number }>();
      for (const c of candidates) {
        const el = refs.current.get(c.id);
        if (el) sizes.set(c.id, { w: el.offsetWidth, h: el.offsetHeight });
      }
      const state = candidates.map((c) => {
        const centre = sigma.graphToViewport({ x: c.x, y: c.y });
        const onScreen = centre.x > -80 && centre.x < width + 80 && centre.y > -40 && centre.y < height + 40;
        const radiusPx = onScreen ? screenRadius(sigma, c) : 0;
        const opacity = onScreen
          ? labelOpacity({
              radiusPx,
              depth: c.depth,
              hasChildren: childrenOf(index, c.id).length > 0,
              viewportMin: vmin,
              focusDepth,
            })
          : 0;
        // A small cluster's pill sits just above its dots, not on top of them.
        const p = { x: centre.x, y: centre.y - labelLift(radiusPx, sizes.get(c.id)?.h ?? 0) };
        return { c, p, opacity };
      });
      // Labels that would overlap a more important one step aside until zooming separates them.
      const order = state
        .filter((s) => s.opacity >= 0.05 && sizes.has(s.c.id))
        .sort((a, b) =>
          compareLabels(
            { id: a.c.id, depth: a.c.depth, size: a.c.size, opacity: a.opacity },
            { id: b.c.id, depth: b.c.depth, size: b.c.size, opacity: b.opacity },
            accentCluster,
          ),
        );
      const placed = placeLabels(
        order.map((s) => ({ id: s.c.id, x: s.p.x, y: s.p.y, ...sizes.get(s.c.id)! })),
        {
          left: 6 + insetLeft,
          top: Math.min(insetTop, height / 3),
          right: width - 6 - insetRight,
          bottom: height - Math.min(insetBottom, height / 3),
        },
      );
      for (const { c, p, opacity } of state) {
        const el = refs.current.get(c.id);
        if (!el) continue;
        const at = placed.get(c.id);
        const shown = !!at;
        const x = at?.x ?? p.x;
        const y = at?.y ?? p.y;
        el.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) translate(-50%, -50%)`;
        el.style.opacity = String(shown ? opacity : 0);
        el.style.visibility = shown ? 'visible' : 'hidden';
        el.dataset.shown = shown ? 'true' : 'false';
      }
    };
    update();
    sigma.on('afterRender', update);
    sigma.on('resize', update);
    return () => {
      sigma.off('afterRender', update);
      sigma.off('resize', update);
    };
  }, [sigma, candidates, index, focusDepth, insetTop, insetBottom, insetLeft, insetRight, accentCluster]);

  return (
    <motion.div
      className="pointer-events-none absolute inset-0 z-[1] overflow-hidden"
      data-testid="cluster-labels"
      onWheel={(e) => forwardWheel(sigma, e.nativeEvent)}
      // The labels settle in as the dots finish spreading into their clusters.
      initial={reduce ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.35, delay: REVEAL_MS / 1000 - 0.3, ease: 'easeOut' }}
    >
      {candidates.map((c) => {
        const top = c.depth === focusDepth + 1;
        return (
          <button
            key={c.id}
            ref={(el) => {
              if (el) refs.current.set(c.id, el);
              else refs.current.delete(c.id);
            }}
            type="button"
            data-testid="cluster-label"
            data-cluster-id={c.id}
            data-depth={c.depth}
            onClick={() => onOpen(c.id)}
            style={{ visibility: 'hidden', opacity: 0 }}
            className={cx(
              'pointer-events-auto absolute top-0 left-0 inline-flex max-w-[min(320px,calc(100%-12px))] items-center gap-1.5 rounded-full px-3 whitespace-nowrap transition-[background,box-shadow] duration-150 will-change-transform focus-visible:outline-2 focus-visible:outline-accent',
              top
                ? 'glass h-9 font-serif text-[16.5px] text-ink hover:bg-glass-strong'
                : 'h-7 bg-[color-mix(in_oklab,var(--glass-strong)_75%,transparent)] text-[12.5px] font-medium text-ink-2 hover:text-ink',
              // On the glass pill the mark is one shadow that replaces the surface's own, so it
              // carries the float too.
              accentCluster === c.id &&
                (top
                  ? 'shadow-[0_0_0_1px_var(--accent),0_0_0_4px_var(--accent-soft),var(--shadow-float)]'
                  : 'shadow-[0_0_0_3px_var(--accent-soft)] ring-1 ring-accent'),
            )}
            aria-label={`${c.label}, ${c.size} item${c.size === 1 ? '' : 's'}`}
          >
            <span
              aria-hidden="true"
              className={cx('shrink-0 rounded-full', top ? 'size-2.5' : 'size-2')}
              style={{ background: clusterColor(index, c.id) }}
            />
            <span className="truncate">{c.label}</span>
            {top ? <span className="shrink-0 text-[12px] font-sans text-ink-3 tabular-nums">{c.size}</span> : null}
          </button>
        );
      })}
    </motion.div>
  );
}
