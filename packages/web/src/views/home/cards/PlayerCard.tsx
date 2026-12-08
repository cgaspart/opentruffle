import type { CardAction } from '@opentruffle/shared';
import { Pause, Play, SkipBack, SkipForward, SpeakerHigh } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { cx } from '../../../components/ui/cx';
import { Spinner } from '../../../components/ui/Spinner';
import { formatDuration } from '../../../lib/time';
import { CardImage } from '../CardImage';
import { appLabel } from '../format';
import { useNow } from '../hooks';
import { playerControls, playerPosition } from '../model';
import type { CardRendererProps } from './types';

/** Equaliser bars that bounce while music plays (still under reduced motion). */
function Bars({ playing }: { playing: boolean }) {
  return (
    <span className={cx('ot-bars', playing && 'is-playing')} aria-hidden="true">
      <span />
      <span />
      <span />
    </span>
  );
}

function Transport({
  action,
  label,
  pending,
  onPress,
  big,
  children,
}: {
  action: CardAction | null;
  label: string;
  pending: boolean;
  onPress: (a: CardAction) => void;
  big?: boolean;
  children: React.ReactNode;
}) {
  if (!action) return <span className={big ? 'size-12' : 'size-10'} aria-hidden="true" />;
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={pending}
      onClick={(e) => {
        e.stopPropagation();
        onPress(action);
      }}
      data-testid={`player-${label.toLowerCase()}`}
      className={cx(
        'inline-flex shrink-0 items-center justify-center rounded-full transition-[transform,background,filter] duration-150 active:scale-[0.92] disabled:opacity-60',
        big
          ? 'size-12 bg-ink text-canvas shadow-[0_8px_20px_-10px_var(--ink)] hover:brightness-125'
          : 'size-10 text-ink-2 hover:bg-accent-soft hover:text-ink',
      )}
    >
      {pending ? <Spinner size={big ? 18 : 15} /> : children}
    </button>
  );
}

/**
 * Now playing with controls (H3/H5). Position advances locally between live polls; pressing
 * play/pause flips the state at once and the next `card.upserted` confirms it.
 */
export function PlayerCard({ card, data, runner }: CardRendererProps<'player'>) {
  // Optimistic playback state until the server's next copy of the card arrives.
  const [local, setLocal] = useState<{ playing: boolean; at: number; pos: number | null; base: number } | null>(null);
  useEffect(() => {
    if (local && card.updated_at !== local.base) setLocal(null);
  }, [card.updated_at, local]);

  const playing = local ? local.playing : data.is_playing;
  const now = useNow(1000, playing);
  const pos = local
    ? local.pos === null
      ? null
      : Math.min(
          local.pos + (local.playing ? Math.max(0, now - local.at) : 0),
          data.duration_ms ?? Number.POSITIVE_INFINITY,
        )
    : playerPosition(data, card.updated_at, now);
  const controls = playerControls(card.actions, playing);
  const pct = pos !== null && data.duration_ms ? Math.min(100, (pos / data.duration_ms) * 100) : null;

  const press = (a: CardAction) => {
    if (controls.primary?.action === a) {
      const t = Date.now();
      setLocal({ playing: controls.primary.shows === 'play', at: t, pos, base: card.updated_at });
    }
    runner.run(a, { quiet: true, onResult: (ran) => !ran && setLocal(null) });
  };

  return (
    <div data-testid="player-card" data-playing={playing}>
      <div className="flex items-center gap-3.5">
        <CardImage
          src={data.art_url}
          alt={data.album ? `${data.album} cover` : ''}
          seed={data.album ?? data.track}
          compact
          className="size-[76px] shrink-0 rounded-[16px] shadow-[0_10px_24px_-14px_rgb(30_20_80/0.6)]"
        />
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-2 truncate text-[16.5px] font-semibold tracking-[-0.01em] text-ink">
            <Bars playing={playing} />
            <span className="truncate">{data.track}</span>
          </p>
          {data.artist || data.album ? (
            <p className="mt-0.5 truncate text-[13.5px] text-ink-2">
              {[data.artist, data.album].filter(Boolean).join(' · ')}
            </p>
          ) : null}
          <p className="mt-1 flex items-center gap-1 truncate text-[12px] text-ink-3">
            {data.device ? (
              <>
                <SpeakerHigh size={12} weight="fill" /> {data.device}
              </>
            ) : (
              appLabel(data.provider)
            )}
          </p>
        </div>
      </div>

      {pct !== null ? (
        <div className="mt-3.5">
          <div
            className="h-1.5 overflow-hidden rounded-full bg-[var(--line)]"
            role="progressbar"
            aria-label="Playback position"
            aria-valuemin={0}
            aria-valuemax={Math.round((data.duration_ms ?? 0) / 1000)}
            aria-valuenow={Math.round((pos ?? 0) / 1000)}
          >
            <div
              className="h-full rounded-full bg-[linear-gradient(90deg,var(--peach),var(--rose),var(--violet))] transition-[width] duration-1000 ease-linear"
              style={{ width: `${pct}%` }}
            />
          </div>
          <div className="mt-1 flex justify-between text-[11.5px] tabular-nums text-ink-3">
            <span>{formatDuration(pos ?? 0)}</span>
            <span>{formatDuration(data.duration_ms ?? 0)}</span>
          </div>
        </div>
      ) : null}

      {controls.primary || controls.next || controls.previous ? (
        <div className="mt-2 flex items-center justify-center gap-4">
          <Transport
            action={controls.previous}
            label="Previous"
            pending={runner.pendingId === controls.previous?.id}
            onPress={press}
          >
            <SkipBack size={20} weight="fill" />
          </Transport>
          <Transport
            action={controls.primary?.action ?? null}
            label={controls.primary?.shows === 'pause' ? 'Pause' : 'Play'}
            pending={false}
            onPress={press}
            big
          >
            {controls.primary?.shows === 'pause' ? (
              <Pause size={20} weight="fill" />
            ) : (
              <Play size={20} weight="fill" className="translate-x-px" />
            )}
          </Transport>
          <Transport
            action={controls.next}
            label="Next"
            pending={runner.pendingId === controls.next?.id}
            onPress={press}
          >
            <SkipForward size={20} weight="fill" />
          </Transport>
        </div>
      ) : null}
    </div>
  );
}
