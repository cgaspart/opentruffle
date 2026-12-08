import type { MapItem } from '@opentruffle/shared';

/**
 * Rich items in the constellation (M3, M8). The shared `MapItemType` has no table, mood board or
 * video type, so the map module marks them inside the existing fields and the PWA reads them
 * back here:
 * - a mood board is an `image` item whose id starts with `mb:` (its `item_id` is the board id;
 *   `GET /map/moodboards/:id` lists its images);
 * - a table-shaped document carries a Markdown table as its preview;
 * - a video is an `attachment` whose file name has a video extension (its thumbnail is a
 *   keyframe); the peek confirms the type from the stored file before playing it.
 */

export type RichKind = 'moodboard' | 'table' | 'video' | null;

export interface PreviewTable {
  header: string[];
  rows: string[][];
  /** Rows the preview left out ("…and N more rows"). */
  more: number;
}

const VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv)$/i;
const SEPARATOR_CELL = /^:?-{2,}:?$/;
const MORE_ROWS = /^…and (\d+) more rows?$/;

export const isMoodboardItem = (item: Pick<MapItem, 'id'>): boolean => item.id.startsWith('mb:');

/** The memory captioner's video captions: "Video (1:02): …", "Video: …", "Video with speech." */
const VIDEO_CAPTION = /^Video(?: \((?:\d+:)?\d+:\d\d\))?(?:[:\n]| with speech|$)/;

export const isVideoName = (name: string | null | undefined): boolean => !!name && VIDEO_EXT.test(name.trim());

/** Cells of one Markdown table row, honouring `\|` escapes. */
export function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === '\\' && s[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (ch === '|') {
      cells.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

/** The Markdown table a table-shaped item carries as its preview, or null. */
export function parsePreviewTable(preview: string | null | undefined): PreviewTable | null {
  if (!preview?.startsWith('|')) return null;
  const lines = preview.split('\n');
  if (lines.length < 3) return null;
  const header = splitRow(lines[0]!);
  const sep = splitRow(lines[1]!);
  if (header.length < 2 || sep.length !== header.length || !sep.every((c) => SEPARATOR_CELL.test(c))) return null;
  const rows: string[][] = [];
  let more = 0;
  for (const line of lines.slice(2)) {
    const m = MORE_ROWS.exec(line.trim());
    if (m) {
      more = Number(m[1]);
      break;
    }
    if (!line.trim().startsWith('|')) break;
    const cells = splitRow(line);
    rows.push(header.map((_, k) => cells[k] ?? ''));
  }
  if (rows.length === 0) return null;
  return { header, rows, more };
}

/** Which kind of rich card an item gets. */
export function richKind(item: Pick<MapItem, 'id' | 'item_type' | 'title' | 'preview'>): RichKind {
  if (isMoodboardItem(item)) return 'moodboard';
  if ((item.item_type === 'document' || item.item_type === 'attachment') && parsePreviewTable(item.preview)) {
    return 'table';
  }
  // A video's caption starts "Video (m:ss): …" (or "Video with speech."); an untitled one is "Video".
  if (
    item.item_type === 'attachment' &&
    (isVideoName(item.title) || item.title === 'Video' || VIDEO_CAPTION.test(item.preview ?? ''))
  ) {
    return 'video';
  }
  return null;
}

/** One-line description of a preview for lists (a table becomes its shape, not its pipes). */
export function previewLine(item: Pick<MapItem, 'preview'>): string | null {
  const t = parsePreviewTable(item.preview);
  if (!t) return item.preview;
  const rows = t.rows.length + t.more;
  return `Table · ${t.header.length} columns · ${rows} row${rows === 1 ? '' : 's'} · ${t.header.join(', ')}`;
}

const TAG_HEADER = /\b(tags?|status|state|pick|selects?|rating|label|stage|priority|type)\b/i;
const TAG_CELL = /^[\p{L}\p{N}][\p{L}\p{N}+#&/-]{0,13}$/u;

/**
 * Columns whose cells are tags (a shot list's Select/Hero/Hold/Alt): every filled cell is one
 * short word, and either the header says so (Tag, Status, Pick…) or a few values repeat down
 * the column.
 */
export function tagColumns(t: PreviewTable): Set<number> {
  const out = new Set<number>();
  t.header.forEach((head, k) => {
    const cells = t.rows.map((r) => r[k] ?? '').filter((c) => c !== '');
    if (cells.length < 2 || !cells.every((c) => TAG_CELL.test(c))) return;
    const distinct = new Set(cells.map((c) => c.toLowerCase()));
    if (TAG_HEADER.test(head) || (cells.length >= 3 && distinct.size <= Math.ceil(cells.length * 0.6))) out.add(k);
  });
  return out;
}

const TAG_TONES = ['violet', 'peach', 'rose', 'amber', 'go', 'accent'] as const;
export type TagTone = (typeof TAG_TONES)[number];

/** A stable colour per tag value (Hero is always the same colour). */
export function tagTone(value: string): TagTone {
  const v = value.trim().toLowerCase();
  let h = 0;
  for (let i = 0; i < v.length; i++) h = (h * 31 + v.charCodeAt(i)) >>> 0;
  return TAG_TONES[h % TAG_TONES.length]!;
}

/** Map item label for the kinds the shared enum lacks. */
export function richLabel(kind: RichKind): string | null {
  return kind === 'moodboard' ? 'Mood board' : kind === 'video' ? 'Video' : kind === 'table' ? 'Table' : null;
}
