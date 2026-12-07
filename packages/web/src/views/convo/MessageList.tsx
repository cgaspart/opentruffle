import { ArrowDown } from '@phosphor-icons/react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { AnimatePresence, motion } from 'motion/react';
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Spinner } from '../../components/ui/Spinner';
import { prefersReducedMotion } from '../../lib/platform';
import { toast } from '../../lib/toast';
import { type Row, rowKeyOfNode } from './grouping';
import { AssistantTurn, ContextRow, EventRow, PendingRow, SeparatorRow, SummaryRow, UserMessage } from './Message';

const ESTIMATES: Record<Row['kind'], number> = {
  separator: 36,
  user: 84,
  assistant: 180,
  summary: 44,
  event: 32,
  context: 90,
  pending: 44,
};

const BOTTOM_SLACK = 96;
const LOAD_OLDER_AT = 600;

export interface MessageListProps {
  rows: Row[];
  activeRunId: string | null;
  runActive: boolean;
  hasMore: boolean;
  loadingOlder: boolean;
  loadOlder: () => void;
  /** Node to scroll to and flash; `seq` re-triggers for the same node. */
  jump: { nodeId: number; seq: number } | null;
  onJumpDone: () => void;
  onJump: (nodeId: number) => void;
  topInset: number;
  bottomInset: number;
  onAtBottomChange?: (atBottom: boolean) => void;
  empty?: ReactNode;
}

/**
 * Virtualised, reverse-infinite message list (§5.3 MessageList). Sticks to the bottom while the
 * reader is there, keeps the reading position when older pages are prepended, and jumps to a
 * node on request (loading older pages until it is found).
 */
export function MessageList({
  rows,
  activeRunId,
  runActive,
  hasMore,
  loadingOlder,
  loadOlder,
  jump,
  onJumpDone,
  onJump,
  topInset,
  bottomInset,
  onAtBottomChange,
  empty,
}: MessageListProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const distFromBottom = useRef(0);
  const firstKey = useRef<string | null>(null);
  const initialised = useRef(false);
  const [showLatest, setShowLatest] = useState(false);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => ESTIMATES[rows[i]?.kind ?? 'assistant'],
    getItemKey: (i) => rows[i]?.key ?? i,
    overscan: 6,
    paddingStart: topInset,
    paddingEnd: bottomInset,
    gap: 18,
  });

  const scrollToEnd = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, []);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    distFromBottom.current = el.scrollHeight - el.scrollTop;
    const bottom = dist < BOTTOM_SLACK;
    if (bottom !== atBottom.current) {
      atBottom.current = bottom;
      setShowLatest(!bottom);
      onAtBottomChange?.(bottom);
    }
    if (el.scrollTop < LOAD_OLDER_AT && hasMore && !loadingOlder && initialised.current) loadOlder();
  }, [hasMore, loadingOlder, loadOlder, onAtBottomChange]);

  // Keep the reading position when older rows are prepended; follow the bottom otherwise.
  const totalSize = virtualizer.getTotalSize();
  // biome-ignore lint/correctness/useExhaustiveDependencies: totalSize changes when rows are measured, which must re-pin the bottom
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const newFirst = rows[0]?.key ?? null;
    const prepended =
      firstKey.current !== null && newFirst !== firstKey.current && rows.some((r) => r.key === firstKey.current);
    firstKey.current = newFirst;
    if (!initialised.current) {
      if (rows.length > 0) {
        initialised.current = true;
        if (!jump) scrollToEnd();
      }
      return;
    }
    if (prepended && !atBottom.current) {
      el.scrollTop = el.scrollHeight - distFromBottom.current;
      return;
    }
    if (atBottom.current) scrollToEnd();
  }, [rows, totalSize, scrollToEnd, jump]);

  // A newly measured layout can push the bottom away right after the first paint.
  // biome-ignore lint/correctness/useExhaustiveDependencies: totalSize is the trigger
  useEffect(() => {
    if (!initialised.current || !atBottom.current) return;
    const id = requestAnimationFrame(scrollToEnd);
    return () => cancelAnimationFrame(id);
  }, [totalSize, scrollToEnd]);

  // Jump to a node: load older pages until it exists, then centre and flash it.
  useEffect(() => {
    if (!jump) return;
    const idx = rowKeyOfNode(rows, jump.nodeId);
    if (idx < 0) {
      if (hasMore) {
        if (!loadingOlder) loadOlder();
      } else if (rows.length > 0) {
        toast.info('That message is no longer in this conversation');
        onJumpDone();
      }
      return;
    }
    atBottom.current = false;
    setShowLatest(true);
    virtualizer.scrollToIndex(idx, { align: 'center', behavior: 'auto' });
    let tries = 0;
    let raf = 0;
    const flash = () => {
      const el = scrollRef.current?.querySelector<HTMLElement>(`[data-node-id="${jump.nodeId}"]`);
      if (!el && tries++ < 30) {
        raf = requestAnimationFrame(flash);
        return;
      }
      if (el) {
        el.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
        el.classList.remove('ot-flash');
        void el.offsetWidth;
        el.classList.add('ot-flash');
        el.setAttribute('data-jumped', 'true');
      }
      onJumpDone();
    };
    raf = requestAnimationFrame(flash);
    return () => cancelAnimationFrame(raf);
  }, [jump, rows, hasMore, loadingOlder, loadOlder, onJumpDone, virtualizer]);

  const items = virtualizer.getVirtualItems();

  return (
    <>
      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="no-scrollbar fixed inset-0 overflow-y-auto overscroll-contain"
        data-testid="message-list"
        aria-label="Conversation"
        role="log"
        aria-live="polite"
        aria-relevant="additions"
      >
        {rows.length === 0 ? (
          <div style={{ paddingTop: topInset, paddingBottom: bottomInset }} className="flex min-h-full items-center">
            {empty}
          </div>
        ) : (
          <div
            className="relative mx-auto w-full max-w-[760px] px-4 sm:px-6"
            style={{ height: virtualizer.getTotalSize() }}
          >
            {hasMore || loadingOlder ? (
              <div
                className="absolute inset-x-0 flex justify-center text-ink-3"
                style={{ top: Math.max(8, topInset - 28) }}
              >
                {loadingOlder ? <Spinner size={16} /> : null}
              </div>
            ) : null}
            {items.map((vi) => {
              const row = rows[vi.index];
              if (!row) return null;
              return (
                <div
                  key={vi.key}
                  data-index={vi.index}
                  ref={virtualizer.measureElement}
                  className="absolute inset-x-4 sm:inset-x-6"
                  style={{ transform: `translateY(${vi.start}px)` }}
                >
                  {renderRow(row, row.kind === 'assistant' && runActive && row.runId === activeRunId, onJump)}
                </div>
              );
            })}
          </div>
        )}
      </div>
      <AnimatePresence>
        {showLatest && rows.length > 0 ? (
          <motion.button
            type="button"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 8 }}
            onClick={() => {
              atBottom.current = true;
              setShowLatest(false);
              scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
            }}
            className="glass-strong fixed left-1/2 z-20 flex -translate-x-1/2 items-center gap-1.5 rounded-full px-3.5 py-2 text-[13px] font-medium text-ink"
            style={{ bottom: bottomInset + 8 }}
          >
            <ArrowDown size={14} weight="bold" /> Latest
          </motion.button>
        ) : null}
      </AnimatePresence>
    </>
  );
}

function renderRow(row: Row, active: boolean, onJump: (id: number) => void): ReactNode {
  switch (row.kind) {
    case 'separator':
      return <SeparatorRow ts={row.ts} />;
    case 'user':
      return <UserMessage node={row.node} onJump={onJump} />;
    case 'assistant':
      return <AssistantTurn row={row} active={active} />;
    case 'summary':
      return <SummaryRow node={row.node} />;
    case 'event':
      return <EventRow node={row.node} />;
    case 'context':
      return <ContextRow node={row.node} />;
    case 'pending':
      return <PendingRow />;
  }
}
