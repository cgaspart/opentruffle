import { useSigma } from '@react-sigma/core';
import { motion, useReducedMotion } from 'motion/react';
import { useEffect, useMemo, useRef } from 'react';
import { cx } from '../../components/ui/cx';
import { REVEAL_MS } from './animate';
import { labelOpacity } from './camera';
import { childrenOf, clusterColor, labelCandidates, type MapIndex } from './model';
import { ensureProcessed, forwardWheel, isAlive, screenRadius } from './sigma-camera';

/**
 * Cluster labels (§5.3 `ClusterLabels`): an HTML overlay positioned with `graphToViewport` on
 * every sigma frame, fading by zoom level. Positions are written straight to the DOM so panning
 * never re-renders React.
 */
export function ClusterLabels({
  index,
  focusId,
  accentCluster,
  onOpen,
}: {
  index: MapIndex;
  focusId: string | null;
  /** The ask's focus cluster, drawn in the accent colour. */
  accentCluster: string | null;
  onOpen: (id: string) => void;
}) {
  const sigma = useSigma();
  const candidates = useMemo(() => labelCandidates(index, focusId), [index, focusId]);
  const focusDepth = focusId ? (index.clusters.get(focusId)?.depth ?? -1) : -1;
  const refs = useRef(new Map<string, HTMLButtonElement>());
  const reduce = useReducedMotion() ?? false;

  useEffect(() => {
    const update = () => {
      if (!isAlive(sigma)) return;
      ensureProcessed(sigma);
      const { width, height } = sigma.getDimensions();
      const vmin = Math.min(width, height);
      for (const c of candidates) {
        const el = refs.current.get(c.id);
        if (!el) continue;
        const p = sigma.graphToViewport({ x: c.x, y: c.y });
        const onScreen = p.x > -80 && p.x < width + 80 && p.y > -40 && p.y < height + 40;
        const opacity = onScreen
          ? labelOpacity({
              radiusPx: screenRadius(sigma, c),
              depth: c.depth,
              hasChildren: childrenOf(index, c.id).length > 0,
              viewportMin: vmin,
              focusDepth,
            })
          : 0;
        el.style.transform = `translate3d(${p.x.toFixed(1)}px, ${p.y.toFixed(1)}px, 0) translate(-50%, -50%)`;
        el.style.opacity = String(opacity);
        const shown = opacity >= 0.05;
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
  }, [sigma, candidates, index, focusDepth]);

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
              'pointer-events-auto absolute top-0 left-0 inline-flex max-w-[220px] items-center gap-1.5 rounded-full px-3 whitespace-nowrap transition-[background,box-shadow] duration-150 will-change-transform focus-visible:outline-2 focus-visible:outline-accent',
              top
                ? 'glass h-9 font-serif text-[16.5px] text-ink hover:bg-glass-strong'
                : 'h-7 bg-[color-mix(in_oklab,var(--glass-strong)_75%,transparent)] text-[12.5px] font-medium text-ink-2 hover:text-ink',
              accentCluster === c.id && 'shadow-[0_0_0_3px_var(--accent-soft)] ring-1 ring-accent',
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
