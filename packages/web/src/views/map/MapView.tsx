import type { MapItem, MapView as MapViewName } from '@opentruffle/shared';
import { ArrowClockwise, MagnifyingGlass, Plus } from '@phosphor-icons/react';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { Component, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, IconButton } from '../../components/ui/Button';
import { OrbMark } from '../../components/ui/OrbMark';
import { Spinner } from '../../components/ui/Spinner';
import { useUiStore } from '../../lib/stores';
import { errorMessage } from '../../lib/toast';
import { BottomBarFrame } from '../../shell/BottomBar';
import { AnswerSheet } from './AnswerSheet';
import { Breadcrumb } from './Breadcrumb';
import { ClusterLabels } from './ClusterLabels';
import { Constellation } from './Constellation';
import { CreatePanel } from './CreatePanel';
import { moodboardAsItem, moodboardIdOf, useMoodboard } from './create';
import { useClusterItems, useMapIndex, useMapItems, useMapLiveUpdates, useRecency } from './data';
import { type DisplayState, subtreeIds } from './graph';
import { ItemPeek } from './ItemPeek';
import { MapAskBar } from './MapAskBar';
import { clusterPath, isLeaf, type MapIndex } from './model';
import { SearchPanel } from './SearchPanel';
import { SigmaCanvas } from './SigmaCanvas';
import { type MapIntent, type MapSearch, mapIntent, mapSearchFor } from './search';
import type { Insets } from './sigma-camera';
import { activeHighlight, useMapUi } from './store';
import { TimeToggle } from './TimeToggle';
import { useMapAsk } from './useMapAsk';
import { supportsWebGL2 } from './webgl';

/** Height kept free above the map content for the breadcrumb row. */
const TOP_INSET = 72;
/** Height of the bottom bar (Ask capsule plus padding). */
const BOTTOM_BAR = 100;

const readAccent = (): string =>
  (typeof document !== 'undefined' && getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()) ||
  '#5546cc';

/** The accent colour from the theme tokens (follows light/dark). */
function useAccent(): string {
  const [accent, setAccent] = useState(readAccent);
  useEffect(() => {
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    const update = () => setAccent(readAccent());
    mq?.addEventListener('change', update);
    const obs = new MutationObserver(update);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => {
      mq?.removeEventListener('change', update);
      obs.disconnect();
    };
  }, []);
  return accent;
}

/** Height and horizontal safe-area overshoot of the top bar, tracked with a ResizeObserver. */
function useTopBarMetrics<T extends HTMLElement>(): [
  (el: T | null) => void,
  { height: number; left: number; right: number },
] {
  const [m, setM] = useState({ height: 0, left: 0, right: 0 });
  const obs = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: T | null) => {
    obs.current?.disconnect();
    obs.current = null;
    if (!el) {
      setM({ height: 0, left: 0, right: 0 });
      return;
    }
    const read = () => {
      const cs = getComputedStyle(el);
      const height = Math.round(el.getBoundingClientRect().height);
      const left = Math.max(0, Math.round((Number.parseFloat(cs.paddingLeft) || 0) - 12));
      const right = Math.max(0, Math.round((Number.parseFloat(cs.paddingRight) || 0) - 12));
      setM((cur) =>
        cur.height === height && cur.left === left && cur.right === right ? cur : { height, left, right },
      );
    };
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    obs.current = ro;
  }, []);
  return [ref, m];
}

/** Height of an element, tracked with a ResizeObserver. */
function useHeight<T extends HTMLElement>(): [(el: T | null) => void, number] {
  const [h, setH] = useState(0);
  const obs = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: T | null) => {
    obs.current?.disconnect();
    obs.current = null;
    if (!el) {
      setH(0);
      return;
    }
    const ro = new ResizeObserver(([entry]) => setH(Math.round(entry?.contentRect.height ?? 0)));
    ro.observe(el);
    obs.current = ro;
  }, []);
  return [ref, h];
}

class CanvasBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(err: unknown) {
    console.error('[map] canvas failed', err);
  }
  override render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

function CenterNote({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <div className="absolute inset-0 flex items-center justify-center px-6" data-testid={testId}>
      <div className="flex max-w-[420px] flex-col items-center gap-3 text-center">{children}</div>
    </div>
  );
}

function EmptyMap({ index, onAllTime }: { index: MapIndex; onAllTime: () => void }) {
  if (index.view === 'now') {
    return (
      <CenterNote testId="map-empty">
        <OrbMark size={44} />
        <h2 className="font-serif text-[26px] leading-tight text-ink">A quiet week.</h2>
        <p className="text-[15px] text-ink-2">Nothing new from the last 7 days yet.</p>
        <Button variant="quiet" onClick={onAllTime}>
          Show all time
        </Button>
      </CenterNote>
    );
  }
  return (
    <CenterNote testId="map-empty">
      <OrbMark size={44} />
      <h2 className="font-serif text-[26px] leading-tight text-ink">
        {index.builtAt === null ? 'Your map is still being drawn.' : 'Nothing on the map yet.'}
      </h2>
      <p className="text-[15px] text-ink-2">
        It fills in as I read your mail, chats, files and calendar, and redraws itself every few hours.
      </p>
    </CenterNote>
  );
}

function NoCanvas({ onSearch }: { onSearch: () => void }) {
  return (
    <CenterNote testId="map-no-webgl">
      <h2 className="font-serif text-[24px] leading-tight text-ink">This browser can’t draw the map.</h2>
      <p className="text-[15px] text-ink-2">It needs WebGL 2. Search and Ask still work.</p>
      <Button variant="quiet" icon={<MagnifyingGlass size={16} />} onClick={onSearch}>
        Search the map
      </Button>
    </CenterNote>
  );
}

/**
 * Map (§5.3): the knowledge map. Points coloured by top-level cluster, labels that open
 * clusters, a breadcrumb back out, the leaf constellation, All time / Now, Ask with highlights
 * and a cited answer, and global search.
 */
export function MapView() {
  const search = useSearch({ strict: false }) as MapSearch;
  const view: MapViewName = search.view ?? 'all';
  const navigate = useNavigate();
  const accent = useAccent();
  const [webgl] = useState(supportsWebGL2);

  const indexQ = useMapIndex(view);
  const index = indexQ.data && indexQ.data.view === view ? indexQ.data : undefined;
  const recency = useRecency(index);
  useMapLiveUpdates();

  // Leaving the Map drops its transient state.
  useEffect(() => () => useMapUi.getState().reset(), []);

  const focusId = index && search.c && index.clusters.has(search.c) ? search.c : null;
  const path = useMemo(() => (index ? clusterPath(index, focusId) : []), [index, focusId]);

  const go = useCallback(
    (id: string | null, o: { replace?: boolean } = {}) => {
      void navigate({ to: '/map', search: mapSearchFor(view, id), replace: o.replace ?? false });
    },
    [navigate, view],
  );

  // One-shot intents from links (`q`, `project`, `item`): applied once, then dropped from the URL
  // so Back and a reload don't replay them.
  const intentKey = useMemo(() => {
    const i = mapIntent(search);
    return i ? JSON.stringify(i) : null;
  }, [search]);
  const appliedIntent = useRef<string | null>(null);
  useEffect(() => {
    if (!intentKey) {
      appliedIntent.current = null;
      return;
    }
    if (appliedIntent.current === intentKey) return;
    appliedIntent.current = intentKey;
    const intent = JSON.parse(intentKey) as MapIntent;
    const s = useMapUi.getState();
    if (intent.kind === 'project') s.openCreate('project', { name: intent.name, query: intent.query });
    else if (intent.kind === 'item') s.openPeek(intent.id);
    else {
      s.setSearchOpen(true);
      s.setSearchQuery(intent.query);
    }
    void navigate({ to: '/map', search: mapSearchFor(view, search.c ?? null), replace: true });
  }, [intentKey, navigate, view, search.c]);

  const { ask, dismiss, busy } = useMapAsk({
    view,
    onFocus: (id) => {
      if (id !== focusId) go(id);
    },
  });

  const setView = useCallback(
    (v: MapViewName) => {
      // The live question, its highlights and any pending item flight belong to this view.
      dismiss();
      const s = useMapUi.getState();
      s.closePeek();
      if (s.browse) s.setSearchOpen(false);
      s.clearFly();
      void navigate({ to: '/map', search: mapSearchFor(v, null) });
    },
    [navigate, dismiss],
  );

  const peek = useMapUi((s) => s.peek);
  const answer = useMapUi((s) => s.answer);
  const askFocus = useMapUi((s) => s.askFocus);
  const askHighlight = useMapUi((s) => s.askHighlight);
  const searchOpen = useMapUi((s) => s.searchOpen);
  const searchHighlight = useMapUi((s) => s.searchHighlight);
  const create = useMapUi((s) => s.create);
  const projectHighlight = useMapUi((s) => s.projectHighlight);
  const highlight = useMemo(
    () => activeHighlight({ askHighlight, searchHighlight, searchOpen, projectHighlight }),
    [askHighlight, searchHighlight, searchOpen, projectHighlight],
  );

  // The constellation: a focused leaf cluster's items as cards.
  const constellationId = index && focusId && isLeaf(index, focusId) ? focusId : null;
  const clusterItemsQ = useClusterItems(constellationId);
  const loadMoreItems = clusterItemsQ.fetchNextPage;
  const moreItems = useMemo(
    () =>
      clusterItemsQ.hasNextPage
        ? { load: () => void loadMoreItems(), loading: clusterItemsQ.isFetchingNextPage }
        : null,
    [clusterItemsQ.hasNextPage, clusterItemsQ.isFetchingNextPage, loadMoreItems],
  );
  const constellationCluster = constellationId ? index?.clusters.get(constellationId) : undefined;

  // Peek details: known from a card or search result, otherwise fetched.
  const peekFetch = useMapItems(peek && !peek.item ? [peek.id] : []);
  // A new mood board peeks from its own record until the next redraw puts it on the map.
  const peekBoard = useMoodboard(peek && !peek.item ? moodboardIdOf(peek.id) : null);
  const peekItem = peek
    ? (peek.item ??
      peekFetch.data?.find((i) => i.id === peek.id) ??
      (peekBoard.data ? moodboardAsItem(peekBoard.data) : null))
    : null;

  const display = useMemo<DisplayState>(
    () => ({
      focus: index && focusId ? subtreeIds(index, focusId) : null,
      constellation: constellationId,
      highlight: new Set(highlight),
      selected: peek?.id ?? null,
      accent,
    }),
    [index, focusId, constellationId, highlight, peek?.id, accent],
  );

  const [topBarRef, topBar] = useTopBarMetrics<HTMLDivElement>();
  const [sheetRef, sheetHeight] = useHeight<HTMLDivElement>();
  // A notice above the bar (the install hint on an iPhone) takes room the same way a sheet does.
  const barNotice = useUiStore((s) => s.barNotice);
  const insets = useMemo<Insets>(
    () => ({
      top: Math.max(TOP_INSET, topBar.height + 12),
      bottom: BOTTOM_BAR + barNotice + (sheetHeight > 0 ? sheetHeight + 8 : 0),
      left: topBar.left,
      right: topBar.right,
    }),
    [topBar.height, topBar.left, topBar.right, sheetHeight, barNotice],
  );

  /** Zoom to an item: into its leaf cluster when it has one (the card shows up), else to the dot. */
  const locate = useCallback(
    (item: MapItem) => {
      const leaf = item.cluster_path?.split('/').filter(Boolean).pop();
      if (index && leaf && index.clusters.has(leaf)) {
        if (leaf !== focusId) go(leaf);
      } else if (item.x !== null && item.y !== null) {
        useMapUi.getState().flyTo({ kind: 'item', id: item.id, x: item.x, y: item.y });
      }
    },
    [index, focusId, go],
  );

  const onPick = useCallback(
    (item: MapItem) => {
      const s = useMapUi.getState();
      s.setSearchOpen(false);
      s.openPeek(item.id, item, s.searchQuery);
      locate(item);
    },
    [locate],
  );

  // Keyboard: "/" searches; Escape closes the topmost thing, then walks up the breadcrumb.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const typing = !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
      const s = useMapUi.getState();
      if (e.key === '/' && !typing && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        s.setSearchOpen(true);
        return;
      }
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      if (s.searchOpen) s.setSearchOpen(false);
      else if (s.create) s.closeCreate();
      else if (s.peek) s.closePeek();
      else if (s.answer) dismiss();
      else if (!typing && focusId) {
        const parent = path.length > 1 ? path[path.length - 2]!.id : null;
        go(parent);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dismiss, focusId, path, go]);

  const openSearch = () => useMapUi.getState().setSearchOpen(true);

  let body: ReactNode;
  if (!index) {
    body = indexQ.isError ? (
      <CenterNote testId="map-error">
        <h2 className="font-serif text-[24px] leading-tight text-ink">The map didn’t load.</h2>
        <p className="text-[15px] text-ink-2">{errorMessage(indexQ.error)}</p>
        <Button variant="quiet" icon={<ArrowClockwise size={16} />} onClick={() => void indexQ.refetch()}>
          Try again
        </Button>
      </CenterNote>
    ) : (
      <CenterNote testId="map-loading">
        <Spinner size={22} className="text-ink-3" />
        <p className="text-[14px] text-ink-3">Arranging your map</p>
      </CenterNote>
    );
  } else if (index.points.length === 0) {
    body = <EmptyMap index={index} onAllTime={() => setView('all')} />;
  } else if (!webgl) {
    body = <NoCanvas onSearch={openSearch} />;
  } else {
    body = (
      <CanvasBoundary fallback={<NoCanvas onSearch={openSearch} />}>
        <SigmaCanvas
          index={index}
          recency={recency}
          display={display}
          focusId={focusId}
          insets={insets}
          onFocus={(id, o) => go(id, o)}
          onPoint={(id) => useMapUi.getState().openPeek(id)}
          onStage={() => useMapUi.getState().closePeek()}
        >
          <ClusterLabels
            index={index}
            focusId={focusId}
            accentCluster={askFocus}
            insets={insets}
            onOpen={(id) => {
              useMapUi.getState().closePeek();
              go(id);
            }}
          />
          {constellationCluster ? (
            <Constellation
              key={constellationCluster.id}
              cluster={constellationCluster}
              items={clusterItemsQ.items}
              loading={clusterItemsQ.isLoading}
              more={moreItems}
              total={constellationCluster.size}
              insets={insets}
              selectedId={peek?.id ?? null}
              highlighted={display.highlight}
              onOpen={(item) => useMapUi.getState().openPeek(item.id, item)}
            />
          ) : null}
        </SigmaCanvas>
      </CanvasBoundary>
    );
  }

  return (
    <>
      <div
        className="fixed inset-0 overflow-hidden select-none"
        data-testid="map-view"
        data-view={view}
        data-focus={focusId ?? ''}
        data-epoch={index?.epoch ?? ''}
        data-highlight={highlight.length}
      >
        {body}

        <div
          ref={topBarRef}
          className="safe-top safe-x pointer-events-none absolute inset-x-0 top-0 z-20 flex items-start justify-between gap-2"
        >
          <div className="pointer-events-auto min-w-0">
            <Breadcrumb
              path={path}
              onGo={(id) => {
                const s = useMapUi.getState();
                s.closePeek();
                if (s.browse) s.setSearchOpen(false);
                go(id);
              }}
              onList={constellationCluster ? () => useMapUi.getState().browseItems() : null}
            />
          </div>
          <div className="pointer-events-auto flex shrink-0 items-center gap-2">
            <TimeToggle value={view} onChange={setView} />
            <IconButton
              label="Search the map"
              tone="glass"
              className="max-sm:hidden"
              onClick={openSearch}
              pressed={searchOpen}
            >
              <MagnifyingGlass size={18} weight="bold" />
            </IconButton>
            <IconButton
              label="Start a project or mood board"
              tone="glass"
              onClick={() => {
                const s = useMapUi.getState();
                if (s.create) s.closeCreate();
                else s.openCreate('project', { query: s.searchQuery });
              }}
              pressed={!!create}
              data-testid="map-create-open"
            >
              <Plus size={18} weight="bold" />
            </IconButton>
          </div>
        </div>

        {/* Replace the outgoing panel immediately. An exiting panel otherwise keeps its
            height, pushing the next one off screen and leaving stale buttons in the tab order. */}
        <div
          className="pointer-events-none absolute right-[max(12px,env(safe-area-inset-right))] left-[max(12px,env(safe-area-inset-left))] z-20 flex flex-col items-end sm:left-auto [&>*]:bg-canvas [&>*]:bg-[linear-gradient(var(--glass-strong),var(--glass-strong))] [&>*]:backdrop-filter-none"
          style={{
            top: 'calc(max(10px, env(safe-area-inset-top)) + 52px)',
            bottom: `calc(${insets.bottom + 8}px + var(--keyboard-inset, 0px))`,
          }}
        >
          {searchOpen ? (
            <SearchPanel
              key="search"
              view={view}
              onPick={onPick}
              cluster={
                constellationCluster
                  ? {
                      label: constellationCluster.label,
                      items: clusterItemsQ.items,
                      loading: clusterItemsQ.isLoading,
                      error: clusterItemsQ.error,
                      more: moreItems,
                    }
                  : null
              }
            />
          ) : null}
          {create && !searchOpen ? (
            <CreatePanel
              key="create"
              state={create}
              onShowBoard={(board) => useMapUi.getState().openPeek(board.item_id)}
            />
          ) : null}
          {peek && !searchOpen && !create ? (
            <ItemPeek
              key={`peek:${peek.id}`}
              item={peekItem}
              loading={peekFetch.isLoading || peekBoard.isLoading}
              error={peekFetch.isError ? errorMessage(peekFetch.error) : null}
              onClose={() => useMapUi.getState().closePeek()}
              onBack={peek.query !== undefined ? () => useMapUi.getState().browseItems(peek.query, peek.id) : null}
              onAsk={(item) => useMapUi.getState().draftAsk(`What do you know about “${item.title}”?`)}
              onLocate={webgl ? locate : null}
            />
          ) : null}
        </div>
      </div>

      <BottomBarFrame
        above={
          answer ? (
            // In short viewports the answer and a panel can otherwise leave no room for
            // even one result above the keyboard. Keep the answer mounted while browsing.
            <div
              ref={sheetRef}
              className={
                searchOpen || create || peek
                  ? '[[data-keyboard-open]_&]:hidden [@media(max-height:680px)]:hidden'
                  : undefined
              }
            >
              <AnswerSheet answer={answer} matches={askHighlight.length} onClose={dismiss} />
            </div>
          ) : null
        }
      >
        <MapAskBar onAsk={(q) => void ask(q)} busy={busy} />
      </BottomBarFrame>
    </>
  );
}
