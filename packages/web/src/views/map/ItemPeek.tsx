import type { MapItem } from '@opentruffle/shared';
import { ArrowSquareOut, ChatCircleDots, Crosshair, X } from '@phosphor-icons/react';
import { Link } from '@tanstack/react-router';
import { motion, useReducedMotion } from 'motion/react';
import { buttonClass, IconButton } from '../../components/ui/Button';
import { Spinner } from '../../components/ui/Spinner';
import { ItemIcon, itemDate, Thumb } from './items';
import { openTarget } from './links';
import { ITEM_TYPE_LABEL, initials } from './model';

/**
 * Item peek (§5.3 `ItemPeek`, M4): the details of one item — a side panel on wide screens, a
 * sheet on phones — with ways to ask about it, find it on the map or open it.
 */
export function ItemPeek({
  item,
  loading,
  error,
  onClose,
  onAsk,
  onLocate,
}: {
  item: MapItem | null;
  loading: boolean;
  error: string | null;
  onClose: () => void;
  onAsk: (item: MapItem) => void;
  onLocate: ((item: MapItem) => void) | null;
}) {
  const reduce = useReducedMotion();
  const target = item ? openTarget(item) : null;
  const date = item ? itemDate(item) : null;
  return (
    <motion.aside
      initial={reduce ? { opacity: 0 } : { opacity: 0, x: 24 }}
      animate={{ opacity: 1, x: 0 }}
      exit={reduce ? { opacity: 0 } : { opacity: 0, x: 16 }}
      transition={{ type: 'spring', stiffness: 420, damping: 38 }}
      className="glass-strong pointer-events-auto flex max-h-full w-full flex-col overflow-hidden rounded-[26px] sm:w-[340px]"
      aria-label={item ? item.title : 'Item'}
      data-testid="item-peek"
    >
      <div className="flex items-start gap-2 p-4 pb-2">
        <div className="min-w-0 flex-1">
          {item ? (
            <p className="flex items-center gap-1.5 text-[12.5px] text-ink-3">
              <ItemIcon type={item.item_type} size={14} />
              {ITEM_TYPE_LABEL[item.item_type]}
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
            {item.item_type === 'person' ? (
              <span className="mb-3 flex size-16 items-center justify-center rounded-full bg-[linear-gradient(135deg,var(--peach),var(--rose)_55%,var(--violet))] font-serif text-[24px] text-white">
                {initials(item.title)}
              </span>
            ) : (
              <Thumb item={item} className="mb-3 max-h-[220px] w-full rounded-[16px]" />
            )}
            <h2 className="font-serif text-[22px] leading-tight text-ink" data-testid="item-peek-title">
              {item.title}
            </h2>
            {item.preview ? (
              <p className="mt-2 text-[14.5px] leading-relaxed whitespace-pre-line text-ink-2">{item.preview}</p>
            ) : null}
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
                <a href={target.href} target="_blank" rel="noopener" className={buttonClass('quiet', 'sm')}>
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
            </div>
          </>
        ) : null}
      </div>
    </motion.aside>
  );
}
