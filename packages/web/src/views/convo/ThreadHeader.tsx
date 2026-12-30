import type { Thread } from '@opentruffle/shared';
import { CornersIn, GitBranch, House, ListBullets, MagnifyingGlass, PencilSimple } from '@phosphor-icons/react';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { IconButton } from '../../components/ui/Button';
import { useNode, useRenameThread, useThreads } from '../../lib/convo';
import { threadTitle, unreadTotal } from '../../lib/convo-cache';
import { useUiStore } from '../../lib/stores';
import { errorMessage, toast } from '../../lib/toast';
import { quoteText } from './format';
import { minimizeTarget } from './user-action';

/**
 * Title (tap to rename), side-chat drawer, search and, top-right, minimize (§5.3 ThreadHeader):
 * show the destination the conversation will return to, either Home or the card it came from.
 */
export function ThreadHeader({
  thread,
  threadId,
  onHeight,
}: {
  thread: Thread | undefined;
  threadId: number;
  onHeight?: (height: number) => void;
}) {
  const navigate = useNavigate();
  const setDrawer = useUiStore((s) => s.setDrawer);
  const setSearch = useUiStore((s) => s.setSearch);
  const rename = useRenameThread();
  const { data: threads } = useThreads();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const headerRef = useRef<HTMLElement>(null);
  const onHeightRef = useRef(onHeight);
  onHeightRef.current = onHeight;
  const unreadElsewhere = unreadTotal(threads, threadId);
  const title = thread ? threadTitle(thread) : threadId === 0 ? 'Main' : '…';
  const canRename = !!thread && thread.kind !== 'main' && thread.kind !== 'private';
  const destination = minimizeTarget(thread);
  const toCard = !!destination.search.card;
  const { data: parent } = useNode(thread?.parent_node_id ?? null);

  useLayoutEffect(() => {
    const el = headerRef.current;
    if (!el || !onHeightRef.current || typeof ResizeObserver === 'undefined') return;
    const report = () => {
      const h = Math.round(el.getBoundingClientRect().height);
      if (h > 0) onHeightRef.current?.(Math.max(80, h + 8));
    };
    report();
    const ro = new ResizeObserver(report);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (editing) inputRef.current?.select();
  }, [editing]);

  const commit = () => {
    const t = draft.trim();
    setEditing(false);
    if (!thread || !t || t === thread.title) return;
    rename.mutate(
      { id: thread.id, title: t.slice(0, 200) },
      { onError: (e) => toast.error('Rename failed', { body: errorMessage(e) }) },
    );
  };

  return (
    <header
      ref={headerRef}
      className="header-scrim pointer-events-none fixed inset-x-0 top-0 z-20"
      data-testid="thread-header"
    >
      <div className="safe-top safe-x pb-6">
        {/* The side groups share the leftover width equally, so the title sits on the screen's
            centre line (one button on the left, two on the right) until it needs the room. */}
        <div className="pointer-events-auto mx-auto flex max-w-[820px] items-start gap-2">
          <div className="flex flex-1 basis-0">
            <div className="relative">
              <IconButton
                label="Conversations"
                tone="glass"
                aria-haspopup="dialog"
                className="min-[36rem]:w-auto min-[36rem]:gap-2 min-[36rem]:px-4"
                onClick={() => setDrawer(true)}
              >
                <ListBullets size={19} />
                <span className="hidden text-[14px] font-medium min-[36rem]:inline">Conversations</span>
              </IconButton>
              {unreadElsewhere > 0 ? (
                <span className="pointer-events-none absolute -top-0.5 -right-0.5 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-accent px-1 text-[10.5px] font-semibold text-accent-ink">
                  <span aria-hidden="true" data-testid="unread-elsewhere">
                    {unreadElsewhere > 99 ? '99+' : unreadElsewhere}
                  </span>
                  <span className="sr-only">{unreadElsewhere} unread in other conversations</span>
                </span>
              ) : null}
            </div>
          </div>
          <div className="min-w-0 text-center">
            {editing ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  commit();
                }}
              >
                <label htmlFor="thread-title" className="sr-only">
                  Conversation title
                </label>
                <input
                  ref={inputRef}
                  id="thread-title"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onBlur={commit}
                  onKeyDown={(e) => e.key === 'Escape' && setEditing(false)}
                  maxLength={200}
                  className="glass-strong h-10 w-96 max-w-full rounded-full px-4 text-center font-serif text-[18px] text-ink outline-none focus:shadow-[0_0_0_4px_var(--accent-soft),var(--shadow-float)]"
                />
              </form>
            ) : canRename ? (
              <h1>
                <button
                  type="button"
                  onClick={() => {
                    setDraft(thread?.title ?? '');
                    setEditing(true);
                  }}
                  className="glass mx-auto inline-flex min-h-11 max-w-full items-center gap-2 rounded-full px-3.5 py-1.5 hover:bg-glass-strong"
                  aria-label={`Rename ${title}`}
                >
                  {thread?.kind === 'side' ? (
                    <GitBranch size={15} className="hidden shrink-0 text-ink-2 min-[36rem]:block" />
                  ) : null}
                  <span className="truncate font-serif text-[18px] leading-7 text-ink" data-testid="thread-title">
                    {title}
                  </span>
                  <PencilSimple size={15} className="shrink-0 text-ink-2" />
                </button>
              </h1>
            ) : (
              <h1
                className="truncate px-2 font-serif text-[20px] leading-10 font-medium text-ink"
                data-testid="thread-title"
              >
                {title}
              </h1>
            )}
            {parent && thread?.kind === 'side' ? (
              <button
                type="button"
                onClick={() =>
                  void navigate({
                    to: '/convo/$threadId',
                    params: { threadId: String(parent.thread_id) },
                    search: { node: parent.id },
                  })
                }
                className="mx-auto -mb-2 block max-w-full truncate py-2 text-[13px] text-ink-2 hover:text-ink sm:max-w-sm"
              >
                Branched from “{quoteText(parent).slice(0, 90)}”
              </button>
            ) : null}
          </div>
          <div className="flex flex-1 basis-0 items-center justify-end gap-1.5">
            <IconButton
              label="Search conversations"
              tone="glass"
              aria-keyshortcuts="Control+k Meta+k"
              aria-haspopup="dialog"
              className="min-[36rem]:w-auto min-[36rem]:gap-2 min-[36rem]:px-3.5"
              onClick={() => setSearch(true)}
            >
              <MagnifyingGlass size={19} />
              <span className="hidden text-[14px] font-medium min-[36rem]:inline">Search</span>
            </IconButton>
            <IconButton
              label={toCard ? 'Minimize to its card' : 'Minimize to Home'}
              tone="glass"
              data-testid="convo-minimize"
              className="sm:w-auto sm:gap-2 sm:px-3.5"
              onClick={() => void navigate(destination)}
            >
              {toCard ? <CornersIn size={19} /> : <House size={19} weight="duotone" />}
              <span className="hidden text-[14px] font-medium sm:inline">{toCard ? 'Card' : 'Home'}</span>
            </IconButton>
          </div>
        </div>
      </div>
    </header>
  );
}
