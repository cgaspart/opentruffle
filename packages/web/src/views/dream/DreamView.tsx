import './dream.css';
import { GearSix } from '@phosphor-icons/react';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useCallback, useMemo } from 'react';
import { Button } from '../../components/ui/Button';
import { errorMessage } from '../../lib/toast';
import { DreamDetailSheet } from './DreamDetail';
import { useDreamSettings, useDreams } from './data';
import { galleryItems, selectedLabel } from './format';
import { OrbGallery } from './OrbGallery';
import { ModeNotice, NowCard } from './StatusPanel';
import { TonightLessons } from './TonightLessons';

/**
 * The Dream tab (§5.3 Dream, §1.4 L12–L20): what Dream is doing now, the gallery of nights as
 * orbs that gain colour as personalization accumulates, the detail sheet per night, and the
 * pre-dream lesson review when it is turned on.
 */
export function DreamView() {
  const { dream: selected = null } = useSearch({ strict: false }) as { dream?: string };
  const navigate = useNavigate();
  const q = useDreams();
  const settings = useDreamSettings();

  const select = useCallback(
    (id: string | null) =>
      void navigate({ to: '/dream', search: id === null ? {} : { dream: id }, replace: id === null }),
    [navigate],
  );

  const data = q.data;
  const awaitingReview = data?.status.current?.status === 'awaiting_review';
  const items = useMemo(
    () => (data ? galleryItems(data.dreams, data.adapters, data.status.active_adapter_id) : []),
    [data],
  );
  const latest = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i--) if (items[i]?.dream.summary) return items[i]!.dream;
    return null;
  }, [items]);

  return (
    <main
      className="ot-dream-view safe-x-page mx-auto flex w-full max-w-[820px] flex-col gap-4 pt-[max(20px,env(safe-area-inset-top))] pb-[calc(11rem+var(--bar-notice,0px))]"
      data-testid="dream-view"
    >
      <header className="flex items-start justify-between gap-3 px-1">
        <div>
          <h1 className="font-serif text-[34px] leading-[1.1] tracking-[-0.015em] text-ink">Dream</h1>
          <p className="mt-1 text-[14.5px] text-ink-2">Review what I learned each night and choose a version.</p>
        </div>
        <Link
          to="/settings/dream"
          aria-label="Dream settings"
          title="Dream settings"
          className="glass inline-flex size-10 shrink-0 items-center justify-center rounded-full text-ink-2 hover:text-ink"
        >
          <GearSix size={19} weight="duotone" />
        </Link>
      </header>

      {q.isPending ? (
        <div className="flex flex-col items-center gap-3 py-20" data-testid="dream-loading">
          <p className="ot-shimmer font-serif text-[20px]">Thinking through…</p>
        </div>
      ) : q.isError ? (
        <div className="glass flex flex-col items-start gap-3 rounded-[28px] p-5" role="alert">
          <p className="font-medium text-ink">Dreams didn’t load</p>
          <p className="text-[14px] text-ink-2">{errorMessage(q.error)}</p>
          <Button size="sm" onClick={() => void q.refetch()}>
            Try again
          </Button>
        </div>
      ) : data ? (
        <>
          <ModeNotice status={data.status} />
          <div className="ot-dream-overview grid grid-cols-1 items-start gap-4">
            <NowCard status={data.status} settings={settings.data} latest={latest} />
            {awaitingReview ? (
              <div className="col-span-full">
                <TonightLessons awaitingReview />
              </div>
            ) : null}
            <section
              aria-labelledby="dream-gallery"
              className="ot-dream-history glass min-w-0 rounded-[28px] px-4 pt-4 pb-2 sm:px-5"
            >
              <OrbGallery
                items={items}
                baseActive={data.status.active_adapter_id === null}
                activeLabel={selectedLabel(data.status.mode)}
                selected={selected}
                onSelect={select}
              />
              {items.length === 0 ? (
                <p className="px-1 pb-3 text-[14px] text-ink-2">
                  Each night I dream, a new orb appears here. It gains colour as I learn what matters to you.
                </p>
              ) : null}
            </section>
          </div>
          {settings.data?.review_before && !awaitingReview ? <TonightLessons awaitingReview={false} /> : null}
          <DreamDetailSheet selected={selected} overview={data} items={items} onClose={() => select(null)} />
        </>
      ) : null}
    </main>
  );
}
