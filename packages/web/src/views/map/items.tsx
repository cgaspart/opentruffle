import type { MapItem, MapItemType } from '@opentruffle/shared';
import {
  CalendarBlank,
  ChatsCircle,
  File,
  FileText,
  FolderSimple,
  type Icon,
  Image as ImageIcon,
  Lightbulb,
  Tag,
  User,
} from '@phosphor-icons/react';
import { useState } from 'react';
import { cx } from '../../components/ui/cx';
import { formatSeparator } from '../../lib/time';
import { thumbUrl } from './links';
import { ITEM_TYPE_LABEL, initials, recencyWeight } from './model';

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
};

export function ItemIcon({ type, size = 16, className }: { type: MapItemType; size?: number; className?: string }) {
  const I = ICONS[type];
  return <I size={size} weight="duotone" className={className} aria-hidden="true" />;
}

export function Thumb({ item, className }: { item: MapItem; className?: string }) {
  const [failed, setFailed] = useState(false);
  const src = thumbUrl(item);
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

/** Card body for the constellation (§5.3, M3): images, documents, messages and people. */
export function ItemCard({ item, now }: { item: MapItem; now: number }) {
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
  const hasThumb = !!item.thumb_id;
  return (
    <div className="flex h-full flex-col overflow-hidden">
      {hasThumb ? <Thumb item={item} className="h-[58%] w-full" /> : null}
      <div className="flex min-h-0 flex-1 flex-col gap-0.5 px-2.5 py-2">
        <span className="flex items-center gap-1.5 text-[11px] text-ink-3">
          <ItemIcon type={item.item_type} size={13} />
          <span className="truncate">{ITEM_TYPE_LABEL[item.item_type]}</span>
          {fresh ? <span className="ml-auto size-1.5 shrink-0 rounded-full bg-accent" title="This week" /> : null}
        </span>
        <span
          className={cx('text-[13px] leading-snug font-medium text-ink', hasThumb ? 'line-clamp-1' : 'line-clamp-2')}
        >
          {item.title}
        </span>
        {!hasThumb && item.preview ? (
          <span className="line-clamp-2 text-[12px] leading-snug text-ink-2">{item.preview}</span>
        ) : null}
      </div>
    </div>
  );
}

/** One-line date for lists and the peek. */
export function itemDate(item: Pick<MapItem, 'occurred_at'>, now: number = Date.now()): string | null {
  return item.occurred_at ? formatSeparator(item.occurred_at, now) : null;
}
