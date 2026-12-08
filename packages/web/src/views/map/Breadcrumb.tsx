import type { MapCluster } from '@opentruffle/shared';
import { CaretRight, DotsNine } from '@phosphor-icons/react';
import { Fragment } from 'react';
import { cx } from '../../components/ui/cx';
import { crumbsFor } from './model';

/** Breadcrumb pill (§5.3, M2). The last crumb is where the map is; earlier ones zoom back out. */
export function Breadcrumb({
  path,
  onGo,
}: {
  path: readonly Pick<MapCluster, 'id' | 'label'>[];
  onGo: (id: string | null) => void;
}) {
  const crumbs = crumbsFor(path);
  return (
    <nav
      aria-label="Map location"
      data-testid="map-breadcrumb"
      className="glass flex h-10 min-w-0 items-center gap-0.5 rounded-full pr-3 pl-1.5 text-[14px]"
    >
      <ol className="flex min-w-0 items-center gap-0.5">
        {crumbs.map((c, i) => {
          if (c === 'gap') {
            return (
              <li key="gap" className="flex items-center gap-0.5 text-ink-3">
                <span aria-hidden="true">…</span>
                <CaretRight size={12} aria-hidden="true" />
              </li>
            );
          }
          const last = i === crumbs.length - 1;
          return (
            <Fragment key={c.id ?? 'all'}>
              <li className={cx('flex min-w-0 items-center', !last && 'shrink-0')}>
                {last ? (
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
                    <span className="truncate">{c.label}</span>
                  </button>
                )}
              </li>
              {!last ? (
                <li aria-hidden="true" className="shrink-0 text-ink-3">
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
