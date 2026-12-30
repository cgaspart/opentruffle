import type { SearchHit } from '@opentruffle/shared';
import { MagnifyingGlass, X, XCircle } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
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
  const term = q.trim();
  const query = useDebounced(term, 180);
  const thread = scope === 'thread' && viewing !== null ? viewing : null;

  const { data, isFetching, isError } = useQuery({
    queryKey: qk.search(query, thread),
    enabled: open && query.length > 0 && query === term,
    queryFn: async ({ signal }) =>
      (
        await api.call('GET /search', {
          query: { q: query, limit: 30, ...(thread !== null ? { thread } : {}) },
          signal,
        })
      ).hits,
    staleTime: 10_000,
  });
  // Neither Enter nor a tap should open a result for the previous term or scope.
  const hits: SearchHit[] = term && term === query ? (data ?? []) : [];
  const busy = !!term && (term !== query || isFetching);

  // It is a modal dialog: Tab stays inside it and focus goes back to where it was on close.
  const onModalKey = useModalFocus(open, panelRef, () => setOpen(false), true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new search starts at the top even when results are cached
  useEffect(() => {
    setActive(0);
    panelRef.current?.querySelector('[role="listbox"]')?.scrollTo(0, 0);
  }, [open, term, thread]);

  const choose = (h: SearchHit) => {
    setOpen(false);
    void navigate({ to: '/convo/$threadId', params: { threadId: String(h.thread_id) }, search: { node: h.node_id } });
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
    } else if (hits.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      const next = Math.max(0, Math.min(hits.length - 1, active + (e.key === 'ArrowDown' ? 1 : -1)));
      setActive(next);
      document.getElementById(`${listId}-${hits[next]!.node_id}`)?.scrollIntoView({ block: 'nearest' });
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
            onKeyDown={onModalKey}
          >
            <div className="flex items-center gap-1 border-b border-line py-2 pr-13 pl-4">
              {busy ? (
                <Spinner size={18} className="text-ink-3" />
              ) : (
                <MagnifyingGlass size={18} className="text-ink-3" />
              )}
              <input
                ref={inputRef}
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={onKeyDown}
                placeholder="Search messages"
                enterKeyHint="search"
                autoComplete="off"
                aria-label="Search"
                role="combobox"
                aria-expanded={hits.length > 0}
                aria-controls={listId}
                aria-activedescendant={hits[active] ? `${listId}-${hits[active].node_id}` : undefined}
                className="h-11 min-w-0 flex-1 bg-transparent pl-1 text-[17px] text-ink outline-none placeholder:text-ink-3"
              />
              {q ? (
                <IconButton
                  label="Clear search"
                  onClick={() => {
                    setQ('');
                    inputRef.current?.focus();
                  }}
                >
                  <XCircle size={19} weight="fill" />
                </IconButton>
              ) : null}
            </div>
            {viewing !== null ? (
              <div className="flex gap-1 px-2 pt-1.5" role="radiogroup" aria-label="Search scope">
                {(
                  [
                    ['all', 'All conversations'],
                    ['thread', 'This conversation'],
                  ] as const
                ).map(([v, label]) => (
                  <label key={v} className="flex cursor-pointer items-center [@media(pointer:coarse)]:min-h-11">
                    <input
                      type="radio"
                      name="search-scope"
                      value={v}
                      checked={scope === v}
                      onChange={() => setScope(v)}
                      className="peer sr-only"
                    />
                    <span
                      className={cx(
                        'rounded-full px-2.5 py-1.5 text-center text-[13px] font-medium transition-colors peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent',
                        scope === v ? 'bg-ink text-canvas' : 'text-ink-2 hover:bg-accent-soft',
                      )}
                    >
                      {label}
                    </span>
                  </label>
                ))}
              </div>
            ) : null}
            <div
              id={listId}
              role="listbox"
              aria-label="Results"
              aria-busy={busy}
              className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2"
            >
              {hits.map((h, i) => (
                // biome-ignore lint/a11y/useFocusableInteractive: focus stays on the input (aria-activedescendant)
                <div
                  key={h.node_id}
                  id={`${listId}-${h.node_id}`}
                  role="option"
                  aria-selected={i === active}
                  onMouseMove={() => setActive(i)}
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
                    className="mt-1 line-clamp-3 font-serif text-[16px] leading-snug wrap-anywhere text-ink"
                    // biome-ignore lint/security/noDangerouslySetInnerHtml: only <mark> survives sanitizeSnippet
                    dangerouslySetInnerHTML={{ __html: sanitizeSnippet(h.snippet) }}
                  />
                </div>
              ))}
            </div>
            {hits.length === 0 ? (
              <p
                role="status"
                className="overflow-y-auto px-4 pt-3 pb-7 text-center text-[14px] wrap-anywhere text-ink-2"
              >
                {!term
                  ? 'Search for a word or phrase you remember.'
                  : busy
                    ? 'Searching…'
                    : isError
                      ? 'Search is unavailable right now.'
                      : `Nothing matches “${term}”.`}
              </p>
            ) : null}
            <div className="absolute top-2.5 right-2">
              <IconButton label="Close search" onClick={() => setOpen(false)}>
                <X size={17} />
              </IconButton>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
