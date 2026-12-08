import type { MapItem, MapView } from '@opentruffle/shared';
import { MagnifyingGlass, X } from '@phosphor-icons/react';
import { useQueryClient } from '@tanstack/react-query';
import { motion, useReducedMotion } from 'motion/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { IconButton } from '../../components/ui/Button';
import { Spinner } from '../../components/ui/Spinner';
import { errorMessage } from '../../lib/toast';
import { primeItems, useMapSearch } from './data';
import { ItemIcon, itemDate, itemLabel } from './items';
import { previewLine, richKind } from './rich';
import { useMapUi } from './store';

/** Debounce for search-as-you-type. */
const DEBOUNCE_MS = 180;
const NONE: MapItem[] = [];

/**
 * Global search inside the Map (§5.3, M7): matches across every item, best first. While the
 * panel shows results they are highlighted on the canvas; picking one zooms to it.
 */
export function SearchPanel({ view, onPick }: { view: MapView; onPick: (item: MapItem) => void }) {
  const reduce = useReducedMotion();
  const qc = useQueryClient();
  const query = useMapUi((s) => s.searchQuery);
  const setQuery = useMapUi((s) => s.setSearchQuery);
  const setOpen = useMapUi((s) => s.setSearchOpen);
  const setHighlight = useMapUi((s) => s.setSearchHighlight);
  const [term, setTerm] = useState(query);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const t = setTimeout(() => setTerm(query), DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [query]);
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const results = useMapSearch(term, view);
  const active = term.trim().length >= 2;
  const items = useMemo(() => (active ? (results.data ?? NONE) : NONE), [active, results.data]);

  useEffect(() => {
    setHighlight(items.map((i) => i.id));
    primeItems(qc, items);
  }, [items, setHighlight, qc]);

  return (
    <motion.section
      initial={reduce ? { opacity: 0 } : { opacity: 0, y: -10 }}
      animate={{ opacity: 1, y: 0 }}
      exit={reduce ? { opacity: 0 } : { opacity: 0, y: -8 }}
      transition={{ type: 'spring', stiffness: 420, damping: 36 }}
      className="glass-strong pointer-events-auto flex max-h-full w-full flex-col overflow-hidden rounded-[26px] sm:w-[380px]"
      aria-label="Search the map"
      data-testid="map-search"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          setOpen(false);
        }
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
        {results.isFetching ? <Spinner size={14} className="mr-1 text-ink-3" /> : null}
        <IconButton label="Close search" size="sm" onClick={() => setOpen(false)}>
          <X size={15} weight="bold" />
        </IconButton>
      </div>
      {term.trim().length >= 2 ? (
        <div className="min-h-0 overflow-y-auto border-t border-line p-1.5">
          {results.isError ? (
            <p className="px-3 py-3 text-[14px] text-stop" role="alert">
              {errorMessage(results.error)}
            </p>
          ) : items.length === 0 && !results.isFetching ? (
            <p className="px-3 py-3 text-[14px] text-ink-3">Nothing matches “{term.trim()}”.</p>
          ) : (
            <ul aria-label="Results" data-testid="map-search-results">
              {items.map((it) => {
                const date = itemDate(it);
                return (
                  <li key={it.id}>
                    <button
                      type="button"
                      onClick={() => onPick(it)}
                      className="flex w-full items-start gap-3 rounded-[16px] px-3 py-2.5 text-left transition-colors hover:bg-accent-soft"
                      data-testid="map-search-result"
                      data-item-id={it.id}
                    >
                      <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent">
                        <ItemIcon type={it.item_type} kind={richKind(it)} size={15} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[14.5px] font-medium text-ink">{it.title}</span>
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
          )}
        </div>
      ) : (
        <p className="border-t border-line px-4 py-3 text-[13px] text-ink-3">
          Type at least two letters. Matches light up on the map.
        </p>
      )}
    </motion.section>
  );
}
