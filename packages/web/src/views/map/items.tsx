import type { MapItem, MapItemType } from '@opentruffle/shared';
import {
  CalendarBlank,
  ChatsCircle,
  File,
  FileText,
  FilmStrip,
  FolderSimple,
  type Icon,
  Image as ImageIcon,
  Lightbulb,
  SquaresFour,
  Table,
  Tag,
  User,
} from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { cx } from '../../components/ui/cx';
import { formatSeparator } from '../../lib/time';
import { useMoodboard } from './create';
import { thumbUrl } from './links';
import { ITEM_TYPE_LABEL, initials, recencyWeight } from './model';
import { MoodboardCollage, PlayBadge, PreviewTableView } from './RichItems';
import { parsePreviewTable, type RichKind, repeatsTitle, richKind, richLabel } from './rich';

const ICONS: Record<MapItemType, Icon> = {
  document: FileText,
  attachment: File,
  image: ImageIcon,
  context_thread: ChatsCircle,
  memory: Lightbulb,
  person: User,
  project: FolderSimple,
  entity: Tag,
  calendar_event: CalendarBlank,
  conversation: ChatsCircle,
  moodboard: SquaresFour,
  table: Table,
  video: FilmStrip,
};

const RICH_ICONS: Record<Exclude<RichKind, null>, Icon> = {
  moodboard: SquaresFour,
  table: Table,
  video: FilmStrip,
};

export function ItemIcon({
  type,
  kind = null,
  size = 16,
  className,
}: {
  type: MapItemType;
  /** A rich kind (`rich.ts`) overrides the type's icon. */
  kind?: RichKind;
  size?: number;
  className?: string;
}) {
  const I = kind ? RICH_ICONS[kind] : ICONS[type];
  return <I size={size} weight="duotone" className={className} aria-hidden="true" />;
}

/** The label of an item's kind ("Mood board", "Video", "Table", else its type). */
export function itemLabel(item: Pick<MapItem, 'item_type' | 'preview'>): string {
  return richLabel(richKind(item)) ?? ITEM_TYPE_LABEL[item.item_type];
}

export function Thumb({ item, className }: { item: MapItem; className?: string }) {
  const src = thumbUrl(item);
  const [failed, setFailed] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: retry loading when the thumbnail URL changes
  useEffect(() => setFailed(false), [src]);
  if (!src || failed) return null;
  return (
    <img
      src={src}
      alt=""
      loading="lazy"
      decoding="async"
      draggable={false}
      onError={() => setFailed(true)}
      className={cx('block object-cover', className)}
    />
  );
}

/**
 * Card body for the constellation (§5.3, M3): images, documents, messages and people, plus the
 * rich kinds — a mood board as a collage, a table-shaped document as a small table (tags as
 * pills), a video as its poster frame with a play badge.
 *
 * Cards have a fixed size, so the text never shrinks to fit (that sliced lines through the
 * middle): the title and preview keep whole lines, clamped so they fit the card, and the picture
 * takes what is left. `compact` is the phone's smaller card, with room for one preview line.
 */
export function ItemCard({ item, now, compact = false }: { item: MapItem; now: number; compact?: boolean }) {
  const fresh = recencyWeight({ occurredAt: item.occurred_at, now }) > 0.5;
  if (item.item_type === 'person') {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-1.5 px-2 text-center">
        <span className="flex size-12 items-center justify-center rounded-full bg-[linear-gradient(135deg,var(--peach),var(--rose)_55%,var(--violet))] font-serif text-[18px] text-white shadow-[0_6px_16px_-8px_var(--violet)]">
          {initials(item.title)}
        </span>
        <span className="line-clamp-2 text-[13px] leading-tight font-medium text-ink">{item.title}</span>
      </div>
    );
  }
  const kind = richKind(item);
  if (kind === 'moodboard') return <MoodboardItemCard item={item} fresh={fresh} />;
  const table = kind === 'table' ? parsePreviewTable(item.preview) : null;
  const hasThumb = !!item.thumb_id && !table;
  const preview = !table && !hasThumb && !repeatsTitle(item) ? item.preview : null;
  return (
    <div className="flex h-full flex-col overflow-hidden" data-rich={kind ?? undefined}>
      {hasThumb ? (
        <span className="relative block min-h-0 w-full flex-1 overflow-hidden" data-testid="card-thumb">
          <Thumb item={item} className="absolute inset-0 size-full" />
          {kind === 'video' ? <PlayBadge className="top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2" /> : null}
        </span>
      ) : null}
      <div className={cx('flex flex-col gap-0.5 px-2.5 py-2', hasThumb ? 'shrink-0' : 'min-h-0 flex-1')}>
        <CardKind item={item} kind={kind} fresh={fresh} />
        <span
          className={cx(
            'shrink-0 text-[13px] leading-snug font-medium text-ink',
            hasThumb || table ? 'line-clamp-1' : 'line-clamp-2',
          )}
          data-testid="card-title"
        >
          {item.title}
        </span>
        {table ? (
          // Rows that do not fit fade out at the card's edge instead of being cut through.
          <PreviewTableView
            table={table}
            compact
            className="mt-0.5 min-h-0 overflow-hidden [mask-image:linear-gradient(to_bottom,black_55%,transparent)]"
          />
        ) : preview ? (
          <span
            className={cx('shrink-0 text-[12px] leading-snug text-ink-2', compact ? 'line-clamp-1' : 'line-clamp-2')}
            data-testid="card-preview"
          >
            {preview}
          </span>
        ) : null}
      </div>
    </div>
  );
}

function CardKind({ item, kind, fresh }: { item: MapItem; kind: RichKind; fresh: boolean }) {
  return (
    <span className="flex shrink-0 items-center gap-1.5 text-[11px] leading-4 text-ink-3">
      <ItemIcon type={item.item_type} kind={kind} size={13} />
      <span className="truncate">{richLabel(kind) ?? ITEM_TYPE_LABEL[item.item_type]}</span>
      {fresh ? <span className="ml-auto size-1.5 shrink-0 rounded-full bg-accent" title="This week" /> : null}
    </span>
  );
}

/** A mood board in the constellation: its images as a small collage. */
function MoodboardItemCard({ item, fresh }: { item: MapItem; fresh: boolean }) {
  const board = useMoodboard(item.item_id);
  const ids = board.data?.attachment_ids ?? (item.thumb_id ? [item.thumb_id] : []);
  return (
    <div className="flex h-full flex-col overflow-hidden" data-rich="moodboard">
      <MoodboardCollage ids={ids} max={3} strip className="min-h-0 w-full flex-1 overflow-hidden p-1" />
      <div className="flex shrink-0 flex-col gap-0.5 px-2.5 py-1.5">
        <CardKind item={item} kind="moodboard" fresh={fresh} />
        <span className="line-clamp-1 shrink-0 text-[13px] leading-snug font-medium text-ink" data-testid="card-title">
          {item.title}
        </span>
      </div>
    </div>
  );
}

/** One-line date for lists and the peek. */
export function itemDate(item: Pick<MapItem, 'occurred_at'>, now: number = Date.now()): string | null {
  return item.occurred_at ? formatSeparator(item.occurred_at, now) : null;
}
