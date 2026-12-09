import type { App, CatalogEntry, Connection, DataSource, GlobalPermission } from '@opentruffle/shared';
import { ArrowsClockwise, ArrowUp, Eraser, MagnifyingGlass, PencilSimple, Plus, Trash } from '@phosphor-icons/react';
import { type UseQueryResult, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { Button } from '../../../components/ui/Button';
import { TextField } from '../../../components/ui/Field';
import { Dialog } from '../../../components/ui/Overlay';
import { api, isApiError } from '../../../lib/api';
import { useBoxTimeZone } from '../../../lib/auth';
import { useEvent } from '../../../lib/events';
import { isLocalImageSrc } from '../../../lib/markdown';
import { qk } from '../../../lib/query';
import { errorMessage, toast } from '../../../lib/toast';
import { appLabel } from '../../home/format';
import { sk, useAirgap } from '../data';
import { type ReconnectRequest, reconnectRequest, withoutReconnect } from '../deep-link';
import { useDebounced } from '../memory/TagInput';
import { formatWhen } from '../schedules/spec';
import {
  AirgapNote,
  Badge,
  ConfirmDialog,
  EmptyState,
  inputClass,
  Loaded,
  Panel,
  SCROLL_DIALOG,
  SectionHeader,
  useDialogState,
} from '../ui';
import { ConnectionEditor } from './ConnectionEditor';
import { InstallFlow, useInstallStarter } from './InstallFlow';
import { airgapSourceVerdict, guessSourceKind, SOURCE_KIND_LABEL } from './install-model';
import { permissionSummary, STATUS_LABEL, sortConnections, statusTone } from './permissions';
import { isUnofficial, UNOFFICIAL_HINT } from './provenance';
import { UpdateDialog } from './UpdateDialog';

export function useApps() {
  return useQuery({
    queryKey: sk.apps,
    queryFn: ({ signal }) => api.call('GET /apps', { signal }).then((r) => r.apps),
  });
}

export function useConnections(appId: string) {
  return useQuery({
    queryKey: sk.connections(appId),
    queryFn: ({ signal }) =>
      api.call('GET /apps/:id/connections', { params: { id: appId }, signal }).then((r) => r.connections),
  });
}

/** What each app and connection brought in (removed ones too). Null on a box without the route. */
export function useDataSources() {
  return useQuery({
    queryKey: sk.dataSources,
    queryFn: ({ signal }) =>
      api
        .call('GET /apps/data', { signal })
        .then((r) => r.sources)
        .catch((e: unknown) => {
          if (isApiError(e, 404)) return null;
          throw e;
        }),
  });
}

export function useGlobalPermission() {
  return useQuery({
    queryKey: sk.globalPermission,
    queryFn: ({ signal }) => api.call('GET /permissions/global', { signal }),
  });
}

const LOCAL_ICON_ASSET_RE = /^\/icons\/[A-Za-z0-9._-]+\.(?:png|webp|jpg|jpeg|gif)$/i;
const RASTER_DATA_URI_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;

/**
 * Constrain app/catalog icon URLs: only same-origin attachment/icon assets, raster base64 data
 * URIs, or (when air-gap is off) `https://` URLs. Forbids `http://`, protocol-relative `//`,
 * `data:image/svg+xml`, and arbitrary same-origin paths.
 */
export function safeAppIconSrc(icon: string | undefined, airgap: boolean): string | null {
  const s = icon?.trim();
  if (!s) return null;
  if (isLocalImageSrc(s) || LOCAL_ICON_ASSET_RE.test(s) || RASTER_DATA_URI_RE.test(s)) return s;
  if (airgap) return null;
  if (/^https:\/\//i.test(s) && !/[\s"'<>]/.test(s)) {
    try {
      const u = new URL(s);
      if (u.protocol === 'https:' && u.hostname.length > 0) return s;
    } catch {
      return null;
    }
  }
  return null;
}

/** A rounded tile with the app's validated icon or its initial. */
export function AppGlyph({ name, icon }: { name: string; icon?: string | undefined }) {
  const airgap = useAirgap();
  const [broken, setBroken] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset broken state whenever the icon source changes
  useEffect(() => setBroken(false), [icon]);
  const src = broken ? null : safeAppIconSrc(icon, airgap);
  return (
    <span
      aria-hidden="true"
      className="grid size-10 shrink-0 place-items-center overflow-hidden rounded-[12px] bg-accent-soft text-[17px] font-semibold text-accent"
    >
      {src ? (
        <img
          src={src}
          alt=""
          className="size-full object-cover"
          referrerPolicy="no-referrer"
          onError={() => setBroken(true)}
        />
      ) : (
        name.slice(0, 1).toUpperCase()
      )}
    </span>
  );
}

/** The "Unofficial" marker of an integration (see provenance.ts). */
export function UnofficialBadge() {
  return (
    <span title={UNOFFICIAL_HINT} data-testid="unofficial-badge">
      <Badge tone="warn">Unofficial</Badge>
    </span>
  );
}

/** Apps with code on the box can be redeployed; built-in apps and remote MCP servers cannot. */
export const canUpdate = (app: Pick<App, 'source'>) => app.source === 'local' || app.source === 'container';

type Removal =
  | { kind: 'connection'; connection: Connection; appName: string }
  | { kind: 'app'; app: App; connections: number };

/** "Delete data from this connection" (O10): forget what a source brought in, without removing it. */
export type Forget =
  | { kind: 'connection'; id: string; name: string; items: number; live: boolean }
  | { kind: 'app'; id: string; name: string; items: number };

export const itemsLabel = (n: number) => `${n} ${n === 1 ? 'item' : 'items'}`;

/** Facts reflected straight from an item cannot be traced back to it, so deleting data keeps them. */
export const MEMORY_STAYS = 'Facts already learned from it stay in Memory, where you can remove them.';

function ConnectionRow({
  c,
  global,
  items,
  onEdit,
  onReconnect,
  onRemove,
  onForget,
  reconnecting,
}: {
  c: Connection;
  global: GlobalPermission;
  /** Context items this connection brought in (undefined: unknown). */
  items: number | undefined;
  onEdit: () => void;
  onReconnect: () => void;
  onRemove: () => void;
  onForget: () => void;
  reconnecting: boolean;
}) {
  const broken = c.status === 'needs_auth' || c.status === 'error';
  return (
    <li
      className="flex flex-col gap-2 border-line py-2.5 first:pt-0 last:pb-0 [&+&]:border-t sm:flex-row sm:items-center sm:justify-between"
      data-testid="connection-row"
      data-connection-id={c.id}
    >
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[14.5px] font-medium text-ink">{c.label}</span>
          <Badge tone={statusTone(c.status)}>{STATUS_LABEL[c.status]}</Badge>
        </div>
        <div className="mt-0.5 text-[13px] text-ink-3">
          {c.account_hint ? `${c.account_hint} · ` : ''}
          {permissionSummary(c.permission, global)}
          {items ? ` · ${itemsLabel(items)} learned` : ''}
        </div>
      </div>
      <div className="flex shrink-0 flex-wrap gap-1.5">
        {broken ? (
          <Button
            size="sm"
            variant="primary"
            icon={<ArrowsClockwise size={14} />}
            loading={reconnecting}
            onClick={onReconnect}
          >
            Reconnect
          </Button>
        ) : null}
        <Button size="sm" icon={<PencilSimple size={14} />} onClick={onEdit} aria-label={`Edit ${c.label}`}>
          Edit
        </Button>
        {items ? (
          <Button
            size="sm"
            variant="ghost"
            icon={<Eraser size={14} />}
            onClick={onForget}
            aria-label={`Delete data from ${c.label}`}
          >
            Delete data
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          icon={<Trash size={14} />}
          onClick={onRemove}
          aria-label={`Remove ${c.label}`}
        >
          Remove
        </Button>
      </div>
    </li>
  );
}

function InstalledApp({
  app,
  global,
  starter,
  sources,
  onEdit,
  onRemove,
  focused,
  onUpdate,
  onForget,
}: {
  app: App;
  focused: boolean;
  global: GlobalPermission;
  starter: ReturnType<typeof useInstallStarter>;
  sources: DataSource[] | null | undefined;
  onEdit: (c: Connection, appName: string) => void;
  onRemove: (r: Removal) => void;
  onUpdate: (app: App) => void;
  onForget: (f: Forget) => void;
}) {
  const airgap = useAirgap();
  const connections = useConnections(app.id);
  const list = connections.data ? sortConnections(connections.data) : [];
  const multi = app.manifest.connections === 'multi';
  const pending = starter.start.isPending ? starter.start.variables : undefined;
  return (
    <article
      className={`glass scroll-mt-24 rounded-[22px] px-4 py-4 transition-shadow ${focused ? 'shadow-[0_0_0_2px_var(--accent),var(--shadow-float)]' : ''}`}
      data-testid="installed-app"
      data-app-id={app.id}
      data-focused={focused ? 'true' : undefined}
    >
      <header className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <AppGlyph name={app.name} icon={app.manifest.icon} />
          <div className="min-w-0">
            <h3 className="text-[16px] font-semibold text-ink">{app.name}</h3>
            <p className="text-[12.5px] text-ink-3">
              v{app.version} ·{' '}
              {app.source === 'builtin'
                ? 'Built in'
                : app.source === 'remote_mcp'
                  ? 'Remote MCP'
                  : app.source === 'local'
                    ? 'Local'
                    : 'Container'}
              {app.enabled ? '' : ' · Disabled'}
            </p>
            {isUnofficial(app) ? <UnofficialBadge /> : null}
            {airgap && app.source === 'remote_mcp' ? <Badge tone="muted">Off while air-gap is on</Badge> : null}
          </div>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {multi || (connections.data && connections.data.length === 0) ? (
            <Button
              size="sm"
              icon={<Plus size={14} />}
              loading={pending?.type === 'connection' && pending.appId === app.id}
              onClick={() => starter.start.mutate({ type: 'connection', appId: app.id, title: app.name })}
            >
              Add account
            </Button>
          ) : null}
          {canUpdate(app) ? (
            <Button
              size="sm"
              icon={<ArrowUp size={14} />}
              onClick={() => onUpdate(app)}
              aria-label={`Update ${app.name}`}
            >
              Update
            </Button>
          ) : null}
          {app.source !== 'builtin' ? (
            <Button
              size="sm"
              variant="ghost"
              icon={<Trash size={14} />}
              onClick={() => onRemove({ kind: 'app', app, connections: connections.data?.length ?? 0 })}
            >
              Uninstall
            </Button>
          ) : null}
        </div>
      </header>
      {app.manifest.description ? <p className="mb-3 text-[14px] text-ink-2">{app.manifest.description}</p> : null}
      <Loaded query={connections} label="Loading accounts">
        {() =>
          list.length === 0 ? (
            <p className="text-[13.5px] text-ink-3">No account connected yet.</p>
          ) : (
            <ul>
              {list.map((c) => (
                <ConnectionRow
                  key={c.id}
                  c={c}
                  global={global}
                  items={sources?.find((x) => x.connection_id === c.id)?.items}
                  onEdit={() => onEdit(c, app.name)}
                  onRemove={() => onRemove({ kind: 'connection', connection: c, appName: app.name })}
                  onForget={() =>
                    onForget({
                      kind: 'connection',
                      id: c.id,
                      name: `${app.name} · ${c.label}`,
                      items: sources?.find((x) => x.connection_id === c.id)?.items ?? 0,
                      live: true,
                    })
                  }
                  reconnecting={pending?.type === 'reconnect' && pending.connectionId === c.id}
                  onReconnect={() => starter.start.mutate({ type: 'reconnect', connectionId: c.id, title: app.name })}
                />
              ))}
            </ul>
          )
        }
      </Loaded>
    </article>
  );
}

function Catalog({ starter }: { starter: ReturnType<typeof useInstallStarter> }) {
  const airgap = useAirgap();
  const [q, setQ] = useState('');
  const debounced = useDebounced(q.trim(), 250);
  const catalog = useQuery({
    queryKey: sk.catalog(debounced),
    queryFn: ({ signal }) =>
      api.call('GET /apps/catalog', { query: debounced ? { q: debounced } : {}, signal }).then((r) => r.apps),
    placeholderData: (prev) => prev,
    staleTime: 60_000,
    enabled: !airgap,
  });
  const pending =
    starter.start.isPending && starter.start.variables?.type === 'install' ? starter.start.variables.source : null;
  return (
    <Panel title="Add apps" description="Connect the services it can read from and act in." testId="app-catalog">
      {airgap ? (
        <AirgapNote>
          The app catalog is off while air-gap is on. Apps from a folder on the box can still be added with Add MCP.
        </AirgapNote>
      ) : (
        <CatalogList q={q} setQ={setQ} debounced={debounced} catalog={catalog} starter={starter} pending={pending} />
      )}
    </Panel>
  );
}

function CatalogList({
  q,
  setQ,
  debounced,
  catalog,
  starter,
  pending,
}: {
  q: string;
  setQ: (q: string) => void;
  debounced: string;
  catalog: UseQueryResult<CatalogEntry[]>;
  starter: ReturnType<typeof useInstallStarter>;
  pending: string | null;
}) {
  return (
    <>
      <label className="relative mb-3 block">
        <span className="sr-only">Search apps</span>
        <MagnifyingGlass
          size={16}
          className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-ink-3"
        />
        <input
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search apps"
          className={inputClass('w-full pl-10')}
        />
      </label>
      <Loaded query={catalog} label="Loading the catalog">
        {(apps) =>
          apps.length === 0 ? (
            <p className="text-[14px] text-ink-3">
              {debounced ? `No apps match “${debounced}”.` : 'The catalog has no apps right now.'}
            </p>
          ) : (
            // `grid-cols-1`, not an implicit column: that one grows to fit a long name and pushes
            // the page sideways on a phone.
            <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {apps.map((entry: CatalogEntry) => (
                <li
                  key={entry.bundle_id}
                  className="flex items-center gap-3 rounded-[18px] border border-line px-3 py-2.5"
                  data-testid="catalog-entry"
                >
                  <AppGlyph name={entry.name} icon={entry.icon_url} />
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-[14.5px] font-medium text-ink">{entry.name}</span>
                      {isUnofficial(entry) ? <UnofficialBadge /> : null}
                    </div>
                    <div className="line-clamp-2 text-[12.5px] text-ink-3">{entry.description}</div>
                  </div>
                  {entry.installed ? (
                    <Badge tone="go">Installed</Badge>
                  ) : (
                    <Button
                      size="sm"
                      variant="primary"
                      loading={pending === entry.bundle_id}
                      onClick={() =>
                        starter.start.mutate({
                          type: 'install',
                          source: entry.bundle_id,
                          kind: 'catalog',
                          title: entry.name,
                        })
                      }
                      aria-label={`Install ${entry.name}`}
                    >
                      Install
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )
        }
      </Loaded>
    </>
  );
}

function AddSourceDialog({
  open,
  onClose,
  starter,
}: {
  open: boolean;
  onClose: () => void;
  starter: ReturnType<typeof useInstallStarter>;
}) {
  const airgap = useAirgap();
  const [source, setSource] = useState('');
  const [label, setLabel] = useState('');
  useEffect(() => {
    if (open) {
      setSource('');
      setLabel('');
    }
  }, [open]);
  const kind = source.trim() ? guessSourceKind(source) : null;
  const verdict = airgap && kind ? airgapSourceVerdict(kind) : 'ok';
  return (
    <Dialog open={open} onClose={onClose} title="Add an MCP server or app" className={`max-w-lg ${SCROLL_DIALOG}`}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!kind || verdict === 'blocked') return;
          starter.start.mutate(
            {
              type: 'install',
              source: source.trim(),
              kind,
              ...(label.trim() ? { label: label.trim() } : {}),
            },
            { onSuccess: onClose },
          );
        }}
      >
        <TextField
          label="Where is it?"
          value={source}
          onChange={(e) => setSource(e.target.value)}
          placeholder={airgap ? '/srv/apps/my-app' : 'https://mcp.example.com/mcp'}
          error={
            verdict === 'blocked' && kind
              ? `${SOURCE_KIND_LABEL[kind]}: needs the internet, which air-gap blocks. Use a folder on the box.`
              : null
          }
          hint={
            kind
              ? `Looks like: ${SOURCE_KIND_LABEL[kind]}${verdict === 'cached_only' ? '. While air-gap is on, only images already on the box work.' : ''}`
              : airgap
                ? 'A folder on the box. Remote MCP servers, git repositories and the app catalog are off while air-gap is on.'
                : 'A remote MCP URL, a git repository, a container image or a folder on the box.'
          }
          autoComplete="off"
          spellCheck={false}
          data-autofocus
        />
        <TextField
          label="Account name (optional)"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder="work"
        />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={!kind || verdict === 'blocked'}
            loading={starter.start.isPending}
          >
            Add
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function RemoveDialog({ removal, onClose }: { removal: Removal | null; onClose: () => void }) {
  const qc = useQueryClient();
  const [purge, setPurge] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new removal target resets the choice
  useEffect(() => setPurge(false), [removal]);
  const remove = useMutation({
    mutationFn: async (r: Removal) => {
      if (r.kind === 'connection') {
        await api.call('DELETE /connections/:id', { params: { id: r.connection.id }, query: { purge_data: purge } });
      } else {
        await api.call('DELETE /apps/:id', { params: { id: r.app.id }, query: { purge_data: purge } });
      }
    },
    onSuccess: (_r, r) => {
      toast.success(r.kind === 'connection' ? `${r.connection.label} removed` : `${r.app.name} uninstalled`, {
        body: purge ? undefined : 'What it brought in stays until you delete it.',
      });
      void qc.invalidateQueries({ queryKey: ['apps'] });
      if (purge) {
        void qc.invalidateQueries({ queryKey: ['home'] });
        void qc.invalidateQueries({ queryKey: ['map'] });
        void qc.invalidateQueries({ queryKey: ['memory'] });
        void qc.invalidateQueries({ queryKey: qk.threads });
      }
      onClose();
    },
    onError: (e) => toast.error('Not removed', { body: errorMessage(e) }),
  });
  const title =
    removal?.kind === 'connection'
      ? `Remove ${removal.appName} · ${removal.connection.label}?`
      : removal
        ? `Uninstall ${removal.app.name}?`
        : '';
  return (
    <ConfirmDialog
      open={removal !== null}
      onClose={onClose}
      title={title}
      body={
        removal?.kind === 'app'
          ? `Its ${removal.connections === 1 ? 'account' : `${removal.connections} accounts`} and saved sign-ins are removed from the box.`
          : 'Its saved sign-in is removed from the box. You can connect it again later.'
      }
      confirmLabel={removal?.kind === 'app' ? 'Uninstall' : 'Remove'}
      busy={remove.isPending}
      onConfirm={() => removal && remove.mutate(removal)}
    >
      <label className="flex items-start gap-3 text-[14.5px] text-ink">
        <input
          type="checkbox"
          checked={purge}
          onChange={(e) => setPurge(e.target.checked)}
          className="mt-1 size-4 accent-[var(--accent)]"
        />
        <span>
          Also delete what it brought in
          <span className="block text-[13px] text-ink-3">
            Otherwise it stays on the box, and you can delete it later under “Data from removed apps”.
          </span>
        </span>
      </label>
    </ConfirmDialog>
  );
}

function ForgetDialog({ target, onClose }: { target: Forget | null; onClose: () => void }) {
  const qc = useQueryClient();
  const forget = useMutation({
    mutationFn: (t: Forget) =>
      t.kind === 'connection'
        ? api.call('DELETE /connections/:id/data', { params: { id: t.id } })
        : api.call('DELETE /apps/:id/data', { params: { id: t.id } }),
    onSuccess: (r, t) => {
      toast.success(r.deleted ? `Deleted ${itemsLabel(r.deleted)}` : 'Deleted', {
        body: `What ${t.name} brought in is gone from the box, with its Bulletin posts and Home cards. ${MEMORY_STAYS}`,
      });
      void qc.invalidateQueries({ queryKey: sk.dataSources });
      void qc.invalidateQueries({ queryKey: ['home'] });
      void qc.invalidateQueries({ queryKey: ['map'] });
      void qc.invalidateQueries({ queryKey: ['memory'] });
      void qc.invalidateQueries({ queryKey: qk.threads });
      onClose();
    },
    onError: (e) => toast.error('Data not deleted', { body: errorMessage(e) }),
  });
  const live = target?.kind === 'connection' && target.live;
  return (
    <ConfirmDialog
      open={target !== null}
      onClose={onClose}
      title={target ? `Delete what ${target.name} brought in?` : ''}
      body={
        target
          ? `${target.items ? `${itemsLabel(target.items)} it shared with the box are deleted, with their Bulletin posts and Home cards.` : 'Its leftover settings and files are deleted.'} ${MEMORY_STAYS} This cannot be undone.${live ? ' The account stays connected and keeps bringing in new things.' : ''}`
          : ''
      }
      confirmLabel="Delete data"
      busy={forget.isPending}
      onConfirm={() => target && forget.mutate(target)}
    />
  );
}

/** What removed apps and accounts left behind: revoking access does not erase data (O10). */
function LeftoverData({ sources, onForget }: { sources: DataSource[]; onForget: (f: Forget) => void }) {
  const removed = sources.filter((x) => x.status === 'removed');
  const tz = useBoxTimeZone();
  if (!removed.length) return null;
  return (
    <Panel
      title="Data from removed apps"
      description="Removing an app or account keeps what it brought in. Delete it here when you no longer want it."
      testId="leftover-data"
    >
      <ul>
        {removed.map((x) => {
          // The box names removed apps it still knows; anything else gets a readable name, not its id.
          const app = x.app_name ?? appLabel(x.app_id);
          const name = x.connection_id ? `${app} · removed account` : `${app} (uninstalled)`;
          return (
            <li
              key={`${x.app_id}/${x.connection_id ?? ''}`}
              className="flex flex-wrap items-center justify-between gap-2 border-line py-2.5 first:pt-0 last:pb-0 [&+&]:border-t"
              data-testid="leftover-source"
            >
              <div className="min-w-0">
                <div className="text-[14.5px] font-medium text-ink">{name}</div>
                <div className="text-[13px] text-ink-3">
                  {x.items ? itemsLabel(x.items) : 'Settings and files only'}
                  {x.last_at ? ` · last ${formatWhen(x.last_at, Date.now(), undefined, tz)}` : ''}
                </div>
              </div>
              <Button
                size="sm"
                variant="ghost"
                icon={<Eraser size={14} />}
                onClick={() =>
                  onForget(
                    x.connection_id
                      ? { kind: 'connection', id: x.connection_id, name, items: x.items, live: false }
                      : { kind: 'app', id: x.app_id, name, items: x.items },
                  )
                }
                aria-label={`Delete data from ${name}`}
              >
                Delete data
              </Button>
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}

/** Settings → Apps (§1.5, §5.3): installed apps and accounts, the catalog and "Add MCP +". */
export function AppsSection() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as { new?: unknown; id?: string; reconnect?: string };
  const apps = useApps();
  const global = useGlobalPermission();
  const starter = useInstallStarter();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<{ connection: Connection; appName: string } | null>(null);
  const [removal, showRemoval, hideRemoval] = useDialogState<Removal>();
  const [updating, showUpdate, hideUpdate] = useDialogState<App>();
  const [forgetting, showForget, hideForget] = useDialogState<Forget>();
  const [pendingReconnect, setPendingReconnect] = useState<ReconnectRequest | null>(null);
  const sources = useDataSources();

  useEffect(() => {
    if (search.new !== undefined) {
      setAdding(true);
      void navigate({ to: '.', search: (s: Record<string, unknown>) => ({ ...s, new: undefined }), replace: true });
    }
  }, [search.new, navigate]);

  // A5: `?id=<app>&reconnect=<connection>` prompts the user before starting a reconnect session
  // (never auto-fires POST on GET navigation), then drops `reconnect` from the URL.
  const handledReconnect = useRef<string | null>(null);
  useEffect(() => {
    const req = reconnectRequest({ id: search.id, reconnect: search.reconnect }, apps.data);
    if (!req) {
      handledReconnect.current = null;
      return;
    }
    if (apps.data === undefined && !apps.isError) return;
    if (handledReconnect.current === req.connectionId) return;
    handledReconnect.current = req.connectionId;
    setPendingReconnect(req);
    void navigate({ to: '.', search: (s: Record<string, unknown>) => withoutReconnect(s), replace: true });
  }, [search, apps.data, apps.isError, navigate]);

  // `?id=<app>` scrolls to that app and highlights it.
  const focusId = search.id;
  useEffect(() => {
    if (!focusId || !apps.data?.some((a) => a.id === focusId)) return;
    const el = document.querySelector(`[data-app-id="${CSS.escape(focusId)}"]`);
    el?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
  }, [focusId, apps.data]);

  useEvent('app.installed', () => void qc.invalidateQueries({ queryKey: ['apps'] }));
  useEvent('app.updated', () => void qc.invalidateQueries({ queryKey: ['apps'] }));
  useEvent('app.needs_auth', (e) => void qc.invalidateQueries({ queryKey: sk.connections(e.payload.app_id) }));
  useEvent('app.reconnected', (e) => void qc.invalidateQueries({ queryKey: sk.connections(e.payload.app_id) }));
  useEvent('app.install_ended', (e) => void qc.invalidateQueries({ queryKey: sk.connections(e.payload.app_id) }));

  const g: GlobalPermission = global.data?.permission ?? 'read_only';
  return (
    <div>
      <SectionHeader
        title="Apps"
        description="Each account has its own permission. New accounts follow the default set under Permissions."
        actions={
          <Button variant="primary" icon={<Plus size={16} />} onClick={() => setAdding(true)}>
            Add MCP
          </Button>
        }
      />
      <section aria-label="Installed apps" className="mb-4 flex flex-col gap-3" data-testid="installed-apps">
        <Loaded query={apps} label="Loading apps">
          {(list) =>
            list.length === 0 ? (
              sources.data?.some((x) => x.status === 'removed') ? (
                // Not "yet": apps were here before, and what they brought in is listed below.
                <EmptyState
                  title="No apps installed"
                  body="Install one below, or add any MCP server by its URL. What removed apps brought in is still on the box, under Data from removed apps."
                />
              ) : (
                <EmptyState title="No apps yet" body="Install one below, or add any MCP server by its URL." />
              )
            ) : (
              [...list]
                .sort((a, b) => a.name.localeCompare(b.name))
                .map((app) => (
                  <InstalledApp
                    key={app.id}
                    app={app}
                    focused={app.id === focusId}
                    global={g}
                    starter={starter}
                    sources={sources.data}
                    onEdit={(connection, appName) => setEditing({ connection, appName })}
                    onRemove={showRemoval}
                    onUpdate={showUpdate}
                    onForget={showForget}
                  />
                ))
            )
          }
        </Loaded>
      </section>
      {sources.data ? <LeftoverData sources={sources.data} onForget={showForget} /> : null}
      <Catalog starter={starter} />
      <AddSourceDialog open={adding} onClose={() => setAdding(false)} starter={starter} />
      <InstallFlow session={starter.session?.session ?? null} title={starter.session?.title} onClose={starter.close} />
      <ConnectionEditor
        connection={editing?.connection ?? null}
        appName={editing?.appName ?? ''}
        global={g}
        onClose={() => setEditing(null)}
      />
      <RemoveDialog removal={removal} onClose={hideRemoval} />
      <UpdateDialog app={updating} onClose={hideUpdate} starter={starter} />
      <ForgetDialog target={forgetting} onClose={hideForget} />
      <ConfirmDialog
        open={pendingReconnect !== null}
        onClose={() => setPendingReconnect(null)}
        title={pendingReconnect ? `Reconnect ${pendingReconnect.title}?` : 'Reconnect account?'}
        body="Start a new sign-in session for this account so the box can reach it again."
        confirmLabel="Reconnect"
        tone="primary"
        busy={starter.start.isPending}
        onConfirm={() => {
          if (!pendingReconnect) return;
          const req = pendingReconnect;
          starter.start.mutate(
            { type: 'reconnect', connectionId: req.connectionId, title: req.title },
            { onSuccess: () => setPendingReconnect(null) },
          );
        }}
      />
    </div>
  );
}
