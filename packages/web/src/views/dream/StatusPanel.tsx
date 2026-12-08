import type { Dream, DreamSettings, DreamStatus } from '@opentruffle/shared';
import { Info, MoonStars, SunHorizon, Warning } from '@phosphor-icons/react';
import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { Button } from '../../components/ui/Button';
import { cx } from '../../components/ui/cx';
import { formatClock } from '../../lib/time';
import { DreamProgress } from './DreamProgress';
import { useRunNow, useWake } from './data';
import { liveProgress, useDreamProgress } from './events';
import { backByLine, canRunNow, isInProgress, type ModeBanner, modeBanner, nextWindowLine } from './format';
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
  const back = backByLine(status);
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
  const next = nextWindowLine(status.next_window_start);
  const windowText = settings
    ? `I dream between ${formatClock(clockToday(settings.window[0]))} and ${formatClock(clockToday(settings.window[1]))} when you have been away a while.`
    : null;
  const pending = status.pending_lessons;
  return (
    <Card>
      <div className="flex flex-col gap-3">
        {latest?.summary ? (
          <div>
            <p className="text-[12px] font-medium tracking-[0.04em] text-ink-3 uppercase">Latest dream</p>
            <p className="mt-1 font-serif text-[20px] leading-snug text-ink" data-testid="latest-summary">
              {latest.summary}
            </p>
          </div>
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

/** Today's timestamp at a `HH:MM` local time (for locale-aware clock formatting). */
export function clockToday(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  const d = new Date();
  d.setHours(h ?? 0, m ?? 0, 0, 0);
  return d.getTime();
}
