import type { MapCluster, MapItem } from '@opentruffle/shared';
import { useSigma } from '@react-sigma/core';
import { useReducedMotion } from 'motion/react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CameraState, Coordinates } from 'sigma/types';
import { cx } from '../../components/ui/cx';
import { Spinner } from '../../components/ui/Spinner';
import { CONSTELLATION_HIDE_BELOW, constellationScale } from './camera';
import { useFlights } from './flights';
import { ItemCard } from './items';
import { depthOffsets, depthScale, fitConstellation, type Size, tiltFor } from './layout';
import { initials } from './model';
import { forwardWheel, type Insets, isAlive } from './sigma-camera';

const CARD: Size = { w: 172, h: 108 };
const CARD_SMALL: Size = { w: 136, h: 92 };
/** translateZ range (px) of the parallax depth. */
const DEPTH_RANGE = 70;
/** Scene perspective (px). */
const PERSPECTIVE = 1600;
/**
 * The nearest cards render larger than their box (depth scale and perspective), so the layout
 * reserves that much room to keep them from touching.
 */
const DEPTH_GROWTH = (1 + 0.08) * (PERSPECTIVE / (PERSPECTIVE - DEPTH_RANGE));
/** Perspective also pushes the nearest cards outward from the centre by up to this factor. */
const DEPTH_SPREAD = PERSPECTIVE / (PERSPECTIVE - DEPTH_RANGE);
/** Room kept clear at the viewport's sides (px). */
const SIDE_MARGIN = 12;
/** Room kept below the breadcrumb row and above the Ask bar (px). */
const BAND_MARGIN = 8;
/** Height of the "People here" strip and of the "Showing N of M" pill, plus their spacing (px). */
const STRIP_ROOM = 48;
/** How long the insets must hold still before the cards are laid out again (ms). */
const INSETS_SETTLE_MS = 400;

interface Layout {
  pos: Map<string, Coordinates>;
  depth: Map<string, number>;
  /** Camera ratio the layout was made for (cards scale relative to it). */
  ratio: number;
  card: Size;
  /** Scale the cards were shrunk to so the whole constellation fits the free band. */
  fit: number;
}

/** The real camera the layout is measured against, captured once it has settled on the cluster. */
interface Reference {
  /** The cluster as framed (a rebuild gives a new object, re-framed by a new flight). */
  cluster: MapCluster;
  camera: CameraState;
}

/**
 * Leaf-depth constellation (§5.3 `Constellation`, M3): the cluster's real items as DOM cards,
 * absolutely positioned over the canvas with CSS `translateZ` parallax from each item's `z`.
 * The scene tilts a little with the pointer; hovering a card lifts and enlarges it. People get
 * their own strip ("People here") instead of cards.
 */
export function Constellation({
  cluster,
  items,
  loading,
  total,
  insets,
  selectedId,
  highlighted,
  onOpen,
  more,
}: {
  cluster: MapCluster;
  items: readonly MapItem[];
  loading: boolean;
  /** Items in the cluster (more than `items` when the server paged). */
  total: number;
  insets: Insets;
  selectedId: string | null;
  /** Items an ask, search or project highlights: their cards are marked, the others recede. */
  highlighted?: ReadonlySet<string>;
  onOpen: (item: MapItem) => void;
  /** Next page of the cluster's items, when the server has one and the cap allows it. */
  more?: { load: () => void; loading: boolean } | null;
}) {
  const sigma = useSigma();
  const flights = useFlights();
  const reduce = useReducedMotion();
  const [layout, setLayout] = useState<Layout | null>(null);
  const sceneRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLElement>(null);
  const cardRefs = useRef(new Map<string, HTMLDivElement>());
  const reference = useRef<Reference | null>(null);
  const insetsRef = useRef(insets);
  insetsRef.current = insets;
  const now = useMemo(() => Date.now(), []);

  const people = useMemo(() => items.filter((i) => i.item_type === 'person'), [items]);
  const cards = useMemo(() => items.filter((i) => i.item_type !== 'person'), [items]);
  // The strip above and the paging pill below take room from the cards' band.
  const reserve = useRef({ top: 0, bottom: 0 });
  reserve.current = {
    top: people.length > 0 || loading ? STRIP_ROOM : 0,
    bottom: total > items.length && items.length > 0 ? STRIP_ROOM : 0,
  };
  const anyHighlighted = !!highlighted && cards.some((c) => highlighted.has(c.id));

  // Lay the cards out against the camera actually showing the cluster: captured once flights
  // and zoom gestures have settled, kept while more cards arrive, re-captured on resize. A change
  // of the insets (the answer sheet) keeps the camera and re-lays the cards into the new band,
  // but only once it has settled (see below).
  const relay = useRef<(() => void) | null>(null);
  /** The insets the current layout was made for. */
  const laidOutFor = useRef<Insets | null>(null);
  useEffect(() => {
    const camera = sigma.getCamera();
    let pending = true;
    const compute = (recapture: boolean) => {
      if (!isAlive(sigma)) return;
      const { width, height } = sigma.getDimensions();
      if (width === 0 || height === 0) return;
      let ref = reference.current;
      if (!ref || ref.cluster !== cluster || recapture) {
        if (flights.flying || camera.isAnimating()) {
          pending = true;
          return;
        }
        ref = { cluster, camera: camera.getState() };
        reference.current = ref;
      }
      pending = false;
      const ins = insetsRef.current;
      laidOutFor.current = ins;
      const at = { cameraState: ref.camera };
      const center = sigma.graphToViewport({ x: cluster.x, y: cluster.y }, at);
      const card = width < 640 || height < 640 ? CARD_SMALL : CARD;
      const seeds = cards.map((it) => {
        if (it.x === null || it.y === null) return { id: it.id, x: 0, y: 0 };
        const p = sigma.graphToViewport({ x: it.x, y: it.y }, at);
        return { id: it.id, x: p.x - center.x, y: p.y - center.y };
      });
      // The cards fill the free band (below the breadcrumb and any people strip, above the Ask
      // bar and any paging pill, and inside any horizontal safe areas), centred in it whatever
      // the camera's framing.
      const left = SIDE_MARGIN + (ins.left ?? 0);
      const right = width - SIDE_MARGIN - (ins.right ?? 0);
      const top = ins.top + reserve.current.top + BAND_MARGIN;
      const bottom = height - ins.bottom - reserve.current.bottom - BAND_MARGIN;
      const band = { x: left + Math.max(0, right - left) / 2, y: top + Math.max(0, bottom - top) / 2 };
      const room = { w: card.w * DEPTH_GROWTH, h: card.h * DEPTH_GROWTH };
      const fitted = fitConstellation(seeds, room, {
        halfW: Math.max(room.w / 2, Math.max(0, right - left) / 2 / DEPTH_SPREAD),
        halfH: Math.max(room.h / 2, Math.max(0, bottom - top) / 2 / DEPTH_SPREAD),
      });
      const pos = new Map<string, Coordinates>();
      for (const [id, o] of fitted.pos) {
        pos.set(id, sigma.viewportToGraph({ x: band.x + o.x, y: band.y + o.y }, at));
      }
      setLayout({ pos, depth: depthOffsets(cards, DEPTH_RANGE), ratio: ref.camera.ratio, card, fit: fitted.scale });
    };
    const settle = () => {
      if (pending) compute(false);
    };
    const onResize = () => compute(true);
    compute(false);
    relay.current = () => compute(false);
    camera.on('updated', settle);
    const offLand = flights.onLand(settle);
    sigma.on('resize', onResize);
    return () => {
      relay.current = null;
      camera.off('updated', settle);
      offLand();
      sigma.off('resize', onResize);
    };
  }, [sigma, flights, cluster, cards]);

  // The answer sheet opening, closing or collapsing changes the free band. The cards move into
  // the new band once it has stopped changing: a sheet that grows line by line while its answer
  // streams must not shuffle them on every line, and one that has closed must not leave them
  // squeezed into the strip that used to be above it.
  useEffect(() => {
    const used = laidOutFor.current;
    if (
      !used ||
      (used.top === insets.top &&
        used.bottom === insets.bottom &&
        (used.left ?? 0) === (insets.left ?? 0) &&
        (used.right ?? 0) === (insets.right ?? 0))
    ) {
      return;
    }
    const t = setTimeout(() => relay.current?.(), INSETS_SETTLE_MS);
    return () => clearTimeout(t);
  }, [insets.top, insets.bottom, insets.left, insets.right]);

  // Follow the camera on every frame (placed before paint so new cards never flash at 0,0).
  useLayoutEffect(() => {
    if (!layout) return;
    const update = () => {
      if (!isAlive(sigma)) return;
      const scale = constellationScale(layout.ratio, sigma.getCamera().ratio);
      const root = rootRef.current;
      const visible = scale >= CONSTELLATION_HIDE_BELOW;
      if (root) {
        root.style.visibility = visible ? 'visible' : 'hidden';
        root.dataset.visible = visible ? 'true' : 'false';
      }
      if (!visible) return;
      for (const [id, p] of layout.pos) {
        const el = cardRefs.current.get(id);
        if (!el) continue;
        const v = sigma.graphToViewport(p);
        const z = layout.depth.get(id) ?? 0;
        el.style.transform = `translate3d(${v.x.toFixed(1)}px, ${v.y.toFixed(1)}px, ${z}px) translate(-50%, -50%) scale(${(layout.fit * scale * depthScale(z, DEPTH_RANGE)).toFixed(3)})`;
      }
    };
    update();
    sigma.on('afterRender', update);
    return () => {
      sigma.off('afterRender', update);
    };
  }, [sigma, layout]);

  // Pointer parallax: the scene tilts toward the pointer, eased.
  useEffect(() => {
    if (reduce) return;
    const target = { rx: 0, ry: 0 };
    const cur = { rx: 0, ry: 0 };
    let frame = 0;
    const tick = () => {
      cur.rx += (target.rx - cur.rx) * 0.12;
      cur.ry += (target.ry - cur.ry) * 0.12;
      if (sceneRef.current) {
        sceneRef.current.style.transform = `rotateX(${cur.rx.toFixed(3)}deg) rotateY(${cur.ry.toFixed(3)}deg)`;
      }
      frame =
        Math.abs(target.rx - cur.rx) > 0.01 || Math.abs(target.ry - cur.ry) > 0.01 ? requestAnimationFrame(tick) : 0;
    };
    const onMove = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse') return;
      const t = tiltFor((e.clientX / window.innerWidth) * 2 - 1, (e.clientY / window.innerHeight) * 2 - 1);
      target.rx = t.rx;
      target.ry = t.ry;
      if (!frame) frame = requestAnimationFrame(tick);
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    return () => {
      window.removeEventListener('pointermove', onMove);
      cancelAnimationFrame(frame);
    };
  }, [reduce]);

  const shown = items.length;
  return (
    <section
      ref={rootRef}
      className="pointer-events-none absolute inset-0 z-[2] overflow-hidden"
      style={{ perspective: PERSPECTIVE }}
      onWheel={(e) => forwardWheel(sigma, e.nativeEvent)}
      data-testid="constellation"
      data-cluster-id={cluster.id}
      aria-label={`Items in ${cluster.label}`}
    >
      <div ref={sceneRef} className="absolute inset-0 [transform-style:preserve-3d]">
        {layout
          ? cards
              .filter((item) => layout.pos.has(item.id))
              .map((item) => (
                <div
                  key={item.id}
                  ref={(el) => {
                    if (el) cardRefs.current.set(item.id, el);
                    else cardRefs.current.delete(item.id);
                  }}
                  className="absolute top-0 left-0 [transform-style:preserve-3d] will-change-transform"
                  style={{ width: layout.card.w, height: layout.card.h }}
                >
                  <button
                    type="button"
                    data-testid="constellation-card"
                    data-item-id={item.id}
                    data-highlighted={highlighted?.has(item.id) ? 'true' : undefined}
                    onClick={() => onOpen(item)}
                    aria-label={item.title}
                    className={cx(
                      'glass-strong pointer-events-auto block size-full overflow-hidden rounded-[18px] text-left transition-[transform,box-shadow,opacity] duration-200 ease-[var(--ease-out-quint)] hover:[transform:translateZ(60px)_scale(1.14)] hover:opacity-100 focus-visible:[transform:translateZ(60px)_scale(1.14)] focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-accent motion-reduce:transition-none',
                      // One shadow each, float included: it replaces the glass surface's own shadow.
                      selectedId === item.id
                        ? 'shadow-[0_0_0_2px_var(--accent),var(--shadow-float)]'
                        : highlighted?.has(item.id)
                          ? 'shadow-[0_0_0_2px_var(--accent),0_0_0_6px_var(--accent-soft),var(--shadow-float)]'
                          : anyHighlighted && 'opacity-55',
                    )}
                  >
                    <ItemCard item={item} now={now} compact={layout.card === CARD_SMALL} />
                  </button>
                </div>
              ))
          : null}
      </div>

      {people.length > 0 ? (
        <div
          className="pointer-events-auto absolute left-1/2 flex max-w-[calc(100%-32px)] -translate-x-1/2 items-center gap-2 rounded-full glass py-1.5 pr-2 pl-3.5"
          style={{ top: insets.top + 4 }}
          data-testid="constellation-people"
        >
          <span className="shrink-0 text-[12.5px] text-ink-3">People here</span>
          <div className="flex min-w-0 gap-1 overflow-x-auto">
            {people.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => onOpen(p)}
                title={p.title}
                aria-label={p.title}
                className={cx(
                  'flex size-8 shrink-0 items-center justify-center rounded-full bg-[linear-gradient(135deg,var(--peach),var(--rose)_55%,var(--violet))] text-[12px] font-semibold text-white transition-transform hover:scale-110',
                  selectedId === p.id && 'ring-2 ring-accent',
                )}
              >
                {initials(p.title)}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {loading ? (
        <div
          className="glass absolute left-1/2 flex -translate-x-1/2 items-center gap-2 rounded-full px-3 py-1.5 text-[13px] text-ink-2"
          style={{ top: insets.top + 4 }}
        >
          <Spinner size={14} /> Gathering items
        </div>
      ) : total > shown && shown > 0 ? (
        <div
          className="glass pointer-events-auto absolute left-1/2 flex -translate-x-1/2 items-center gap-2 rounded-full py-1 pr-1 pl-3 text-[12.5px] text-ink-2"
          style={{ bottom: insets.bottom + 8 }}
          data-testid="constellation-more"
        >
          <span className={more ? undefined : 'pr-2'}>
            Showing {shown} of {total}.{more ? null : ' Search to find the rest.'}
          </span>
          {more ? (
            <button
              type="button"
              onClick={more.load}
              disabled={more.loading}
              data-testid="constellation-show-more"
              className="inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 font-medium text-ink hover:bg-glass-strong focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-60"
            >
              {more.loading ? <Spinner size={12} /> : null}
              Show more
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
