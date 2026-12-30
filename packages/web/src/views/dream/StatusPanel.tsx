import type { Dream, DreamSettings, DreamStatus } from '@opentruffle/shared';
import { CaretRight, Info, MoonStars, SunHorizon, Warning } from '@phosphor-icons/react';
import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { Button } from '../../components/ui/Button';
import { cx } from '../../components/ui/cx';
import { useBoxTimeZone } from '../../lib/auth';
import { formatWallClock } from '../../lib/time';
import { DreamProgress } from './DreamProgress';
import { useRunNow, useWake } from './data';
import { liveProgress, useDreamProgress } from './events';
import {
  backByLine,
  canRunNow,
  formatNightShort,
  isInProgress,
  type ModeBanner,
  modeBanner,
  nextWindowLine,
} from './format';
import { Orb } from './Orb';

/** Explains a Dream mode other than full weight updates (§5.3: insights-only banner). */
export function ModeNotice({ status }: { status: Pick<DreamStatus, 'mode' | 'mode_reason'> }) {
  const b = modeBanner(status);
  if (!b) return null;
  return <Banner banner={b} />;
}

function Banner({ banner }: { banner: ModeBanner }) {
  const Icon = banner.tone === 'warn' ? Warning : Info;
  return (
    <div
      role="status"
      data-testid="dream-mode-banner"
      className={cx(
        'flex items-start gap-3 rounded-[24px] border p-4',
        banner.tone === 'warn'
          ? 'border-[color-mix(in_oklab,var(--amber)_45%,transparent)] bg-[color-mix(in_oklab,var(--amber)_14%,var(--glass))]'
          : 'border-line bg-glass',
      )}
    >
      <Icon
        size={20}
        weight="duotone"
        className={cx('mt-0.5 shrink-0', banner.tone === 'warn' ? 'text-ink' : 'text-accent')}
      />
      <div className="min-w-0 flex-1">
        <p className="font-medium text-ink">{banner.title}</p>
        <p className="mt-1 text-[14px] text-ink-2">{banner.body}</p>
        {banner.reason ? (
          <p className="mt-1.5 font-mono text-[12px] break-words text-ink-3" data-testid="dream-mode-reason">
            {banner.reason}
          </p>
        ) : null}
        {banner.link ? (
          <Link to={banner.link.to} className="mt-2 inline-block text-[13.5px] font-medium text-accent hover:underline">
            {banner.link.label}
          </Link>
        ) : null}
      </div>
    </div>
  );
}

/** What Dream is doing now: progress while dreaming, otherwise when the next dream is (§4.7.1). */
export function NowCard({
  status,
  settings,
  latest,
}: {
  status: DreamStatus;
  settings: DreamSettings | undefined;
  latest: Dream | null;
}) {
  const current = status.current;
  if (current && isInProgress(current.status)) return <Dreaming status={status} dream={current} />;
  if (current?.status === 'awaiting_review') {
    return (
      <Card>
        <div className="flex items-center gap-4">
          <Orb palette={null} size={52} live />
          <div className="min-w-0">
            <p className="font-serif text-[20px] leading-snug text-ink">Tonight’s lessons are waiting for you</p>
            <p className="mt-0.5 text-[14px] text-ink-2">
              I’ll dream on them in the next window once you have had a look.
            </p>
          </div>
        </div>
      </Card>
    );
  }
  return <Resting status={status} settings={settings} latest={latest} />;
}

function Card({ children }: { children: ReactNode }) {
  return (
    <section aria-label="Dream status" className="glass rounded-[28px] p-4 sm:p-5" data-testid="dream-now">
      {children}
    </section>
  );
}

function Dreaming({ status, dream }: { status: DreamStatus; dream: Dream }) {
  const progress = liveProgress(useDreamProgress(), dream.id, status);
  const wake = useWake();
  const back = backByLine(status, undefined, useBoxTimeZone());
  return (
    <Card>
      <div className="flex flex-col gap-4">
        <DreamProgress phase={progress.phase} pct={progress.pct} lines={progress.lines} />
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
          <p className="flex items-center gap-2 text-[14px] text-ink-2" data-testid="dream-back-by">
            <MoonStars size={18} weight="duotone" className="text-accent" />
            {back ?? (dream.status === 'generating' ? 'Getting ready to dream' : 'Dreaming')}
          </p>
          <Button size="sm" icon={<SunHorizon size={16} />} loading={wake.isPending} onClick={() => wake.mutate()}>
            Wake up
          </Button>
        </div>
      </div>
    </Card>
  );
}

function Resting({
  status,
  settings,
  latest,
}: {
  status: DreamStatus;
  settings: DreamSettings | undefined;
  latest: Dream | null;
}) {
  const run = useRunNow();
  const enabled = canRunNow(status);
  // The window and next_window_start are both in the box's zone; show them in it so they agree.
  const next = nextWindowLine(status.next_window_start, Date.now(), undefined, useBoxTimeZone());
  const windowText = settings
    ? `I dream between ${formatWallClock(settings.window[0])} and ${formatWallClock(settings.window[1])} when you have been away a while.`
    : null;
  const pending = status.pending_lessons;
  return (
    <Card>
      <div className="flex flex-col gap-3">
        {latest?.summary ? (
          <Link
            to="/dream"
            search={{ dream: latest.id }}
            className="group rounded-xl"
            aria-label={`View details for the latest dream, ${formatNightShort(latest.night)}`}
            aria-describedby="dream-latest-summary"
          >
            <div className="flex flex-wrap items-center justify-between gap-1">
              <span className="text-[12px] font-medium tracking-[0.04em] text-ink-3 uppercase">
                Latest dream · {formatNightShort(latest.night)}
              </span>
              <span className="flex items-center gap-1 text-[13px] font-medium text-accent group-hover:underline">
                View details <CaretRight size={13} weight="bold" />
              </span>
            </div>
            <p
              id="dream-latest-summary"
              className="mt-1 line-clamp-3 font-serif text-[20px] leading-snug text-ink [overflow-wrap:anywhere]"
              data-testid="latest-summary"
            >
              {latest.summary}
            </p>
          </Link>
        ) : null}
        <div className="text-[14px] text-ink-2">
          {next && status.mode !== 'disabled' && status.mode !== 'disabled_profile' ? (
            <p className="font-medium text-ink">{next}</p>
          ) : null}
          {windowText && status.mode !== 'disabled' && status.mode !== 'disabled_profile' ? <p>{windowText}</p> : null}
          <p data-testid="pending-count">
            {pending === 0
              ? 'No new lessons gathered since the last dream.'
              : `${pending} ${pending === 1 ? 'lesson' : 'lessons'} gathered for the next dream.`}
          </p>
        </div>
        {enabled ? (
          <Button
            size="sm"
            variant="quiet"
            icon={<MoonStars size={16} />}
            loading={run.isPending}
            onClick={() => run.mutate()}
            className="self-start"
          >
            Dream now
          </Button>
        ) : null}
      </div>
    </Card>
  );
}
