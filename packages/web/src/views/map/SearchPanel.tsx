import type { MapItem, MapView } from '@opentruffle/shared';
import { MagnifyingGlass, X } from '@phosphor-icons/react';
import { useQueryClient } from '@tanstack/react-query';
import { motion, useReducedMotion } from 'motion/react';
import { useEffect, useRef, useState } from 'react';
import { Button, IconButton } from '../../components/ui/Button';
import { Spinner } from '../../components/ui/Spinner';
import { errorMessage } from '../../lib/toast';
import { primeItems, useMapSearch } from './data';
import { ItemIcon, itemDate, itemLabel } from './items';
import { previewLine, richKind } from './rich';
import { useMapUi } from './store';

/** Debounce for search-as-you-type. */
const DEBOUNCE_MS = 180;
const NONE: MapItem[] = [];

interface ClusterList {
  label: string;
  items: MapItem[];
  loading: boolean;
  error: unknown;
  more: { load: () => void; loading: boolean } | null;
}

/**
 * Global search inside the Map (§5.3, M7): matches across every item, best first. While the
 * panel shows results they are highlighted on the canvas; picking one zooms to it.
 * With an empty query the current topic's cards are also available as readable, tappable rows.
 */
export function SearchPanel({
  view,
  cluster,
  onPick,
}: {
  view: MapView;
  cluster: ClusterList | null;
  onPick: (item: MapItem) => void;
}) {
  const reduce = useReducedMotion();
  const qc = useQueryClient();
  const query = useMapUi((s) => s.searchQuery);
  const setQuery = useMapUi((s) => s.setSearchQuery);
  const setOpen = useMapUi((s) => s.setSearchOpen);
  const setHighlight = useMapUi((s) => s.setSearchHighlight);
  const browse = useMapUi((s) => s.browse);
  const [term, setTerm] = useState(query);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    const t = setTimeout(() => setTerm(query), DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [query]);
  // Don't let Enter or a tap open an old match during the debounce or the next request.
  const trimmed = query.trim();
  const pending = trimmed.length >= 2 && term.trim() !== trimmed;
  const results = useMapSearch(pending ? '' : trimmed, view);
  const matches = trimmed.length >= 2 && !pending ? (results.data ?? NONE) : NONE;
  const topic = !trimmed ? cluster : null;
  const items = topic?.items ?? matches;
  const loading = topic ? topic.loading : pending || results.isFetching;
  const error = topic ? topic.error : results.error;

  useEffect(() => {
    setHighlight(matches.map((i) => i.id));
    primeItems(qc, matches);
  }, [matches, setHighlight, qc]);

  // Returning from a preview restores the row, without raising the phone keyboard.
  const focused = useRef<typeof browse | undefined>(undefined);
  useEffect(() => {
    if (focused.current === browse) return;
    if (browse) {
      if (loading && !items.length) return;
      const i = items.findIndex((it) => it.id === browse.itemId);
      listRef.current?.querySelectorAll('button')[Math.max(0, i)]?.focus();
    } else {
      inputRef.current?.focus();
    }
    focused.current = browse;
  }, [browse, items, loading]);

  return (
    <motion.section
      initial={reduce ? { opacity: 0 } : { opacity: 0, y: -10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: reduce ? 0 : 0.16, ease: 'easeOut' }}
      className="glass-strong pointer-events-auto flex max-h-full w-full flex-col overflow-hidden rounded-[26px] sm:w-[380px]"
      aria-label="Search the map"
      data-testid="map-search"
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Escape') {
          e.stopPropagation();
          setOpen(false);
          return;
        }
        const input = e.target === inputRef.current;
        if (e.key === 'Enter' && input) {
          e.preventDefault();
          if (items[0]) onPick(items[0]);
          else setTerm(query);
        }
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        const rows = [...(listRef.current?.querySelectorAll('button') ?? [])];
        const current = rows.indexOf(e.target as HTMLButtonElement);
        if (!rows.length || (!input && current < 0)) return;
        e.preventDefault();
        const next = e.key === 'ArrowDown' ? current + 1 : input ? rows.length - 1 : current - 1;
        if (next < 0) inputRef.current?.focus();
        else rows[next]?.focus();
      }}
    >
      <div className="flex items-center gap-1 p-1.5">
        <MagnifyingGlass size={18} className="ml-2.5 shrink-0 text-ink-3" aria-hidden="true" />
        <label className="sr-only" htmlFor="map-search-input">
          Search everything on the map
        </label>
        <input
          ref={inputRef}
          id="map-search-input"
          data-testid="map-search-input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search everything"
          autoComplete="off"
          enterKeyHint="search"
          className="h-10 min-w-0 flex-1 bg-transparent px-1 text-[16px] text-ink outline-none placeholder:text-ink-3"
        />
        {loading ? <Spinner size={14} className="mr-1 text-ink-3" /> : null}
        <IconButton label="Close search" size="sm" onClick={() => setOpen(false)}>
          <X size={15} weight="bold" />
        </IconButton>
      </div>
      {topic || trimmed.length >= 2 ? (
        <div className="min-h-0 overflow-y-auto overscroll-contain border-t border-line p-1.5">
          {topic ? (
            <p className="truncate px-3 py-1.5 text-[13px] font-medium text-ink-2">
              {topic.label} · {items.length} {items.length === 1 ? 'item' : 'items'}
            </p>
          ) : null}
          {error ? (
            <p className="px-3 py-3 text-[14px] text-stop" role="alert">
              {errorMessage(error)}
            </p>
          ) : null}
          {items.length === 0 && !loading && !error ? (
            <p className="px-3 py-3 text-[14px] text-ink-3" role="status">
              {topic ? 'No items in this topic.' : `Nothing matches “${trimmed}”.`}
            </p>
          ) : null}
          <ul ref={listRef} aria-label="Results" data-testid="map-search-results">
            {items.map((it) => {
              const date = itemDate(it);
              return (
                <li key={it.id}>
                  <button
                    type="button"
                    onClick={() => onPick(it)}
                    className="flex w-full items-start gap-3 rounded-[16px] px-3 py-2.5 text-left transition-colors hover:bg-accent-soft focus-visible:bg-accent-soft"
                    data-testid="map-search-result"
                    data-item-id={it.id}
                  >
                    <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent">
                      <ItemIcon type={it.item_type} kind={richKind(it)} size={15} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="line-clamp-2 text-[14.5px] font-medium text-ink [overflow-wrap:anywhere]">
                        {it.title}
                      </span>
                      {previewLine(it) ? (
                        <span className="line-clamp-2 text-[13px] leading-snug text-ink-2">{previewLine(it)}</span>
                      ) : null}
                      <span className="mt-0.5 block text-[12px] text-ink-3">
                        {itemLabel(it)}
                        {date ? ` · ${date}` : ''}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          {topic?.more ? (
            <Button className="mt-2 w-full" loading={topic.more.loading} onClick={topic.more.load}>
              Show more
            </Button>
          ) : null}
        </div>
      ) : (
        <p className="border-t border-line px-4 py-3 text-[13px] text-ink-3">
          Type at least two letters. Matches light up on the map.
        </p>
      )}
    </motion.section>
  );
}
