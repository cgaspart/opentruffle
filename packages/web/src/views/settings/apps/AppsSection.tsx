import type { App, CatalogEntry, Connection, GlobalPermission } from '@opentruffle/shared';
import { ArrowsClockwise, ArrowUp, MagnifyingGlass, PencilSimple, Plus, Trash } from '@phosphor-icons/react';
import { type UseQueryResult, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { Button } from '../../../components/ui/Button';
import { TextField } from '../../../components/ui/Field';
import { Dialog } from '../../../components/ui/Overlay';
import { api } from '../../../lib/api';
import { useEvent } from '../../../lib/events';
import { errorMessage, toast } from '../../../lib/toast';
import { sk, useAirgap } from '../data';
import { reconnectRequest, withoutReconnect } from '../deep-link';
import { useDebounced } from '../memory/TagInput';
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

export function useGlobalPermission() {
  return useQuery({
    queryKey: sk.globalPermission,
    queryFn: ({ signal }) => api.call('GET /permissions/global', { signal }),
  });
}

/** A rounded tile with the app's icon (when served over http) or its initial. */
export function AppGlyph({ name, icon }: { name: string; icon?: string | undefined }) {
  const [broken, setBroken] = useState(false);
  const src = icon && /^(https?:)?\/\/|^\/|^data:image\//.test(icon) && !broken ? icon : null;
  return (
    <span
      aria-hidden="true"
      className="grid size-10 shrink-0 place-items-center overflow-hidden rounded-[12px] bg-accent-soft text-[17px] font-semibold text-accent"
    >
      {src ? (
        <img src={src} alt="" className="size-full object-cover" onError={() => setBroken(true)} />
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

function ConnectionRow({
  c,
  global,
  onEdit,
  onReconnect,
  onRemove,
  reconnecting,
}: {
  c: Connection;
  global: GlobalPermission;
  onEdit: () => void;
  onReconnect: () => void;
  onRemove: () => void;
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
  onEdit,
  onRemove,
  focused,
  onUpdate,
}: {
  app: App;
  focused: boolean;
  global: GlobalPermission;
  starter: ReturnType<typeof useInstallStarter>;
  onEdit: (c: Connection, appName: string) => void;
  onRemove: (r: Removal) => void;
  onUpdate: (app: App) => void;
}) {
  const airgap = useAirgap();
  const connections = useConnections(app.id);
  const list = connections.data ? sortConnections(connections.data) : [];
  const multi = app.manifest.connections === 'multi';
  const pending = starter.start.isPending ? starter.start.variables : undefined;
  return (
    <article
      className={`glass scroll-mt-24 rounded-[22px] px-4 py-4 transition-shadow ${focused ? 'ring-2 ring-accent' : ''}`}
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
            {isUnofficial(app.manifest.categories) ? <UnofficialBadge /> : null}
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
                  onEdit={() => onEdit(c, app.name)}
                  onRemove={() => onRemove({ kind: 'connection', connection: c, appName: app.name })}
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
            <p className="text-[14px] text-ink-3">No apps match “{debounced}”.</p>
          ) : (
            <ul className="grid gap-2 sm:grid-cols-2">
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
                      {isUnofficial(entry.categories) ? <UnofficialBadge /> : null}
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
      toast.success(r.kind === 'connection' ? `${r.connection.label} removed` : `${r.app.name} uninstalled`);
      void qc.invalidateQueries({ queryKey: ['apps'] });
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
          Also forget what it learned from it
          <span className="block text-[13px] text-ink-3">
            Deletes memories and context that came only from this source.
          </span>
        </span>
      </label>
    </ConfirmDialog>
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

  useEffect(() => {
    if (search.new !== undefined) {
      setAdding(true);
      void navigate({ to: '.', search: (s: Record<string, unknown>) => ({ ...s, new: undefined }), replace: true });
    }
  }, [search.new, navigate]);

  // A5: the sign-in card's Reconnect action and the push open `?id=<app>&reconnect=<connection>`:
  // start that account's reconnect flow once, then drop `reconnect` so a reload does not repeat it.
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
    starter.start.mutate({ type: 'reconnect', connectionId: req.connectionId, title: req.title });
    void navigate({ to: '.', search: (s: Record<string, unknown>) => withoutReconnect(s), replace: true });
  }, [search, apps.data, apps.isError, starter.start, navigate]);

  // `?id=<app>` scrolls to that app and highlights it.
  const focusId = search.id;
  useEffect(() => {
    if (!focusId || !apps.data?.some((a) => a.id === focusId)) return;
    const el = document.querySelector(`[data-app-id="${CSS.escape(focusId)}"]`);
    el?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
  }, [focusId, apps.data]);

  useEvent('app.installed', () => void qc.invalidateQueries({ queryKey: ['apps'] }));
  useEvent('app.needs_auth', (e) => void qc.invalidateQueries({ queryKey: sk.connections(e.payload.app_id) }));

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
              <EmptyState title="No apps yet" body="Install one below, or add any MCP server by its URL." />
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
                    onEdit={(connection, appName) => setEditing({ connection, appName })}
                    onRemove={showRemoval}
                    onUpdate={showUpdate}
                  />
                ))
            )
          }
        </Loaded>
      </section>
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
    </div>
  );
}
