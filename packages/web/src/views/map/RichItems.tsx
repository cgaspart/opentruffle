import type { MapItem } from '@opentruffle/shared';
import { Play } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { cx } from '../../components/ui/cx';
import { api } from '../../lib/api';
import { thumbUrl } from './links';
import { type PreviewTable, type TagTone, tagColumns, tagTone } from './rich';

/**
 * Renderers for the rich constellation items (`rich.ts`): mood board collages, tables (with tag
 * pills), and videos that play in the peek.
 */

/**
 * One collage image. It fills its tile wrapper (which sizes it and is the positioning context):
 * the image is absolutely positioned, so the span has no in-flow content and must be sized by
 * `inset-0`, never by its own `position: relative` (that collapsed it to 0px and blanked every
 * collage).
 */
function Tile({ id, large }: { id: string; large?: boolean }) {
  const [failed, setFailed] = useState(false);
  return (
    <span
      className="absolute inset-0 block overflow-hidden rounded-[10px] bg-accent-soft"
      data-testid="moodboard-image"
    >
      {failed ? null : (
        <img
          src={api.attachmentUrl(id, large ? 'full' : 'thumb')}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={() => setFailed(true)}
          className="absolute inset-0 size-full object-cover"
        />
      )}
    </span>
  );
}

/**
 * A mood board as a collage: one large lead image and smaller ones beside it (`collage`), or an
 * even grid. `max` tiles at most; the last shows how many more there are.
 */
export function MoodboardCollage({
  ids,
  layout = 'collage',
  max = 7,
  strip = false,
  className,
}: {
  ids: readonly string[];
  layout?: 'grid' | 'collage';
  max?: number;
  /** One row of tiles filling the container's height (constellation cards). */
  strip?: boolean;
  className?: string;
}) {
  const shown = ids.slice(0, max);
  const more = ids.length - shown.length;
  if (shown.length === 0) return null;
  const collage = !strip && layout === 'collage' && shown.length >= 3;
  const cols = strip ? shown.length : shown.length === 1 ? 1 : shown.length === 2 || shown.length === 4 ? 2 : 3;
  return (
    <div
      data-testid="moodboard-collage"
      data-layout={strip ? 'strip' : collage ? 'collage' : 'grid'}
      className={cx('grid gap-1', className)}
      style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gridAutoRows: strip ? '100%' : '1fr' }}
    >
      {shown.map((id, i) => (
        <div
          key={id}
          className={cx('relative', strip ? 'h-full' : 'aspect-square', collage && i === 0 && 'col-span-2 row-span-2')}
          data-testid="moodboard-tile"
        >
          <Tile id={id} large={collage && i === 0} />
          {more > 0 && i === shown.length - 1 ? (
            <span className="absolute inset-0 flex items-center justify-center rounded-[10px] bg-[var(--veil)] text-[13px] font-medium text-white">
              +{more}
            </span>
          ) : null}
        </div>
      ))}
    </div>
  );
}

const TONE_VAR: Record<TagTone, string> = {
  violet: 'var(--violet)',
  peach: 'var(--peach)',
  rose: 'var(--rose)',
  amber: 'var(--amber)',
  go: 'var(--go)',
  accent: 'var(--accent)',
};

export function TagPill({ value }: { value: string }) {
  const tone = TONE_VAR[tagTone(value)];
  return (
    <span
      data-testid="table-tag"
      className="inline-flex items-center rounded-full px-2 py-[1px] text-[11.5px] leading-[18px] font-medium whitespace-nowrap text-ink"
      style={{
        background: `color-mix(in srgb, ${tone} 24%, transparent)`,
        boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${tone} 40%, transparent)`,
      }}
    >
      {value}
    </span>
  );
}

/** A table preview: compact (a few rows and columns on a card) or full (the peek). */
export function PreviewTableView({
  table,
  compact = false,
  className,
}: {
  table: PreviewTable;
  compact?: boolean;
  className?: string;
}) {
  const cols = compact ? Math.min(table.header.length, 3) : table.header.length;
  const rows = compact ? table.rows.slice(0, 3) : table.rows;
  const hidden = table.rows.length - rows.length + table.more;
  const tags = tagColumns(table);
  return (
    <div className={className} data-testid="item-table">
      <div className={cx(compact ? 'overflow-hidden' : '-mx-1 overflow-x-auto')}>
        <table className={cx('w-full border-collapse', compact ? 'text-[10.5px]' : 'text-[13px]')}>
          <thead>
            <tr>
              {table.header.slice(0, cols).map((h, k) => (
                <th
                  // Header cells may repeat; position is their identity.
                  // biome-ignore lint/suspicious/noArrayIndexKey: see above
                  key={k}
                  scope="col"
                  className={cx(
                    'border-b border-line px-1 text-left font-medium whitespace-nowrap text-ink-3',
                    compact ? 'pb-0.5' : 'pb-1.5 text-[11.5px] tracking-[0.02em] uppercase',
                  )}
                >
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              // Rows have no ids; position is their identity.
              // biome-ignore lint/suspicious/noArrayIndexKey: see above
              <tr key={i} className="border-b border-line last:border-0">
                {r.slice(0, cols).map((cell, k) => (
                  <td
                    // biome-ignore lint/suspicious/noArrayIndexKey: cells are positional
                    key={k}
                    className={cx(
                      'px-1 align-baseline',
                      compact ? 'max-w-[80px] truncate py-[2px]' : 'py-[6px]',
                      k === 0 ? 'font-medium text-ink' : 'text-ink-2',
                    )}
                  >
                    {tags.has(k) && cell ? <TagPill value={cell} /> : cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!compact && hidden > 0 ? (
        <p className="mt-2 text-[12.5px] text-ink-3">
          {hidden} more row{hidden === 1 ? '' : 's'}
        </p>
      ) : null}
    </div>
  );
}

/** A play badge over a video's poster frame. */
export function PlayBadge({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cx(
        'pointer-events-none absolute flex size-8 items-center justify-center rounded-full bg-[var(--veil)] text-white backdrop-blur-sm',
        className,
      )}
    >
      <Play size={15} weight="fill" />
    </span>
  );
}

export type MediaKind = 'video' | 'audio';

const SHA256 = /^[a-f0-9]{64}$/;
/** Item types that can be a playable file (older boxes stored videos as attachments). */
const PLAYABLE_TYPES: ReadonlySet<MapItem['item_type']> = new Set(['attachment', 'document', 'video']);

export const mediaOfMime = (mime: string): MediaKind | null => {
  const type = mime.split(';')[0]!.trim().toLowerCase();
  return type.startsWith('video/') ? 'video' : type.startsWith('audio/') ? 'audio' : null;
};

/**
 * Whether an item is a playable video or audio file: from its `mime` when the box sends it (shared
 * `MapItem.mime`), else from a HEAD request on the stored file (a box that predates the field).
 */
export function useAttachmentMedia(item: Pick<MapItem, 'item_type' | 'item_id' | 'mime'>): MediaKind | null {
  const id = PLAYABLE_TYPES.has(item.item_type) && SHA256.test(item.item_id) ? item.item_id : null;
  const mime = item.mime ?? null;
  const probe = useQuery({
    queryKey: ['map', 'media', id ?? ''],
    queryFn: async ({ signal }) => {
      const res = await fetch(api.attachmentUrl(id!), { method: 'HEAD', credentials: 'same-origin', signal });
      return res.ok ? mediaOfMime(res.headers.get('content-type') ?? '') : null;
    },
    enabled: id !== null && mime === null,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
  if (id === null) return null;
  return mime !== null ? mediaOfMime(mime) : (probe.data ?? null);
}

/** Plays a video or audio attachment in the peek; null for anything else. */
export function MediaPlayer({ item, className }: { item: MapItem; className?: string }) {
  const media = useAttachmentMedia(item);
  if (!media) return null;
  const src = api.attachmentUrl(item.item_id);
  if (media === 'audio') {
    // biome-ignore lint/a11y/useMediaCaption: the user's own recordings have no caption track
    return <audio src={src} controls preload="metadata" className={cx('w-full', className)} data-testid="item-audio" />;
  }
  return (
    // biome-ignore lint/a11y/useMediaCaption: the user's own videos have no caption track
    <video
      src={src}
      poster={thumbUrl(item) ?? undefined}
      controls
      playsInline
      preload="metadata"
      className={cx('w-full rounded-[16px] bg-black', className)}
      data-testid="item-video"
    />
  );
}
