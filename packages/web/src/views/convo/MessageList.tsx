import { ArrowDown } from '@phosphor-icons/react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { AnimatePresence, motion } from 'motion/react';
import {
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { Spinner } from '../../components/ui/Spinner';
import { prefersReducedMotion } from '../../lib/platform';
import { toast } from '../../lib/toast';
import { nearestRowIndex, type Row, rowKeyOfNode } from './grouping';
import {
  AssistantTurn,
  ContextRow,
  EventRow,
  PendingRow,
  RunStatusRow,
  SeparatorRow,
  SummaryRow,
  UserMessage,
} from './Message';

const ESTIMATES: Record<Row['kind'], number> = {
  separator: 36,
  user: 84,
  assistant: 180,
  summary: 44,
  event: 32,
  context: 90,
  pending: 44,
  run_status: 36,
};

const BOTTOM_SLACK = 96;
const LOAD_OLDER_AT = 600;
/** Pages of up to 200 nodes fetched while looking for a jump target before giving up. */
export const MAX_JUMP_PAGES = 15;

/** A resolved jump: `exact` when the node renders as (part of) a row, else the nearest row. */
export interface JumpTarget {
  nodeId: number;
  seq: number;
  exact: boolean;
}

export interface MessageListProps {
  ref?: Ref<{ showLatest: () => void }>;
  rows: Row[];
  activeRunId: string | null;
  runActive: boolean;
  hasMore: boolean;
  loadingOlder: boolean;
  /** The first page has loaded (jumps wait for it). */
  ready: boolean;
  /** Oldest loaded node id (including nodes that have no row). */
  oldestLoadedId: number | null;
  loadOlder: (deep?: boolean) => void;
  /** Node to scroll to and flash; `seq` re-triggers for the same node. */
  jump: JumpTarget | null;
  onJumpDone: () => void;
  onJump: (nodeId: number) => void;
  topInset: number;
  bottomInset: number;
  onAtBottomChange?: (atBottom: boolean) => void;
  onRetry?: (() => void) | undefined;
  empty?: ReactNode;
}

/**
 * Virtualised, reverse-infinite message list (§5.3 MessageList). Sticks to the bottom while the
 * reader is there, keeps the reading position when older pages are prepended, and jumps to a
 * node on request (loading older pages until it is found).
 */
export function MessageList({
  ref,
  rows,
  activeRunId,
  runActive,
  hasMore,
  loadingOlder,
  ready,
  oldestLoadedId,
  loadOlder,
  jump,
  onJumpDone,
  onJump,
  topInset,
  bottomInset,
  onAtBottomChange,
  onRetry,
  empty,
}: MessageListProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const distFromBottom = useRef(0);
  const firstKey = useRef<string | null>(null);
  const initialised = useRef(false);
  const [showLatest, setShowLatest] = useState(false);
  const getItemKey = useCallback((i: number) => rows[i]?.key ?? i, [rows]);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => ESTIMATES[rows[i]?.kind ?? 'assistant'],
    getItemKey,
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

  // Sending a reply from history should bring the new turn into view. Incoming messages alone
  // leave the reader where they are. Jump directly across virtualized, unmeasured older pages.
  const goToLatest = useCallback(() => {
    atBottom.current = true;
    setShowLatest(false);
    onAtBottomChange?.(true);
    scrollToEnd();
  }, [onAtBottomChange, scrollToEnd]);
  useImperativeHandle(ref, () => ({ showLatest: goToLatest }), [goToLatest]);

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

  // The list's own height changes without a scroll event or a new row: the on-screen keyboard
  // opening (Android resizes the layout viewport; iOS moves the list's bottom edge through
  // --keyboard-inset, see useKeyboardInset), a window resize, rotation. Follow the bottom then
  // too, or the newest message ends up under the composer.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let height = el.clientHeight;
    const ro = new ResizeObserver(() => {
      const next = el.clientHeight;
      if (next === height) return;
      height = next;
      if (initialised.current && atBottom.current) scrollToEnd();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [scrollToEnd]);

  // Jump to a node: page back (in large pages, a bounded number of times) until the loaded range
  // covers it, then centre and flash its row. Nodes without a row of their own (internal
  // context, system notes) land on the nearest row; nodes inside a collapsed trace flash their
  // turn.
  const jumpPages = useRef({ seq: -1, pages: 0 });
  useEffect(() => {
    if (!jump || !ready) return;
    if (jumpPages.current.seq !== jump.seq) jumpPages.current = { seq: jump.seq, pages: 0 };
    let idx = jump.exact ? rowKeyOfNode(rows, jump.nodeId) : -1;
    if (idx < 0) {
      const covered = !hasMore || (oldestLoadedId !== null && oldestLoadedId <= jump.nodeId);
      if (!covered) {
        if (loadingOlder) return;
        if (jumpPages.current.pages >= MAX_JUMP_PAGES) {
          toast.info('That message is too far back to open here', {
            body: 'Search with a more specific phrase, or scroll up to it.',
          });
          onJumpDone();
          return;
        }
        jumpPages.current.pages += 1;
        loadOlder(true);
        return;
      }
      idx = nearestRowIndex(rows, jump.nodeId);
      if (idx < 0) {
        toast.info('That message is no longer in this conversation');
        onJumpDone();
        return;
      }
    }
    atBottom.current = false;
    setShowLatest(true);
    virtualizer.scrollToIndex(idx, { align: 'center', behavior: 'auto' });
    let tries = 0;
    let raf = 0;
    const flash = () => {
      const root = scrollRef.current;
      const el =
        (jump.exact ? root?.querySelector<HTMLElement>(`[data-node-id="${jump.nodeId}"]`) : null) ??
        root?.querySelector<HTMLElement>(`[data-index="${idx}"] > *`) ??
        null;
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
  }, [jump, ready, rows, hasMore, oldestLoadedId, loadingOlder, loadOlder, onJumpDone, virtualizer]);

  const items = virtualizer.getVirtualItems();

  return (
    <>
      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="no-scrollbar fixed inset-x-0 top-0 bottom-[var(--keyboard-inset,0px)] overflow-y-auto overscroll-contain"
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
            className="safe-x-page relative mx-auto w-full max-w-[760px]"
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
                  className="absolute right-[max(1rem,env(safe-area-inset-right))] left-[max(1rem,env(safe-area-inset-left))] sm:right-[max(1.5rem,env(safe-area-inset-right))] sm:left-[max(1.5rem,env(safe-area-inset-left))]"
                  style={{ transform: `translateY(${vi.start}px)` }}
                >
                  {renderRow(row, row.kind === 'assistant' && runActive && row.runId === activeRunId, onJump, onRetry)}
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
            onClick={goToLatest}
            className="glass-strong fixed left-1/2 z-20 flex -translate-x-1/2 items-center gap-1.5 rounded-full px-3.5 py-2 text-[13px] font-medium text-ink [@media(pointer:coarse)]:min-h-11"
            style={{ bottom: `calc(var(--keyboard-inset, 0px) + ${bottomInset + 8}px)` }}
          >
            <ArrowDown size={14} weight="bold" /> Latest
          </motion.button>
        ) : null}
      </AnimatePresence>
    </>
  );
}

function renderRow(
  row: Row,
  active: boolean,
  onJump: (id: number) => void,
  onRetry: (() => void) | undefined,
): ReactNode {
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
    case 'run_status':
      return <RunStatusRow row={row} onRetry={onRetry} />;
  }
}
