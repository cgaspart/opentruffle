import type { Card } from '@opentruffle/shared';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { type CSSProperties, memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CardView } from './Card';
import { COLUMN_GAP, columnCount, driftFor, estimateHeight, type Placement, placeStable, staggerFor } from './layout';

const cardId = (c: Card) => c.id;

function useWidth(ref: React.RefObject<HTMLElement | null>): number {
  const [w, setW] = useState(() => (typeof window === 'undefined' ? 1024 : Math.min(window.innerWidth, 1180)));
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(el.clientWidth);
    const ro = new ResizeObserver(([entry]) => {
      if (entry) setW(Math.round(entry.contentRect.width));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return w;
}

const CanvasItem = memo(function CanvasItem({
  card,
  index,
  focused,
  appear,
  onOpen,
  onDismiss,
}: {
  card: Card;
  index: number;
  focused: boolean;
  appear: boolean;
  onOpen: (card: Card) => void;
  onDismiss: (card: Card) => void;
}) {
  const reduce = useReducedMotion();
  const inner = useRef<HTMLDivElement>(null);
  const lastHeight = useRef<number>(0);
  useLayoutEffect(() => {
    if (!focused && inner.current) lastHeight.current = inner.current.offsetHeight;
  });
  const drift = driftFor(card.id);
  const driftStyle = {
    '--drift-dur': `${drift.duration.toFixed(2)}s`,
    '--drift-delay': `${drift.delay.toFixed(2)}s`,
    '--drift-x': `${drift.dx.toFixed(2)}px`,
    '--drift-y': `${drift.dy.toFixed(2)}px`,
  } as CSSProperties;

  return (
    <motion.div
      layout={reduce ? false : 'position'}
      initial={reduce ? false : { opacity: 0, y: 18, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.94, transition: { duration: 0.2 } }}
      transition={{
        type: 'spring',
        stiffness: 260,
        damping: 30,
        delay: appear && !reduce ? Math.min(index, 8) * 0.045 : 0,
      }}
      data-testid="canvas-item"
    >
      {focused ? (
        // Holds the card's place while it is lifted into the focus layer.
        <div
          aria-hidden="true"
          className="rounded-[26px] border border-dashed border-line-strong opacity-60"
          style={{ height: lastHeight.current || 160 }}
        />
      ) : (
        <motion.div
          ref={inner}
          layoutId={reduce ? undefined : `card-${card.id}`}
          transition={{ type: 'spring', stiffness: 380, damping: 36 }}
        >
          <div className="ot-drift" style={driftStyle}>
            <CardView card={card} onOpen={onOpen} onDismiss={onDismiss} />
          </div>
        </motion.div>
      )}
    </motion.div>
  );
});

/**
 * The card canvas (§5.3 `CardCanvas`): a staggered masonry of floating cards. Cards are dealt
 * into columns by score and keep their column afterwards (layout.ts `placeStable`); Motion
 * animates arrivals, departures and reflow within a column, and the
 * cards drift gently while idle (paused under reduced motion and while hovered).
 */
export function CardCanvas({
  cards,
  focusedId,
  onOpen,
  onDismiss,
}: {
  cards: readonly Card[];
  focusedId: string | null;
  onOpen: (card: Card) => void;
  onDismiss: (card: Card) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const width = useWidth(ref);
  const columns = columnCount(width);
  // Cards keep their column while others arrive, leave or change score (a card that changed
  // column would remount and lose what the person was doing in it); see placeStable.
  const placement = useRef<Placement | undefined>(undefined);
  const dealt = useMemo(() => {
    const r = placeStable(cards, columns, cardId, estimateHeight, placement.current);
    placement.current = r.placement;
    return r.columns;
  }, [cards, columns]);
  // The first batch floats in with a stagger; later arrivals animate on their own.
  const [firstPaint, setFirstPaint] = useState(true);
  useLayoutEffect(() => {
    if (!firstPaint) return;
    const t = setTimeout(() => setFirstPaint(false), 900);
    return () => clearTimeout(t);
  }, [firstPaint]);
  const order = new Map(cards.map((c, i) => [c.id, i]));

  return (
    <div
      ref={ref}
      className="ot-fold-cards flex w-full items-start"
      style={{ gap: COLUMN_GAP }}
      data-testid="card-canvas"
      data-columns={columns}
    >
      {dealt.map((col, i) => (
        <div
          // Keyed by column count + position: within one column count, placeStable keeps each card
          // in its column; when the count changes (e.g. folding/unfolding), swapping containers
          // avoids duplicate exiting/entering cards across columns.
          // biome-ignore lint/suspicious/noArrayIndexKey: positional columns
          key={`${columns}-${i}`}
          className="flex min-w-0 flex-1 flex-col"
          style={{ gap: COLUMN_GAP, paddingTop: staggerFor(i, columns) }}
          data-testid="canvas-column"
        >
          <AnimatePresence>
            {col.map((card) => (
              <CanvasItem
                key={card.id}
                card={card}
                index={order.get(card.id) ?? 0}
                focused={card.id === focusedId}
                appear={firstPaint}
                onOpen={onOpen}
                onDismiss={onDismiss}
              />
            ))}
          </AnimatePresence>
        </div>
      ))}
    </div>
  );
}
