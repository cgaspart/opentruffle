import { cx } from '../../../components/ui/cx';
import { api } from '../../../lib/api';
import { CardImage } from '../CardImage';
import type { CardRendererProps } from './types';

const PREVIEW = 6;

/**
 * A collage's grid and the cells its lead image takes, chosen so that the images fill the grid:
 * four are a lead with three stacked beside it, five a lead with a two-by-two beside it, and
 * three or six a lead with two beside it (and a row of three below).
 */
function collageShape(count: number): { grid: string; lead: string } {
  if (count === 4) return { grid: 'grid-cols-4', lead: 'col-span-3 row-span-3' };
  if (count === 5) return { grid: 'grid-cols-4', lead: 'col-span-2 row-span-2' };
  return { grid: 'grid-cols-3', lead: 'col-span-2 row-span-2' };
}

/**
 * A project moodboard: images the person collected (attachments only, so everything loads from
 * the box). `grid` is an even grid; `collage` leads with one large image.
 */
export function MoodboardCard({ data, focused }: CardRendererProps<'moodboard'>) {
  const ids = focused ? data.attachment_ids : data.attachment_ids.slice(0, PREVIEW);
  const more = data.attachment_ids.length - ids.length;
  if (ids.length === 0) return null;
  const collage = (data.layout ?? 'collage') === 'collage' && ids.length >= 3;
  const shape = collage ? collageShape(ids.length) : null;
  return (
    <div
      data-testid="moodboard-card"
      data-layout={collage ? 'collage' : 'grid'}
      className={cx(
        'grid gap-1.5',
        shape
          ? shape.grid
          : ids.length === 1
            ? 'grid-cols-1'
            : ids.length === 2 || ids.length === 4
              ? 'grid-cols-2'
              : 'grid-cols-3',
      )}
    >
      {ids.map((id, i) => (
        <div key={id} className={cx('relative', shape && i === 0 && shape.lead)}>
          <CardImage
            src={api.attachmentUrl(id, collage && i === 0 ? 'full' : 'thumb')}
            alt=""
            seed={id}
            className="aspect-square size-full rounded-[14px]"
          />
          {more > 0 && i === ids.length - 1 ? (
            <span className="absolute inset-0 flex items-center justify-center rounded-[14px] bg-[var(--veil)] text-[14px] font-medium text-white">
              +{more}
            </span>
          ) : null}
        </div>
      ))}
    </div>
  );
}
