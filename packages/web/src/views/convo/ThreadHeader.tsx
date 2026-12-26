import type { Thread } from '@opentruffle/shared';
import { CornersIn, GitBranch, ListBullets, MagnifyingGlass } from '@phosphor-icons/react';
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
 * the collapse icon folds the conversation back to Home, or into its card.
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
              <IconButton label="Conversations" tone="glass" onClick={() => setDrawer(true)}>
                <ListBullets size={19} />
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
            ) : (
              <button
                type="button"
                disabled={!canRename}
                onClick={() => {
                  setDraft(thread?.title ?? '');
                  setEditing(true);
                }}
                className="glass mx-auto inline-flex max-w-full items-center gap-2 rounded-full px-4 py-1.5 enabled:hover:bg-glass-strong"
                aria-label={canRename ? `Rename ${title}` : title}
              >
                {thread?.kind === 'side' ? <GitBranch size={14} className="shrink-0 text-ink-3" /> : null}
                <h1 className="truncate font-serif text-[18px] leading-7 text-ink" data-testid="thread-title">
                  {title}
                </h1>
              </button>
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
                className="mx-auto -mb-1.5 block max-w-full truncate py-1.5 text-[12px] text-ink-3 hover:text-ink-2 sm:max-w-sm"
              >
                Branched from “{quoteText(parent).slice(0, 90)}”
              </button>
            ) : null}
          </div>
          <div className="flex flex-1 basis-0 items-center justify-end gap-1.5">
            <IconButton label="Search conversations" tone="glass" onClick={() => setSearch(true)}>
              <MagnifyingGlass size={19} />
            </IconButton>
            <IconButton
              label={thread?.kind === 'card' ? 'Minimize to its card' : 'Minimize'}
              tone="glass"
              data-testid="convo-minimize"
              onClick={() => void navigate(minimizeTarget(thread))}
            >
              <CornersIn size={19} />
            </IconButton>
          </div>
        </div>
      </div>
    </header>
  );
}
