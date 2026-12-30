import type { MapItem } from '@opentruffle/shared';
import { ArrowSquareOut, CaretLeft, ChatCircleDots, Crosshair, Trash, X } from '@phosphor-icons/react';
import { Link } from '@tanstack/react-router';
import { motion, useReducedMotion } from 'motion/react';
import { useEffect, useRef, useState } from 'react';
import { buttonClass, IconButton } from '../../components/ui/Button';
import { Spinner } from '../../components/ui/Spinner';
import { errorMessage } from '../../lib/toast';
import { ConfirmDialog } from '../settings/ui';
import { useDeleteMoodboard, useMoodboard } from './create';
import { ItemIcon, itemDate, itemLabel, Thumb } from './items';
import { openTarget } from './links';
import { initials } from './model';
import { MediaPlayer, MoodboardCollage, PreviewTableView, useAttachmentMedia } from './RichItems';
import { isMoodboardItem, parsePreviewTable, richKind } from './rich';

/**
 * Item peek (§5.3 `ItemPeek`, M4): the details of one item — a side panel on wide screens, a
 * sheet on phones — with ways to ask about it, find it on the map or open it. Rich items show
 * what they are: a mood board's whole collage, a table with its tags, a video that plays.
 */
export function ItemPeek({
  item,
  loading,
  error,
  onClose,
  onBack,
  onAsk,
  onLocate,
}: {
  item: MapItem | null;
  loading: boolean;
  error: string | null;
  onClose: () => void;
  onBack?: (() => void) | null;
  onAsk: (item: MapItem) => void;
  onLocate: ((item: MapItem) => void) | null;
}) {
  const reduce = useReducedMotion();
  const backRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    backRef.current?.focus({ preventScroll: true });
  }, []);
  const target = item ? openTarget(item) : null;
  const date = item ? itemDate(item) : null;
  const kind = item ? richKind(item) : null;
  return (
    <motion.aside
      initial={reduce ? { opacity: 0 } : { opacity: 0, x: 24 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ duration: reduce ? 0 : 0.16, ease: 'easeOut' }}
      className="glass-strong pointer-events-auto flex max-h-full w-full flex-col overflow-hidden rounded-[26px] sm:w-[340px]"
      aria-label={item ? item.title : 'Item'}
      data-testid="item-peek"
      data-rich={kind ?? undefined}
    >
      <div className="flex items-center gap-2 p-4 pb-2">
        {onBack ? (
          <button
            ref={backRef}
            type="button"
            className={buttonClass('ghost', 'sm', '-ml-2 text-accent')}
            onClick={onBack}
            aria-label="Back to results"
          >
            <CaretLeft size={14} weight="bold" /> Results
          </button>
        ) : null}
        <div className="min-w-0 flex-1">
          {item ? (
            <p className="flex items-center gap-1.5 text-[12.5px] text-ink-3">
              <ItemIcon type={item.item_type} kind={kind} size={14} />
              {itemLabel(item)}
              {date ? <span aria-hidden="true">·</span> : null}
              {date}
            </p>
          ) : null}
        </div>
        <IconButton label="Close" size="sm" onClick={onClose} data-testid="item-peek-close">
          <X size={15} weight="bold" />
        </IconButton>
      </div>
      <div className="min-h-0 overflow-y-auto px-4 pb-4">
        {loading && !item ? (
          <div className="flex items-center gap-2 py-6 text-[14px] text-ink-3">
            <Spinner size={14} /> Loading
          </div>
        ) : error && !item ? (
          <p className="py-4 text-[14px] text-stop" role="alert">
            {error}
          </p>
        ) : item ? (
          <>
            <PeekMedia item={item} />
            <h2 className="font-serif text-[22px] leading-tight text-ink" data-testid="item-peek-title">
              {item.title}
            </h2>
            <PeekBody item={item} />
            <div className="mt-4 flex flex-wrap gap-2">
              <button type="button" className={buttonClass('primary', 'sm')} onClick={() => onAsk(item)}>
                <ChatCircleDots size={15} weight="bold" /> Ask about this
              </button>
              {onLocate && item.x !== null && item.y !== null ? (
                <button type="button" className={buttonClass('quiet', 'sm')} onClick={() => onLocate(item)}>
                  <Crosshair size={15} /> Show on map
                </button>
              ) : null}
              {target?.kind === 'href' ? (
                <a href={target.href} target="_blank" rel="noopener noreferrer" className={buttonClass('quiet', 'sm')}>
                  <ArrowSquareOut size={15} /> Open
                </a>
              ) : target?.kind === 'thread' ? (
                <Link
                  to="/convo/$threadId"
                  params={{ threadId: target.threadId }}
                  className={buttonClass('quiet', 'sm')}
                >
                  <ArrowSquareOut size={15} /> Open
                </Link>
              ) : null}
              {isMoodboardItem(item) ? <RemoveBoard boardId={item.item_id} onRemoved={onClose} /> : null}
            </div>
          </>
        ) : (
          <p className="py-4 text-[14px] text-ink-3" data-testid="item-peek-missing">
            This isn’t on the map yet. It shows up after the next redraw.
          </p>
        )}
      </div>
    </motion.aside>
  );
}

/** The picture part of a peek: a person's initials, a collage, a playable video or a thumbnail. */
function PeekMedia({ item }: { item: MapItem }) {
  const media = useAttachmentMedia(item);
  if (item.item_type === 'person') {
    return (
      <span className="mb-3 flex size-16 items-center justify-center rounded-full bg-[linear-gradient(135deg,var(--peach),var(--rose)_55%,var(--violet))] font-serif text-[24px] text-white">
        {initials(item.title)}
      </span>
    );
  }
  if (isMoodboardItem(item)) return <BoardCollage item={item} />;
  if (media) return <MediaPlayer item={item} className="mb-3 max-h-[260px]" />;
  if (parsePreviewTable(item.preview)) return null;
  return <Thumb item={item} className="mb-3 max-h-[220px] w-full rounded-[16px]" />;
}

function BoardCollage({ item }: { item: MapItem }) {
  const board = useMoodboard(item.item_id);
  const ids = board.data?.attachment_ids ?? (item.thumb_id ? [item.thumb_id] : []);
  return (
    <MoodboardCollage
      ids={ids}
      layout={board.data?.layout ?? 'collage'}
      max={12}
      className="mb-3 w-full overflow-hidden rounded-[16px]"
    />
  );
}

function PeekBody({ item }: { item: MapItem }) {
  const table = parsePreviewTable(item.preview);
  if (table) return <PreviewTableView table={table} className="mt-3" />;
  // The whole text stays (the title may be cut short), unless it is only the title again.
  if (!item.preview || item.preview.replace(/\s+/g, ' ').trim() === item.title.replace(/\s+/g, ' ').trim()) {
    return null;
  }
  return <p className="mt-2 text-[14.5px] leading-relaxed whitespace-pre-line text-ink-2">{item.preview}</p>;
}

function RemoveBoard({ boardId, onRemoved }: { boardId: string; onRemoved: () => void }) {
  const remove = useDeleteMoodboard();
  const [confirming, setConfirming] = useState(false);
  return (
    <>
      <button
        type="button"
        className={buttonClass('quiet', 'sm')}
        disabled={remove.isPending}
        onClick={() => setConfirming(true)}
        data-testid="moodboard-remove"
      >
        {remove.isPending ? <Spinner size={13} /> : <Trash size={15} />} Remove board
      </button>
      {remove.isError ? (
        <p className="w-full text-[13px] text-stop" role="alert">
          {errorMessage(remove.error)}
        </p>
      ) : null}
      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        title="Remove this mood board?"
        body="The board is removed from your Map and Home. The saved images themselves stay on the box."
        confirmLabel="Remove board"
        busy={remove.isPending}
        onConfirm={() =>
          remove.mutate(boardId, {
            onSuccess: () => {
              setConfirming(false);
              onRemoved();
            },
          })
        }
      />
    </>
  );
}
