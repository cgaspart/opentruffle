import type { Adapter, Dream, DreamDetail as DreamDetailData, DreamMode, Lesson } from '@opentruffle/shared';
import { ArrowCounterClockwise, ClockCounterClockwise } from '@phosphor-icons/react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { Button } from '../../components/ui/Button';
import { Dialog } from '../../components/ui/Overlay';
import { Spinner } from '../../components/ui/Spinner';
import { isApiError } from '../../lib/api';
import { errorMessage } from '../../lib/toast';
import { type DreamsOverview, useActivateAdapter, useDreamDetail, useLessonToggle, usePendingLessonIds } from './data';
import { EvalBars } from './EvalBars';
import {
  adaptersServe,
  canRollBackTo,
  DEFERRED_SWITCH,
  formatCount,
  formatNightLong,
  formatNightShort,
  formatWallTime,
  type GalleryItem,
  isInProgress,
  STATUS_DETAIL,
  STATUS_LABEL,
  selectedLabel,
  selectedNote,
} from './format';
import { LessonList } from './LessonList';
import { Orb } from './Orb';
import { BASE_SELECTION } from './OrbGallery';

interface DreamDetailProps {
  /** A dream id, BASE_SELECTION for the base model, or null when closed. */
  selected: string | null;
  overview: DreamsOverview;
  items: GalleryItem[];
  onClose(): void;
}

/** The sheet behind an orb: date, summary, lessons with reject, eval deltas, roll back / reset (§5.3). */
export function DreamDetailSheet({ selected, overview, items, onClose }: DreamDetailProps) {
  const item = selected && selected !== BASE_SELECTION ? items.find((i) => i.dream.id === selected) : undefined;
  const title =
    selected === BASE_SELECTION ? 'Base model' : item ? formatNightLong(item.dream.night) : selected ? 'Dream' : '';
  return (
    <Dialog
      open={selected !== null}
      onClose={onClose}
      title={title}
      // Nothing in a night's sheet closes it, so it keeps the dialog's Close button at every width.
      closeButton="always"
      className="max-h-[min(88dvh,100%)] overflow-y-auto overscroll-contain sm:max-w-xl"
    >
      {selected === BASE_SELECTION ? (
        <BaseDetail overview={overview} onDone={onClose} />
      ) : selected ? (
        <DreamDetailBody id={selected} item={item} overview={overview} onClose={onClose} />
      ) : null}
    </Dialog>
  );
}

function BaseDetail({ overview, onDone }: { overview: DreamsOverview; onDone(): void }) {
  const active = overview.status.active_adapter_id === null;
  const serves = adaptersServe(overview.status.mode);
  const base = overview.adapters[0]?.base_model;
  return (
    <div className="flex flex-col gap-4 outline-none" data-testid="dream-detail" data-autofocus tabIndex={-1}>
      <div className="flex items-center gap-4">
        <Orb palette={null} size={64} />
        <div className="min-w-0">
          <p className="text-[15px] text-ink">{active ? (serves ? 'Active now' : 'Selected') : 'Not active'}</p>
          {base ? <p className="truncate font-mono text-[12px] text-ink-3">{base}</p> : null}
        </div>
      </div>
      <p className="text-[14.5px] text-ink-2">
        The model as it was installed, before any dream. Resetting turns every dream off at once; they all stay saved,
        so you can roll forward to any of them again.
      </p>
      {active ? null : <ResetAction deferred={!serves} onDone={onDone} />}
    </div>
  );
}

function DreamDetailBody({
  id,
  item,
  overview,
  onClose,
}: {
  id: string;
  item: GalleryItem | undefined;
  overview: DreamsOverview;
  onClose(): void;
}) {
  const q = useDreamDetail(id);
  if (q.isPending) {
    return (
      <div className="flex justify-center py-10 text-ink-3">
        <Spinner size={20} />
      </div>
    );
  }
  if (q.isError) {
    return (
      <div className="flex flex-col items-start gap-3" data-testid="dream-detail">
        <p className="text-[14.5px] text-ink-2">
          {isApiError(q.error, 404) ? 'This dream is no longer on your box.' : errorMessage(q.error)}
        </p>
        {isApiError(q.error, 404) ? null : (
          <Button size="sm" onClick={() => void q.refetch()}>
            Try again
          </Button>
        )}
      </div>
    );
  }
  return <DreamDetailContent data={q.data} item={item} overview={overview} onClose={onClose} />;
}

function DreamDetailContent({
  data,
  item,
  overview,
  onClose,
}: {
  data: DreamDetailData;
  item: GalleryItem | undefined;
  overview: DreamsOverview;
  onClose(): void;
}) {
  const { dream, lessons } = data;
  // The overview knows the adapter's latest status (activation changes it); prefer it.
  const adapter: Adapter | null =
    (dream.adapter_id ? overview.adapters.find((a) => a.id === dream.adapter_id) : undefined) ?? data.adapter;
  const activeId = overview.status.active_adapter_id;
  const isActive = !!adapter && adapter.id === activeId;
  const mode = overview.status.mode;
  const gate = dream.evals ?? adapter?.metrics?.gate ?? null;
  const toggle = useLessonToggle();
  const pending = usePendingLessonIds();
  const live = isInProgress(dream.status);

  return (
    <div className="flex flex-col gap-5 outline-none" data-testid="dream-detail" data-autofocus tabIndex={-1}>
      <div className="flex items-center gap-4">
        <Orb
          palette={item?.palette ?? null}
          depth={item?.depth ?? 0}
          size={64}
          hollow={!(item?.kept ?? false) && !live}
          live={live}
        />
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-2 text-[15px] font-medium text-ink">
            <span data-testid="dream-status">{STATUS_LABEL[dream.status]}</span>
            {isActive ? (
              <span className="rounded-full bg-accent-soft px-2 py-0.5 text-[11.5px] font-medium text-accent">
                {selectedLabel(mode)}
              </span>
            ) : null}
            {adapter?.metrics?.consolidation ? (
              <span className="rounded-full bg-glass px-2 py-0.5 text-[11.5px] text-ink-2">Monthly consolidation</span>
            ) : null}
          </p>
          <p className="mt-0.5 text-[13.5px] text-ink-2">{STATUS_DETAIL[dream.status]}</p>
        </div>
      </div>

      {dream.summary ? (
        <blockquote className="border-l-2 border-[color-mix(in_oklab,var(--violet)_55%,transparent)] pl-4 font-serif text-[19px] leading-snug text-ink italic">
          {dream.summary}
        </blockquote>
      ) : null}

      <Facts dream={dream} adapter={adapter} />

      <Section title="Lessons" count={lessons.length}>
        <LessonsWithNote
          lessons={lessons}
          onToggle={(l, reject) => toggle.mutate({ id: l.id, reject })}
          pending={pending}
        />
      </Section>

      {gate && gate.results.length > 0 ? (
        <Section title="How it did">
          <EvalBars gate={gate} />
        </Section>
      ) : null}

      <Actions dream={dream} adapter={adapter} activeId={activeId} isActive={isActive} mode={mode} onDone={onClose} />
    </div>
  );
}

function LessonsWithNote(props: {
  lessons: Lesson[];
  onToggle(l: Lesson, reject: boolean): void;
  pending: ReadonlySet<string>;
}) {
  return (
    <>
      <LessonList {...props} empty="This night had no lessons of its own." />
      {props.lessons.some((l) => l.rejected) ? (
        <p className="mt-2 text-[12.5px] text-ink-3">
          Rejected lessons stay out of every future dream, and the next monthly consolidation trains them out of my
          weights.
        </p>
      ) : null}
    </>
  );
}

function Facts({ dream, adapter }: { dream: Dream; adapter: Adapter | null }) {
  const facts: { label: string; value: string }[] = [];
  facts.push({ label: 'Lessons', value: String(dream.lessons_count) });
  const tokens = dream.scored_tokens ?? adapter?.metrics?.scored_tokens ?? null;
  if (tokens !== null) facts.push({ label: 'Tokens learned', value: formatCount(tokens) });
  if (dream.duration_setting) {
    facts.push({ label: 'Length', value: dream.duration_setting[0]!.toUpperCase() + dream.duration_setting.slice(1) });
  }
  if (adapter?.metrics?.wall_s !== undefined)
    facts.push({ label: 'Training', value: formatWallTime(adapter.metrics.wall_s) });
  else if (dream.started_at && dream.ended_at) {
    facts.push({ label: 'Took', value: formatWallTime((dream.ended_at - dream.started_at) / 1000) });
  }
  return (
    // Two to a row on a phone, one row on wider screens; the tiles share each row's whole width, so
    // three facts leave no empty cell.
    <dl className="flex flex-wrap gap-2">
      {facts.map((f) => (
        <div key={f.label} className="min-w-[calc(50%-4px)] flex-1 rounded-[16px] bg-glass px-3 py-2 sm:min-w-0">
          <dt className="text-[11.5px] text-ink-3">{f.label}</dt>
          <dd className="text-[15px] font-medium text-ink tabular-nums">{f.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Section({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <h3 className="mb-2 flex items-baseline gap-2 font-serif text-[18px] text-ink">
        {title}
        {count !== undefined ? <span className="font-sans text-[13px] text-ink-3">{count}</span> : null}
      </h3>
      {children}
    </section>
  );
}

function Actions({
  dream,
  adapter,
  activeId,
  isActive,
  mode,
  onDone,
}: {
  dream: Dream;
  adapter: Adapter | null;
  activeId: string | null;
  isActive: boolean;
  mode: DreamMode;
  onDone(): void;
}) {
  const rollBack = canRollBackTo(adapter, activeId);
  const deferred = !adaptersServe(mode);
  if (!rollBack && activeId === null) return null;
  return (
    <div className="flex flex-col gap-2 border-t border-line pt-4">
      {isActive ? <p className="text-[13.5px] text-ink-2">{selectedNote(mode)}</p> : null}
      {rollBack && adapter ? (
        <ConfirmAction
          label="Roll back to this"
          icon={<ClockCounterClockwise size={16} />}
          confirmLabel="Roll back"
          question={`Switch to the version from ${formatNightShort(dream.night)}? Later dreams stay saved, so you can switch again any time.${deferred ? ` ${DEFERRED_SWITCH}` : ''}`}
          adapterId={adapter.id}
          variant="primary"
          onDone={onDone}
        />
      ) : null}
      {activeId !== null ? <ResetAction deferred={deferred} onDone={onDone} /> : null}
    </div>
  );
}

/** `deferred`: the engine profile serves the bare model, so the switch applies under Standard. */
function ResetAction({ deferred, onDone }: { deferred: boolean; onDone(): void }) {
  return (
    <ConfirmAction
      label="Reset to base"
      icon={<ArrowCounterClockwise size={16} />}
      confirmLabel="Reset"
      question={`Go back to the model as it was installed? Every dream stays saved, so you can roll forward again.${deferred ? ` ${DEFERRED_SWITCH}` : ''}`}
      adapterId={null}
      variant="quiet"
      onDone={onDone}
    />
  );
}

/** A two-step button: the first press asks, the second acts (no stacked modal over the sheet). */
function ConfirmAction({
  label,
  icon,
  confirmLabel,
  question,
  adapterId,
  variant,
  onDone,
}: {
  label: string;
  icon: ReactNode;
  confirmLabel: string;
  question: string;
  adapterId: string | null;
  variant: 'primary' | 'quiet';
  onDone(): void;
}) {
  const [asking, setAsking] = useState(false);
  const activate = useActivateAdapter();
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (asking) confirmRef.current?.focus();
  }, [asking]);
  if (!asking) {
    return (
      <Button variant={variant} icon={icon} onClick={() => setAsking(true)} className="self-start">
        {label}
      </Button>
    );
  }
  return (
    <fieldset aria-label={label} className="m-0 min-w-0 rounded-[20px] border-0 bg-glass p-3.5">
      <p className="text-[14px] text-ink">{question}</p>
      <div className="mt-3 flex gap-2">
        <Button
          variant={variant === 'primary' ? 'primary' : 'stop'}
          size="sm"
          loading={activate.isPending}
          ref={confirmRef}
          onClick={async () => {
            // mutateAsync, not mutate callbacks: the new status unmounts this button (a rolled-back
            // adapter is active and no longer offers "Roll back"), and per-call callbacks of an
            // unmounted observer never fire.
            try {
              await activate.mutateAsync(adapterId);
            } catch {
              return; // the hook has already shown the error
            }
            setAsking(false);
            onDone();
          }}
        >
          {confirmLabel}
        </Button>
        <Button variant="ghost" size="sm" onClick={() => setAsking(false)} disabled={activate.isPending}>
          Cancel
        </Button>
      </div>
    </fieldset>
  );
}
