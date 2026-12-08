import type { Memory } from '@opentruffle/shared';
import {
  CaretDown,
  ClockCounterClockwise,
  Hash,
  MagnifyingGlass,
  PencilSimple,
  Plus,
  Trash,
  X,
} from '@phosphor-icons/react';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useState } from 'react';
import { Button } from '../../../components/ui/Button';
import { cx } from '../../../components/ui/cx';
import { api } from '../../../lib/api';
import { formatRelative } from '../../../lib/time';
import { errorMessage, toast } from '../../../lib/toast';
import { sk } from '../data';
import { Badge, ConfirmDialog, EmptyState, ErrorNote, inputClass, Switch, type Tone, useDialogState } from '../ui';
import {
  buildChains,
  formatDate,
  formatValidity,
  fromDateInput,
  isRetraction,
  type MemoryChain,
  memoryState,
  parseMemoryQuery,
  snapshotAt,
  toDateInput,
} from './history';
import { KIND_LABEL, MemoryEditor } from './MemoryEditor';
import { TagChip, TagCombo, useDebounced } from './TagInput';

const PAGE = 50;
/**
 * "True on <date>" asks core for that instant (`GET /memory/items?as_of=`). An older core ignores
 * `as_of` (the response then has no `as_of` echo) and sends every version instead; the snapshot
 * is then worked out here, and that view pulls in the remaining pages by itself, up to this many,
 * before handing over to "Load more".
 */
const AS_OF_MAX_PAGES = 40;
/** "True on <date>": the end of that local day. */
const endOfDay = (dayStart: number) => dayStart + 86_399_999;

const TRUST_LABEL = { user: 'You said', agent: 'Learned', external: 'From an app' } as const;
const TRUST_TONE: Record<keyof typeof TRUST_LABEL, Tone> = { user: 'accent', agent: 'muted', external: 'warn' };

function useMemoryPages(q: string, tag: string | null, history: boolean, asOf: number | null) {
  return useInfiniteQuery({
    queryKey: sk.memoryItems(q, tag, history, asOf),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      api.call('GET /memory/items', {
        query: {
          ...(q ? { q } : {}),
          ...(tag ? { tag } : {}),
          // `include_retired` too: an older core ignores `as_of` and must send every version.
          ...(history ? { include_retired: true } : {}),
          ...(asOf !== null ? { as_of: asOf } : {}),
          ...(pageParam ? { cursor: pageParam } : {}),
          limit: PAGE,
        },
        signal,
      }),
    getNextPageParam: (last) => last.next_cursor,
    placeholderData: (prev) => prev,
  });
}

function VersionLine({ m }: { m: Memory }) {
  const validity = formatValidity(m);
  const retracted = isRetraction(m);
  return (
    <li className="flex flex-col gap-0.5 border-l-2 border-line-strong py-1.5 pl-3" data-testid="memory-version">
      <p className={cx('text-[14px]', retracted ? 'text-ink-3 line-through decoration-ink-3/60' : 'text-ink-2')}>
        {m.text}
      </p>
      <p className="text-[12px] text-ink-3">
        {retracted ? 'Corrected' : 'Replaced'} {m.retired_at ? formatRelative(m.retired_at) : ''}
        {validity && !retracted ? ` · held ${validity}` : ''} · recorded {formatDate(m.created_at)}
        {m.retire_reason && m.retire_reason !== 'corrected' && m.retire_reason !== 'superseded'
          ? ` · ${m.retire_reason}`
          : ''}
      </p>
    </li>
  );
}

function MemoryCard({
  chain,
  shown,
  history,
  onEdit,
  onDelete,
  onTag,
}: {
  chain: MemoryChain;
  /** The version to display (the head, or the one true at the "as of" date). */
  shown: Memory;
  history: boolean;
  onEdit: (m: Memory) => void;
  onDelete: (m: Memory) => void;
  onTag: (t: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const m = shown;
  const state = memoryState(chain.head);
  const validity = formatValidity(m);
  // Versions run newest first; only the ones before the shown version are its history (in the
  // "true on" view the shown version may itself be old, and later ones are not its past).
  const at = chain.versions.findIndex((v) => v.id === m.id);
  const older = at === -1 ? chain.versions.filter((v) => v.id !== m.id) : chain.versions.slice(at + 1);
  return (
    <li
      className="glass rounded-[20px] px-4 py-3"
      data-testid="memory-item"
      data-memory-id={chain.head.id}
      aria-label={m.text}
    >
      <p className={cx('text-[15.5px] leading-snug', state === 'current' ? 'text-ink' : 'text-ink-2')}>{m.text}</p>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {m.kind ? <Badge>{KIND_LABEL[m.kind]}</Badge> : null}
        {m.trust ? <Badge tone={TRUST_TONE[m.trust]}>{TRUST_LABEL[m.trust]}</Badge> : null}
        {state === 'retired' ? (
          <Badge tone="stop">Retired{chain.head.retire_reason ? `: ${chain.head.retire_reason}` : ''}</Badge>
        ) : null}
        {state === 'ended' ? <Badge tone="muted">No longer true</Badge> : null}
        {m.id !== chain.head.id || m.superseded_by !== null ? <Badge tone="warn">Older version</Badge> : null}
        {m.tags.map((t) => (
          <TagChip key={t} tag={t} onClick={() => onTag(t)} />
        ))}
      </div>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <p className="text-[12.5px] text-ink-3">
          {validity ? `${validity} · ` : ''}
          {m.created_by === 'user' ? 'Added by you' : m.created_by === 'app' ? 'From an app' : 'Learned'}{' '}
          {formatRelative(m.created_at)}
        </p>
        <div className="flex flex-wrap gap-1">
          {history && older.length > 0 ? (
            <Button
              size="sm"
              variant="ghost"
              aria-expanded={expanded}
              icon={<CaretDown size={13} className={cx('transition-transform', expanded && 'rotate-180')} />}
              onClick={() => setExpanded((x) => !x)}
            >
              {older.length} earlier {older.length === 1 ? 'version' : 'versions'}
            </Button>
          ) : null}
          {state !== 'retired' && chain.head.superseded_by === null ? (
            <Button size="sm" variant="ghost" icon={<PencilSimple size={14} />} onClick={() => onEdit(chain.head)}>
              Edit
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" icon={<Trash size={14} />} onClick={() => onDelete(chain.head)}>
            Forget
          </Button>
        </div>
      </div>
      {expanded ? (
        <ol className="mt-2 flex flex-col gap-1" aria-label="Earlier versions">
          {older.map((v) => (
            <VersionLine key={v.id} m={v} />
          ))}
        </ol>
      ) : null}
    </li>
  );
}

/** Memories with search, tag filter and autocomplete, and the bi-temporal history view. */
export function MemoriesTab() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as { new?: number };
  const [input, setInput] = useState('');
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const [history, setHistory] = useState(false);
  const [asOf, setAsOf] = useState('');
  const [editing, setEditing] = useState<{ memory: Memory | null } | null>(null);
  const [forgetting, askForget, closeForget] = useDialogState<Memory>();
  const asOfId = useId();
  const historyId = useId();

  // `?new=1` (the PWA's "New memory" shortcut) opens the editor once.
  useEffect(() => {
    if (search.new) {
      setEditing({ memory: null });
      void navigate({ to: '.', search: (s: Record<string, unknown>) => ({ ...s, new: undefined }), replace: true });
    }
  }, [search.new, navigate]);

  const parsed = parseMemoryQuery(input);
  const q = useDebounced(parsed.q.trim(), 250);
  const tag = tagFilter ?? parsed.tag;
  const asOfTs = history ? fromDateInput(asOf) : null;
  const asOfMode = typeof asOfTs === 'number';
  const asOfEnd = asOfMode ? endOfDay(asOfTs) : null;
  const pages = useMemoryPages(q, tag, history, asOfEnd);
  /** Core filtered the pages to `as_of` itself (it echoes the instant); older cores do not. */
  const serverAsOf = asOfEnd !== null && !pages.isPlaceholderData && pages.data?.pages[0]?.as_of === asOfEnd;
  const items = useMemo(() => pages.data?.pages.flatMap((p) => p.items) ?? [], [pages.data]);
  const chains = useMemo(
    () => (history && !serverAsOf ? buildChains(items) : items.map((m): MemoryChain => ({ head: m, versions: [m] }))),
    [items, history, serverAsOf],
  );
  const loadedPages = pages.data?.pages.length ?? 0;
  const autoLoading =
    asOfMode &&
    !serverAsOf &&
    pages.hasNextPage &&
    !pages.isError &&
    !pages.isPlaceholderData &&
    loadedPages < AS_OF_MAX_PAGES;
  const { fetchNextPage, isFetching } = pages;
  // biome-ignore lint/correctness/useExhaustiveDependencies: loadedPages re-arms the loop after each page lands
  useEffect(() => {
    if (autoLoading && !isFetching) void fetchNextPage();
  }, [autoLoading, isFetching, fetchNextPage, loadedPages]);
  /** Older versions may still be on pages not loaded yet, so the snapshot may be incomplete. */
  const partial = asOfMode && pages.hasNextPage;
  const initialTags = useMemo(() => (tag ? [tag] : undefined), [tag]);
  const visible = useMemo(() => {
    // Core's `as_of` pages already hold exactly what was true then: one version per statement.
    if (asOfEnd !== null && !serverAsOf) {
      return snapshotAt(chains, asOfEnd).map(({ chain, version }) => ({ chain, shown: version }));
    }
    return chains.map((chain) => ({ chain, shown: chain.head }));
  }, [chains, asOfEnd, serverAsOf]);

  const forget = useMutation({
    mutationFn: (id: string) => api.call('DELETE /memory/items/:id', { params: { id } }),
    onSuccess: () => {
      closeForget();
      toast.success('Forgotten');
      void qc.invalidateQueries({ queryKey: sk.memoryItemsAll });
      void qc.invalidateQueries({ queryKey: sk.memoryTags });
    },
    onError: (e) => toast.error('Not forgotten', { body: errorMessage(e) }),
  });

  return (
    <div data-testid="memories-tab">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="glass flex min-w-0 flex-1 basis-[18rem] items-center gap-2 rounded-full pr-1 pl-4">
          <MagnifyingGlass size={17} className="shrink-0 text-ink-3" />
          <input
            type="search"
            aria-label="Search memories"
            placeholder="Search, or #tag"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            className="h-11 min-w-0 flex-1 bg-transparent text-[15px] text-ink outline-none placeholder:text-ink-3"
          />
        </div>
        <Button variant="primary" icon={<Plus size={15} />} onClick={() => setEditing({ memory: null })}>
          New memory
        </Button>
      </div>
      <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex items-center gap-2">
          <Hash size={15} className="text-ink-3" />
          {tag ? (
            <span className="inline-flex h-8 items-center gap-1 rounded-full bg-accent text-accent-ink pr-1 pl-3 text-[13.5px]">
              #{tag}
              <button
                type="button"
                aria-label="Clear tag filter"
                onClick={() => {
                  setTagFilter(null);
                  if (parsed.tag) setInput(parsed.q);
                }}
                className="inline-flex size-6 items-center justify-center rounded-full hover:bg-white/20"
              >
                <X size={12} weight="bold" />
              </button>
            </span>
          ) : (
            <TagCombo
              label="Filter by tag"
              placeholder="Filter by tag"
              exclude={[]}
              onPick={(t) => setTagFilter(t)}
              className="w-44"
            />
          )}
        </div>
        <label htmlFor={historyId} className="flex items-center gap-2 text-[14px] text-ink-2">
          <Switch id={historyId} checked={history} onChange={setHistory} label="Show history" />
          <ClockCounterClockwise size={16} /> History
        </label>
        {history ? (
          <div className="flex items-center gap-2">
            <label htmlFor={asOfId} className="text-[14px] text-ink-2">
              True on
            </label>
            <input
              id={asOfId}
              type="date"
              value={asOf}
              max={toDateInput(Date.now())}
              onChange={(e) => setAsOf(e.target.value)}
              className={inputClass('h-9 w-[10.5rem] text-[14px]')}
            />
            {asOf ? (
              <Button size="sm" variant="ghost" onClick={() => setAsOf('')}>
                Any time
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      {pages.isError && !pages.data ? (
        <ErrorNote error={pages.error} onRetry={() => void pages.refetch()} />
      ) : pages.isPending ? (
        <p className="py-6 text-[14px] text-ink-3" role="status">
          Loading memories…
        </p>
      ) : autoLoading && visible.length === 0 ? (
        <p className="py-6 text-[14px] text-ink-3" role="status">
          Looking through every version…
        </p>
      ) : visible.length === 0 ? (
        <EmptyState
          title={
            partial
              ? 'Nothing true then among the memories loaded so far.'
              : q || tag
                ? 'No memories match.'
                : asOfMode
                  ? 'Nothing it knew was true then.'
                  : 'No memories yet.'
          }
          body={
            partial
              ? 'Older versions may be further back. Load more to keep looking.'
              : q || tag
                ? 'Try fewer words or another tag.'
                : 'It learns from your conversations and connected apps. You can also add one yourself.'
          }
        />
      ) : (
        <>
          {typeof asOfTs === 'number' ? (
            <p className="mb-2 text-[13.5px] text-ink-3" data-testid="as-of-count" aria-live="polite">
              What it held true on {formatDate(asOfTs)}: {partial ? 'at least ' : ''}
              {visible.length} {visible.length === 1 ? 'memory' : 'memories'}
              {partial
                ? autoLoading
                  ? ' so far (still looking through older versions…)'
                  : ' in what is loaded (there is more)'
                : ''}
              .
            </p>
          ) : null}
          <ul className="flex flex-col gap-2.5" aria-label="Memories">
            {visible.map(({ chain, shown }) => (
              <MemoryCard
                key={chain.head.id}
                chain={chain}
                shown={shown}
                history={history}
                onEdit={(m) => setEditing({ memory: m })}
                onDelete={askForget}
                onTag={(t) => setTagFilter(t)}
              />
            ))}
          </ul>
        </>
      )}
      {pages.data && pages.hasNextPage && !autoLoading ? (
        <div className="mt-4 flex flex-col items-center gap-2">
          {pages.isFetchNextPageError ? <ErrorNote error={pages.error} /> : null}
          <Button loading={pages.isFetchingNextPage} onClick={() => void pages.fetchNextPage()}>
            Load more
          </Button>
        </div>
      ) : null}

      <MemoryEditor
        open={editing !== null}
        memory={editing?.memory ?? null}
        initialTags={initialTags}
        onClose={() => setEditing(null)}
      />
      <ConfirmDialog
        open={forgetting !== null}
        onClose={closeForget}
        title="Forget this memory?"
        body={
          <>
            <span className="mb-2 block text-ink">“{forgetting?.text}”</span>
            This removes it and all of its earlier versions. To record that something stopped being true, edit it
            instead.
          </>
        }
        confirmLabel="Forget"
        busy={forget.isPending}
        onConfirm={() => forgetting && forget.mutate(forgetting.id)}
      />
    </div>
  );
}
