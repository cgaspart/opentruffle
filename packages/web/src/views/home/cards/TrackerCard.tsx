import { ArrowSquareOut, Check } from '@phosphor-icons/react';
import { cx } from '../../../components/ui/cx';
import { formatEta, formatStepTime } from '../format';
import { useNow } from '../hooks';
import { classifyHref } from '../links';
import { isLive } from '../model';
import type { CardRendererProps } from './types';

/**
 * Live delivery or ride tracker (H3): status, ETA countdown, a progress bar that eases to each
 * new value from the live poll, and the steps so far.
 */
export function TrackerCard({ card, data, focused, timeZone }: CardRendererProps<'tracker'>) {
  const now = useNow(15_000);
  const live = isLive(card, now);
  const eta = data.eta !== undefined ? formatEta(data.eta, now, undefined, timeZone) : null;
  const pct = data.progress !== undefined ? Math.round(data.progress * 100) : null;
  const steps = data.steps ?? [];
  const shownSteps = focused ? steps : steps.slice(-4);
  const map = data.map_url ? classifyHref(data.map_url) : null;
  const current = steps.findIndex((s) => !s.done);

  return (
    <div data-testid="tracker-card" data-live={live}>
      <div className="flex items-end justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[12px] font-medium tracking-[0.02em] text-ink-3 uppercase">{data.status}</p>
          {eta ? (
            <p className={cx('mt-0.5 font-serif text-[30px] leading-none tracking-[-0.02em]', eta.late && 'text-stop')}>
              {eta.big}
            </p>
          ) : null}
        </div>
        {eta ? <p className="pb-0.5 text-right text-[13px] text-ink-2">{eta.small}</p> : null}
      </div>

      {pct !== null ? (
        <div
          className="mt-3 h-2 overflow-hidden rounded-full bg-[var(--line)]"
          role="progressbar"
          aria-label={`${data.status}: ${pct}%`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct}
        >
          <div
            className={cx(
              'h-full rounded-full bg-[linear-gradient(90deg,var(--peach),var(--rose),var(--violet))] transition-[width] duration-[1200ms] ease-[var(--ease-out-quint)]',
              live && 'ot-live-fill',
            )}
            style={{ width: `${Math.max(4, pct)}%` }}
          />
        </div>
      ) : null}

      {shownSteps.length > 0 ? (
        <ol className="mt-3.5 flex flex-col gap-0" aria-label="Progress">
          {shownSteps.map((s, i) => {
            const idx = focused ? i : steps.length - shownSteps.length + i;
            const active = idx === current;
            return (
              <li key={`${s.label}-${idx}`} className="relative flex items-start gap-2.5 pb-2 last:pb-0">
                {i < shownSteps.length - 1 ? (
                  <span
                    aria-hidden="true"
                    className={cx(
                      'absolute top-[18px] bottom-0 left-[8.5px] w-px',
                      s.done ? 'bg-[var(--go)] opacity-40' : 'bg-[var(--line-strong)]',
                    )}
                  />
                ) : null}
                <span
                  aria-hidden="true"
                  className={cx(
                    'relative mt-[2px] flex size-[18px] shrink-0 items-center justify-center rounded-full border',
                    s.done
                      ? 'border-transparent bg-go text-white dark:text-canvas'
                      : active
                        ? 'border-accent bg-accent-soft'
                        : 'border-line-strong bg-transparent',
                  )}
                >
                  {s.done ? (
                    <Check size={10} weight="bold" />
                  ) : active ? (
                    <span className="ot-live-dot size-1.5 rounded-full bg-accent" />
                  ) : null}
                </span>
                <span className={cx('min-w-0 flex-1 text-[13.5px]', s.done || active ? 'text-ink' : 'text-ink-3')}>
                  {s.label}
                  <span className="sr-only">{s.done ? ' (done)' : active ? ' (in progress)' : ''}</span>
                </span>
                {s.at !== undefined ? (
                  <span className="shrink-0 text-[12px] tabular-nums text-ink-3">
                    {formatStepTime(s.at, now, undefined, timeZone)}
                  </span>
                ) : null}
              </li>
            );
          })}
        </ol>
      ) : null}

      {map && (map.kind === 'external' || map.kind === 'server') ? (
        <a
          href={map.url}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => e.stopPropagation()}
          className="mt-3 inline-flex items-center gap-1 text-[13px] font-medium text-accent hover:underline"
        >
          Open map <ArrowSquareOut size={13} />
        </a>
      ) : null}
    </div>
  );
}
