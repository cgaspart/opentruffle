import { cx } from '../../../components/ui/cx';
import { api } from '../../../lib/api';
import { CardImage } from '../CardImage';
import type { CardRendererProps } from './types';

type Item = CardRendererProps<'media'>['data']['items'][number];

/** A lead image and two smaller ones; the last says how many more there are. */
const MAX_TILES = 3;

function itemSrc(item: Item, variant: 'full' | 'thumb'): string | undefined {
  if (item.attachment_id) return api.attachmentUrl(item.attachment_id, variant);
  return item.url;
}

function Tile({ item, className, large }: { item: Item; className?: string; large: boolean }) {
  if (item.attachment_id && item.mime?.startsWith('video/')) {
    return (
      // biome-ignore lint/a11y/useMediaCaption: personal media from the person's own apps has no caption track
      <video
        src={api.attachmentUrl(item.attachment_id)}
        controls
        playsInline
        preload="metadata"
        className={cx('size-full rounded-[16px] bg-[var(--accent-soft)] object-cover', className)}
        aria-label={item.alt ?? item.caption ?? 'Video'}
        onClick={(e) => e.stopPropagation()}
      />
    );
  }
  return (
    <CardImage
      src={itemSrc(item, large ? 'full' : 'thumb')}
      alt={item.alt ?? item.caption ?? ''}
      seed={item.attachment_id ?? item.url}
      className={cx('rounded-[16px]', className)}
    />
  );
}

/** Photos and videos: one large, two side by side, or a lead image with smaller ones. */
export function MediaCard({ data, focused }: CardRendererProps<'media'>) {
  const items = data.items;
  if (items.length === 0) return null;
  const shown = items.slice(0, MAX_TILES);
  const caption = items.length === 1 ? (items[0]!.caption ?? null) : null;

  return (
    <figure data-testid="media-card" className="flex flex-col gap-2">
      {shown.length === 1 ? (
        <Tile item={shown[0]!} large className={focused ? 'aspect-[4/3]' : 'aspect-[5/4]'} />
      ) : shown.length === 2 ? (
        <div className="grid grid-cols-2 gap-1.5">
          {shown.map((it, i) => (
            <Tile key={it.attachment_id ?? it.url ?? i} item={it} large={false} className="aspect-[3/4]" />
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-3 grid-rows-2 gap-1.5">
          <Tile item={shown[0]!} large className="col-span-2 row-span-2 aspect-square" />
          {shown.slice(1, 3).map((it, i) => (
            <div key={it.attachment_id ?? it.url ?? i} className="relative">
              <Tile item={it} large={false} className="aspect-square" />
              {i === 1 && items.length > MAX_TILES ? (
                <span className="absolute inset-0 flex items-center justify-center rounded-[16px] bg-[var(--veil)] font-medium text-[15px] text-white">
                  +{items.length - MAX_TILES}
                </span>
              ) : null}
            </div>
          ))}
        </div>
      )}
      {caption ? <figcaption className="px-0.5 text-[13px] text-ink-3">{caption}</figcaption> : null}
    </figure>
  );
}
