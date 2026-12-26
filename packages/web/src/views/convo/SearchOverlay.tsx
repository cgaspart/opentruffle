import type { SearchHit } from '@opentruffle/shared';
import { MagnifyingGlass, X } from '@phosphor-icons/react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { IconButton } from '../../components/ui/Button';
import { cx } from '../../components/ui/cx';
import { useModalFocus } from '../../components/ui/Overlay';
import { Spinner } from '../../components/ui/Spinner';
import { api } from '../../lib/api';
import { useThreads } from '../../lib/convo';
import { threadTitle } from '../../lib/convo-cache';
import { sanitizeSnippet } from '../../lib/markdown';
import { qk } from '../../lib/query';
import { useUiStore } from '../../lib/stores';
import { formatRelative } from '../../lib/time';

function useDebounced<T>(v: T, ms: number): T {
  const [d, setD] = useState(v);
  useEffect(() => {
    const t = setTimeout(() => setD(v), ms);
    return () => clearTimeout(t);
  }, [v, ms]);
  return d;
}

/** Convo search with highlighted matches (§1.2 C13); Enter or click jumps to the message. */
export function SearchOverlay() {
  const open = useUiStore((s) => s.searchOpen);
  const setOpen = useUiStore((s) => s.setSearch);
  const viewing = useUiStore((s) => s.viewingThreadId);
  const [q, setQ] = useState('');
  const [scope, setScope] = useState<'all' | 'thread'>('all');
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const navigate = useNavigate();
  const { data: threads } = useThreads();
  const query = useDebounced(q.trim(), 180);
  const thread = scope === 'thread' && viewing !== null ? viewing : null;

  const { data, isFetching, isError } = useQuery({
    queryKey: qk.search(query, thread),
    enabled: open && query.length > 0,
    queryFn: async ({ signal }) =>
      (
        await api.call('GET /search', {
          query: { q: query, limit: 30, ...(thread !== null ? { thread } : {}) },
          signal,
        })
      ).hits,
    placeholderData: keepPreviousData,
    staleTime: 10_000,
  });
  const hits: SearchHit[] = query ? (data ?? []) : [];

  // It is a modal dialog: Tab stays inside it and focus goes back to where it was on close.
  const onModalKey = useModalFocus(open, panelRef, () => setOpen(false), true);
  useEffect(() => {
    if (open) {
      setActive(0);
      const t = setTimeout(() => inputRef.current?.focus(), 40);
      return () => clearTimeout(t);
    }
  }, [open]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new query or scope resets the highlighted hit
  useEffect(() => setActive(0), [query, scope]);

  const choose = (h: SearchHit) => {
    setOpen(false);
    void navigate({ to: '/convo/$threadId', params: { threadId: String(h.thread_id) }, search: { node: h.node_id } });
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((a) => Math.min(hits.length - 1, a + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => Math.max(0, a - 1));
    } else if (e.key === 'Enter' && hits[active]) {
      e.preventDefault();
      choose(hits[active]);
    }
  };

  const titleOf = (h: SearchHit) => {
    const t = threads?.find((x) => x.id === h.thread_id);
    return t ? threadTitle(t) : (h.thread_title ?? 'Conversation');
  };

  return createPortal(
    <AnimatePresence>
      {open && (
        <div className="safe-x fixed inset-x-0 top-0 bottom-[var(--keyboard-inset,0px)] z-50 flex justify-center pt-[max(12px,env(safe-area-inset-top))] pb-[max(12px,env(safe-area-inset-bottom))] sm:pt-[min(12dvh,5rem)] [@media(max-height:680px)]:pt-[max(12px,env(safe-area-inset-top))]">
          <motion.div
            className="absolute inset-0 bg-[var(--veil)] backdrop-blur-[3px]"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setOpen(false)}
          />
          <motion.div
            ref={panelRef}
            role="dialog"
            aria-modal="true"
            aria-label="Search conversations"
            initial={{ opacity: 0, y: -12, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -8, scale: 0.98 }}
            transition={{ type: 'spring', stiffness: 460, damping: 36 }}
            className="glass-strong relative flex max-h-[min(640px,100%)] w-full max-w-[640px] flex-col self-start overflow-hidden rounded-[28px]"
            // The search's own keys first (Escape included), then the modal's, which keeps the key
            // from the page beneath.
            onKeyDown={(e) => {
              onKeyDown(e);
              onModalKey(e);
            }}
          >
            <div className="flex items-center gap-2 border-b border-line p-2 pl-4">
              {isFetching ? (
                <Spinner size={18} className="text-ink-3" />
              ) : (
                <MagnifyingGlass size={18} className="text-ink-3" />
              )}
              <input
                ref={inputRef}
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Search everything you have said"
                aria-label="Search"
                role="combobox"
                aria-expanded={hits.length > 0}
                aria-controls={listId}
                aria-activedescendant={hits[active] ? `${listId}-${hits[active].node_id}` : undefined}
                className="h-11 min-w-0 flex-1 bg-transparent text-[17px] text-ink outline-none placeholder:text-ink-3"
              />
              <IconButton label="Close search" onClick={() => setOpen(false)}>
                <X size={17} />
              </IconButton>
            </div>
            {viewing !== null ? (
              <div className="flex gap-1 px-3 pt-2" role="radiogroup" aria-label="Search scope">
                {(
                  [
                    ['all', 'All conversations'],
                    ['thread', 'This conversation'],
                  ] as const
                ).map(([v, label]) => (
                  // biome-ignore lint/a11y/useSemanticElements: a segmented control styled as pills
                  <button
                    key={v}
                    type="button"
                    role="radio"
                    aria-checked={scope === v}
                    onClick={() => setScope(v)}
                    className={cx(
                      'rounded-full px-3 py-1 text-[13px] font-medium transition-colors',
                      scope === v ? 'bg-ink text-canvas' : 'text-ink-2 hover:bg-accent-soft',
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>
            ) : null}
            {/* biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: ARIA 1.2 combobox pattern; the input owns focus */}
            <ul id={listId} role="listbox" aria-label="Results" className="min-h-0 flex-1 overflow-y-auto p-2">
              {hits.map((h, i) => (
                // biome-ignore lint/a11y/useFocusableInteractive: focus stays on the input (aria-activedescendant)
                <li
                  key={h.node_id}
                  id={`${listId}-${h.node_id}`}
                  // biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: options of the combobox listbox; keys are handled on the input
                  role="option"
                  aria-selected={i === active}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => choose(h)}
                  onKeyDown={() => {}}
                  data-testid="search-hit"
                  className={cx('cursor-pointer rounded-[18px] px-3.5 py-3', i === active && 'bg-accent-soft')}
                >
                  <div className="flex items-center gap-2 text-[12px] text-ink-3">
                    <span className="truncate font-medium text-ink-2">{titleOf(h)}</span>
                    <span>{h.role === 'user' ? 'You' : 'Assistant'}</span>
                    <span className="ml-auto shrink-0">{formatRelative(h.created_at)}</span>
                  </div>
                  <p
                    className="mt-1 line-clamp-3 font-serif text-[15.5px] leading-snug text-ink"
                    // biome-ignore lint/security/noDangerouslySetInnerHtml: only <mark> survives sanitizeSnippet
                    dangerouslySetInnerHTML={{ __html: sanitizeSnippet(h.snippet) }}
                  />
                </li>
              ))}
              {query && !isFetching && hits.length === 0 ? (
                <li className="px-4 py-8 text-center text-[14px] text-ink-3">
                  {isError ? 'Search is unavailable right now.' : `Nothing matches “${query}”.`}
                </li>
              ) : null}
              {!query ? (
                <li className="px-4 py-8 text-center text-[14px] text-ink-3">
                  Find a message by a word you remember. Matches are highlighted.
                </li>
              ) : null}
            </ul>
          </motion.div>
        </div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
