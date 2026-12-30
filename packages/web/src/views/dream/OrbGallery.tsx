import { CaretLeft, CaretRight } from '@phosphor-icons/react';
import { type ReactNode, useId, useLayoutEffect, useRef, useState } from 'react';
import { IconButton } from '../../components/ui/Button';
import { cx } from '../../components/ui/cx';
import { formatNightShort, type GalleryItem, isInProgress, STATUS_LABEL } from './format';
import { Orb } from './Orb';

/** Selecting the grey base orb (the model without any dream). */
export const BASE_SELECTION = 'base';

interface OrbGalleryProps {
  items: GalleryItem[];
  /** No adapter is active: the base model is serving. */
  baseActive: boolean;
  /**
   * Badge for the selected version: "Active", or "Selected" under a profile whose engine cannot
   * load dream adapters (the selection applies again under Standard).
   */
  activeLabel?: string;
  selected: string | null;
  onSelect(id: string): void;
}

/**
 * Every night as an orb, oldest first, starting from the grey base model (§5.3). The strip
 * scrolls horizontally with snap points and opens scrolled to the newest night.
 */
export function OrbGallery({ items, baseActive, activeLabel = 'Active', selected, onSelect }: OrbGalleryProps) {
  const ref = useRef<HTMLUListElement>(null);
  const galleryId = useId();
  const [older, setOlder] = useState(false);
  const [newer, setNewer] = useState(false);
  const newest = items[items.length - 1]?.dream.id ?? null;

  // Follow new nights and keep the latest orb in view across folds and rotations.
  // Browsing older nights releases that pin until the reader returns to the end.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    let pinned = true;
    const update = () => {
      pinned = el.scrollWidth - el.clientWidth - el.scrollLeft <= 1;
      setOlder(el.scrollLeft > 1);
      setNewer(!pinned);
    };
    const resize = () => {
      if (pinned && newest) el.scrollTo({ left: el.scrollWidth, behavior: 'instant' });
      update();
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    el.addEventListener('scroll', update);
    return () => {
      observer.disconnect();
      el.removeEventListener('scroll', update);
    };
  }, [newest]);

  const page = (direction: number) => {
    const el = ref.current;
    if (!el) return;
    // Keep an orb in common between pages so a snap point never skips a night.
    const overlap = el.firstElementChild?.clientWidth ?? 0;
    el.scrollBy({ left: direction * Math.max(1, el.clientWidth - overlap) });
  };

  const strip = (
    <ul
      ref={ref}
      id={galleryId}
      aria-label="Dreams"
      data-testid="orb-gallery"
      className="ot-dream-gallery no-scrollbar -mx-4 flex gap-2 overflow-x-auto px-6 pt-3 pb-3 motion-safe:scroll-smooth sm:-mx-5 sm:gap-3"
    >
      <li className="shrink-0">
        <GalleryButton
          label="Base model"
          sub={baseActive ? activeLabel : 'Original'}
          active={baseActive}
          selected={selected === BASE_SELECTION}
          ariaLabel={`Base model${baseActive ? `, ${activeLabel.toLowerCase()}` : ''}`}
          onClick={() => onSelect(BASE_SELECTION)}
        >
          <Orb palette={null} size={84} />
        </GalleryButton>
      </li>
      {items.map((it) => {
        const status = it.dream.status;
        const live = isInProgress(status);
        const date = formatNightShort(it.dream.night);
        const sub = it.active ? activeLabel : STATUS_LABEL[status];
        return (
          <li key={it.dream.id} className="shrink-0">
            <GalleryButton
              label={date}
              sub={sub}
              active={it.active}
              selected={selected === it.dream.id}
              ariaLabel={`Dream of ${date}, ${sub.toLowerCase()}`}
              onClick={() => onSelect(it.dream.id)}
              testId={`dream-orb-${it.dream.id}`}
            >
              <Orb
                palette={it.palette}
                depth={it.depth}
                size={it.kept ? 96 : 72}
                hollow={!it.kept && !live}
                live={live}
              />
            </GalleryButton>
          </li>
        );
      })}
    </ul>
  );

  return (
    <>
      <div className="flex min-h-8 flex-wrap items-center gap-x-3">
        <h2 id="dream-gallery" className="font-serif text-[22px] leading-tight text-ink">
          History
        </h2>
        <span className="mr-auto text-[13px] text-ink-3">
          {items.length === 0 ? 'None yet' : `${items.length} ${items.length === 1 ? 'night' : 'nights'}`}
        </span>
        {older || newer ? (
          <div className="flex gap-3">
            <IconButton
              label="Older nights"
              aria-controls={galleryId}
              size="sm"
              tone="glass"
              disabled={!older}
              onClick={() => page(-1)}
            >
              <CaretLeft weight="bold" size={16} />
            </IconButton>
            <IconButton
              label="Newer nights"
              aria-controls={galleryId}
              size="sm"
              tone="glass"
              disabled={!newer}
              onClick={() => page(1)}
            >
              <CaretRight weight="bold" size={16} />
            </IconButton>
          </div>
        ) : null}
      </div>
      {strip}
    </>
  );
}

function GalleryButton({
  label,
  sub,
  active,
  selected,
  ariaLabel,
  onClick,
  testId,
  children,
}: {
  label: string;
  sub: string;
  active: boolean;
  selected: boolean;
  ariaLabel: string;
  onClick(): void;
  testId?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={ariaLabel}
      aria-current={active ? 'true' : undefined}
      data-testid={testId}
      className={cx(
        'group flex w-[104px] flex-col items-center gap-2 rounded-[28px] px-1 pt-2 pb-2.5 transition-[background,transform] duration-200 active:scale-[0.97] sm:w-[112px]',
        selected ? 'bg-glass-strong shadow-float' : 'hover:bg-glass',
      )}
    >
      <span className="flex h-[104px] items-center justify-center transition-transform duration-300 ease-[var(--ease-spring)] group-hover:-translate-y-1">
        {children}
      </span>
      <span className="text-[14px] font-medium text-ink">{label}</span>
      <span
        className={cx(
          'rounded-full px-2 py-0.5 text-[11.5px] leading-tight',
          active ? 'bg-accent-soft font-medium text-accent' : 'text-ink-3',
        )}
      >
        {sub}
      </span>
    </button>
  );
}
