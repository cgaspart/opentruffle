import type { MapItem } from '@opentruffle/shared';
import { api } from '../../lib/api';

/** Thumbnail URL of an item (only attachments stored on the box; never a remote URL). */
export function thumbUrl(item: Pick<MapItem, 'thumb_id'>): string | null {
  return item.thumb_id ? api.attachmentUrl(item.thumb_id, 'thumb') : null;
}

/** Where "Open" goes for an item, when it has a screen of its own. */
export function openTarget(
  item: Pick<MapItem, 'id' | 'item_type' | 'item_id'>,
): { kind: 'thread'; threadId: string } | { kind: 'href'; href: string } | null {
  // A mood board (`mb:`) is not a file: its peek is the collage.
  if (item.id.startsWith('mb:')) return null;
  switch (item.item_type) {
    case 'image':
    case 'attachment':
      return { kind: 'href', href: api.attachmentUrl(item.item_id) };
    case 'conversation':
      return /^\d+$/.test(item.item_id) ? { kind: 'thread', threadId: item.item_id } : null;
    default:
      return null;
  }
}
