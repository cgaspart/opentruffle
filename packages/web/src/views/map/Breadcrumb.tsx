import type { MapCluster } from '@opentruffle/shared';
import { CaretRight, DotsNine, ListBullets } from '@phosphor-icons/react';
import { Fragment } from 'react';
import { cx } from '../../components/ui/cx';
import { crumbsFor } from './model';

/**
 * Breadcrumb pill (§5.3, M2). The last crumb is where the map is; earlier ones zoom back out.
 *
 * On a phone the pill shares its row with the time toggle and has room for little more than one
 * label, so there the root is its icon alone and only the last crumb follows it.
 * Before, two levels down, the crumbs ran on underneath the toggle and hid where the map was.
 */
export function Breadcrumb({
  path,
  onGo,
  onList,
}: {
  path: readonly Pick<MapCluster, 'id' | 'label'>[];
  onGo: (id: string | null) => void;
  onList: (() => void) | null;
}) {
  const crumbs = crumbsFor(path);
  return (
    <nav
      aria-label="Map location"
      data-testid="map-breadcrumb"
      className="glass flex h-10 min-w-0 items-center gap-0.5 rounded-full pr-2 pl-1 text-[14px] sm:pr-3 sm:pl-1.5"
    >
      <ol className="flex min-w-0 items-center gap-0.5">
        {crumbs.map((c, i) => {
          if (c === 'gap') {
            return (
              <li key="gap" className="hidden items-center gap-0.5 text-ink-3 sm:flex">
                <span aria-hidden="true">…</span>
                <CaretRight size={12} aria-hidden="true" />
              </li>
            );
          }
          const last = i === crumbs.length - 1;
          const middle = i > 0 && !last;
          return (
            <Fragment key={c.id ?? 'all'}>
              <li className={cx('flex min-w-0 items-center', !last && 'shrink-0', middle && 'max-sm:hidden')}>
                {last && onList ? (
                  <button
                    type="button"
                    aria-current="location"
                    aria-label={`List items in ${c.label}`}
                    title={`List items in ${c.label}`}
                    className="flex h-10 min-w-0 items-center gap-1.5 rounded-full pl-1.5 font-medium text-ink hover:text-accent"
                    data-testid="crumb-current"
                    onClick={onList}
                  >
                    <span className="truncate">{c.label}</span>
                    <ListBullets size={17} className="shrink-0 text-accent" weight="bold" aria-hidden="true" />
                  </button>
                ) : last ? (
                  <span
                    aria-current="location"
                    className="flex min-w-0 items-center gap-1.5 truncate px-1.5 font-medium text-ink"
                    data-testid="crumb-current"
                  >
                    {c.id === null ? (
                      <DotsNine size={16} weight="bold" className="shrink-0" aria-hidden="true" />
                    ) : null}
                    <span className="truncate">{c.label}</span>
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => onGo(c.id)}
                    className="flex h-8 max-w-[160px] items-center gap-1.5 truncate rounded-full px-2 text-ink-2 transition-colors hover:bg-accent-soft hover:text-ink"
                  >
                    {c.id === null ? (
                      <DotsNine size={16} weight="bold" className="shrink-0" aria-hidden="true" />
                    ) : null}
                    <span className={cx('truncate', c.id === null && 'max-sm:sr-only')}>{c.label}</span>
                  </button>
                )}
              </li>
              {!last ? (
                <li aria-hidden="true" className={cx('shrink-0 text-ink-3', middle && 'max-sm:hidden')}>
                  <CaretRight size={12} />
                </li>
              ) : null}
            </Fragment>
          );
        })}
      </ol>
    </nav>
  );
}
