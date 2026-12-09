import { ArrowDownRight, ArrowRight, ArrowUpRight } from '@phosphor-icons/react';
import { cx } from '../../../components/ui/cx';
import { deltaTone, type Tone, toneClass } from '../format';
import type { CardRendererProps } from './types';

const TREND_ICON: Record<Tone, typeof ArrowUpRight> = { up: ArrowUpRight, down: ArrowDownRight, flat: ArrowRight };

/** Balance and figure tiles (H3): a value per tile with its change. */
export function TilesCard({ data }: CardRendererProps<'tiles'>) {
  const tiles = data.tiles;
  if (tiles.length === 0) return null;
  return (
    <dl
      data-testid="tiles-card"
      className={cx(
        'grid gap-2',
        tiles.length === 1 ? 'grid-cols-1' : tiles.length === 3 ? 'grid-cols-3' : 'grid-cols-2',
      )}
    >
      {tiles.map((t) => {
        const tone: Tone = t.trend ?? (t.delta ? deltaTone(t.delta) : 'flat');
        const Icon = TREND_ICON[tone];
        return (
          <div
            key={t.label}
            className="min-w-0 rounded-[18px] bg-[color-mix(in_oklab,var(--glass-strong)_70%,transparent)] px-3 py-2.5 ring-1 ring-[var(--line)]"
          >
            <dt className="truncate text-[12px] text-ink-3">{t.label}</dt>
            <dd className="mt-0.5 truncate font-serif text-[23px] leading-tight tracking-[-0.015em] text-ink tabular-nums">
              {t.value}
            </dd>
            {t.delta || t.sublabel ? (
              // Wraps: in a narrow tile the note goes under the change instead of being cut to "this w…".
              <dd className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1 text-[12px]">
                {t.delta ? (
                  <span className={cx('inline-flex items-center gap-0.5 font-medium tabular-nums', toneClass(tone))}>
                    <Icon
                      size={12}
                      weight="bold"
                      aria-label={tone === 'up' ? 'up' : tone === 'down' ? 'down' : 'flat'}
                    />
                    {t.delta}
                  </span>
                ) : null}
                {t.sublabel ? <span className="truncate text-ink-3">{t.sublabel}</span> : null}
              </dd>
            ) : null}
          </div>
        );
      })}
    </dl>
  );
}
