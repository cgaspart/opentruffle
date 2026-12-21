import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { newId } from '@opentruffle/kernel';
import {
  APP_LIMITS,
  type App,
  type AppContextSubmit,
  type AppsApi,
  type AppsDeps,
  type Connection,
  type ConnectionUpdate,
  DATA_SUBDIRS,
  type GlobalPermissionSetting,
  type InstallRequest,
  type InstallSession,
  JOB_TYPES,
  type ToolProvider,
  type Vault,
} from '@opentruffle/shared';
import type { Hono } from 'hono';
import {
  createSupervisor,
  recordAuthFailure,
  recordAuthOk,
  registerCycleJob,
  runCycle,
  scheduleConnection,
  signInCardKey,
  unscheduleConnection,
} from './background.js';
import { storeBundle } from './bundle-upload.js';
import { type Catalog, type CatalogOptions, createCatalog } from './catalog.js';
import {
  type AppsRepo,
  type AppsRuntime,
  appDataDir,
  createAppLocker,
  createAppsRepo,
  createForegroundRegistry,
  type ForegroundRegistry,
  freshTokens,
  loadSecrets,
} from './connections.js';
import { notifyConvo } from './convo.js';
import { type ContextSocketServer, createAppsHttp, createContextSocketServer, type DataSource } from './http.js';
import { createInstaller, InstallError, type Installer } from './installer.js';
import { createMcpPool, type McpPool } from './mcp-manager.js';
import { clientMetadataUrlFor, isPublicRedirectUri, OAuthError } from './oauth.js';
import { executePurge, hasTable, leftoverAppDirs, type PurgeScope, planPurge, safeRemoveAppPath } from './purge.js';
import { type Exec, nodeExec } from './runners/exec.js';
import { CONTAINER_CONTEXT_SOCKET, createPodmanRunner, type PodmanRunner } from './runners/podman.js';
import { createProcessRunner } from './runners/process.js';
import type { AppRunner } from './runners/types.js';
import { removeSkills } from './skills.js';
import {
  appsToolProvider,
  callAppTool,
  discoverTools,
  findTools,
  registerToolIndexJob,
  type ToolSearchHit,
} from './tools.js';
import { createUpdater, ensureUpdateSchedule, registerUpdateJob, type Updater } from './updater.js';
import { createFileVault, fileKeySource, systemdCredsKeySource, type VaultKeySource } from './vault.js';

export * from './age.js';
export * from './background.js';
export * from './catalog.js';
export * from './connections.js';
export * from './convo.js';
export * from './http.js';
export * from './installer.js';
export * from './manifest.js';
export * from './mcp-manager.js';
export * from './minisign.js';
export * from './oauth.js';
export * from './redeploy.js';
export * from './runners/exec.js';
export * from './runners/podman.js';
export * from './runners/process.js';
export * from './runners/types.js';
export * from './skills.js';
export * from './steps.js';
export * from './tools.js';
export * from './updater.js';
export * from './vault.js';

// ---------------------------------------------------------------------------
// Migrations (range 0400–0499, §8.1)
// ---------------------------------------------------------------------------

export const APPS_MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url));
export const appsMigrationSource = (): { owner: 'apps'; dir: string } => ({ owner: 'apps', dir: APPS_MIGRATIONS_DIR });

// ---------------------------------------------------------------------------
// Module
// ---------------------------------------------------------------------------

/** Extras the composition root (or a test) may pass alongside AppsDeps. */
export interface AppsOptions {
  fetch?: typeof fetch;
  /** Command runner for podman/git/systemd-creds. */
  exec?: Exec;
  /** Replace the vault entirely (tests). */
  vault?: Vault;
  /** Key sources for the file vault (default: systemd-creds, plus a key file in dev mode). */
  vaultKeys?: VaultKeySource[];
  processRunner?: AppRunner;
  /** `null` disables Podman even when a socket is configured. */
  podmanRunner?: PodmanRunner | null;
  catalog?: CatalogOptions;
  /** OAuth redirect URI (default `<public url>/api/oauth/callback`). */
  redirectUri?: string;
  /** Base URLs apps use to reach core. */
  coreUrl?: { process?: string; container?: string };
  /**
   * Host Unix domain socket path exposing ONLY `POST /api/apps/context` to Podman containers
   * (default `<data_dir>/run/apps-context.sock` whenever Podman is enabled; `null` disables it).
   */
  contextSocket?: string | null;
  /**
   * Publish a client ID metadata document at this https URL (only when authorization servers can
   * reach the box). Default: derived from `config.server.public_url` (clientMetadataUrlFor);
   * `null` turns it off.
   */
  clientMetadataUrl?: string | null;
  keepAliveMs?: number;
  /** Install routes wait this long for quick steps (default 1500 ms). */
  httpWaitMs?: number;
}

export type AppsModuleDeps = AppsDeps & AppsOptions;

export interface AppsModule extends AppsApi {
  readonly runtime: AppsRuntime;
  readonly repo: AppsRepo;
  readonly installer: Installer;
  readonly catalog: Catalog;
  readonly updater: Updater;
  readonly pool: McpPool;
  readonly foreground: ForegroundRegistry;
  readonly contextSocket?: ContextSocketServer;
  apps(): App[];
  install(req: InstallRequest): Promise<InstallSession>;
  updateConnection(id: string, u: ConnectionUpdate): Promise<Connection | undefined>;
  removeConnection(id: string, o?: { purgeData?: boolean }): Promise<boolean>;
  uninstall(appId: string, o?: { purgeData?: boolean }): Promise<boolean>;
  /** Sources of context items, removed apps and connections included (`GET /apps/data`). */
  dataSources(): DataSource[];
  /**
   * "Delete data from this connection" (O10): delete the context a connection or an app
   * contributed, without removing it (`DELETE /connections/:id/data`, `DELETE /apps/:id/data`).
   */
  purgeData(target: { connectionId: string } | { appId: string }): { deleted: number; found: boolean };
  discoverTools(connectionId: string): ReturnType<typeof discoverTools>;
  /**
   * Hybrid search over installed app tools (lexical + the tool embeddings apps stores). Contract
   * gap: `tools_find` lives in the agent, which cannot reach this through `AppsApi` yet.
   */
  findTools(query: string, o?: { app?: string; limit?: number }): Promise<ToolSearchHit[]>;
  /** `POST /apps/context` with an app token. */
  submitContext(
    token: string,
    item: AppContextSubmit,
  ): Promise<{ id: string; deduped: boolean } | 'unauthorized' | 'forbidden'>;
  globalPermission(): GlobalPermissionSetting;
  setGlobalPermission(p: GlobalPermissionSetting): GlobalPermissionSetting;
  /** Stop app servers, close MCP clients, finish in-flight installs. */
  close(): Promise<void>;
}

/** Default public base: config.server.public_url, else the LAN URL, else loopback. */
export function publicBaseUrl(config: AppsDeps['config']): string {
  if (config.server.public_url) return config.server.public_url.replace(/\/+$/, '');
  if (config.lan.enabled) return `https://${config.lan.hostname}:${config.lan.port}`;
  return `http://${config.server.host}:${config.server.port}`;
}

/** One module per job queue: its job handlers can register only once (http()/tools() share it). */
const instances = new WeakMap<object, AppsModule>();

export function createApps(deps: AppsModuleDeps): AppsModule {
  const existing = instances.get(deps.jobs);
  if (existing) return existing;

  const log = deps.log.child({ pkg: 'apps' });
  const exec = deps.exec ?? nodeExec;
  const fetchFn = deps.fetch ?? globalThis.fetch.bind(globalThis);
  const dataDir = deps.config.data_dir;
  const keepAliveMs = deps.keepAliveMs ?? APP_LIMITS.mcpKeepAliveMs;
  const clientMetadataUrl =
    deps.clientMetadataUrl === undefined ? clientMetadataUrlFor(deps.config.server.public_url) : deps.clientMetadataUrl;
  const vault =
    deps.vault ??
    createFileVault({
      path: join(dataDir, DATA_SUBDIRS.vault),
      keys: deps.vaultKeys ?? [
        systemdCredsKeySource({ exec }),
        ...(deps.config.dev ? [fileKeySource(join(dataDir, 'vault', 'vault.key'))] : []),
      ],
      log,
    });
  const base = publicBaseUrl(deps.config);
  const repo = createAppsRepo(deps.db, () => deps.clock.now());

  const submitContext: AppsModule['submitContext'] = async (token, item) => {
    const conn = repo.connectionByToken(token);
    if (!conn) return 'unauthorized';
    if (conn.status === 'disabled' || conn.status === 'needs_auth' || !repo.app(conn.app_id)?.enabled)
      return 'forbidden';
    const findId = () =>
      item.external_id
        ? deps.db
            .prepare<{ id: string }>(
              'SELECT id FROM context_items WHERE app_id = ? AND connection_id = ? AND external_id = ?',
            )
            .get(conn.app_id, conn.id, item.external_id)?.id
        : undefined;
    const before = findId();
    await deps.sink.submit({
      app_id: conn.app_id,
      connection_id: conn.id,
      content: item.content,
      uris: item.uris ?? [],
      priority: item.priority ?? 'normal',
      ...(item.external_id ? { external_id: item.external_id } : {}),
      ...(item.occurred_at !== undefined ? { occurred_at: item.occurred_at } : {}),
    });
    const id =
      findId() ??
      deps.db
        .prepare<{ id: string }>(
          'SELECT id FROM context_items WHERE app_id = ? AND connection_id = ? AND content = ? ORDER BY ingested_at DESC LIMIT 1',
        )
        .get(conn.app_id, conn.id, item.content)?.id ??
      newId();
    return { id, deduped: before !== undefined };
  };

  const hasPodman = deps.podmanRunner !== null && Boolean(deps.podmanRunner || deps.podmanSocket);
  const contextSocketPath =
    deps.contextSocket === null
      ? undefined
      : (deps.contextSocket ?? (hasPodman ? join(dataDir, 'run', 'apps-context.sock') : undefined));
  const contextSocket = contextSocketPath
    ? createContextSocketServer({ path: contextSocketPath, submitContext, log })
    : undefined;

  const podman =
    deps.podmanRunner === null
      ? undefined
      : (deps.podmanRunner ??
        (deps.podmanSocket
          ? createPodmanRunner({
              socket: deps.podmanSocket,
              network: deps.config.podman.apps_network,
              ...(contextSocketPath ? { contextSocket: contextSocketPath } : {}),
              exec,
              log,
            })
          : undefined));

  // The runtime is built in two steps: the pool and registry need a handle to it.
  const rt = {} as AppsRuntime;
  const pool = createMcpPool({
    clock: deps.clock,
    log,
    keepAliveMs,
    fetch: fetchFn,
    clientInfo: { name: 'opentruffle', version: '1.0.0' },
    resolve: async (connectionId) => {
      const conn = repo.connection(connectionId);
      if (!conn) throw new Error(`unknown connection ${connectionId}`);
      const manifest = repo.manifest(conn.app_id);
      if (manifest?.remote_mcp) {
        if (deps.settings.get('airgap')) throw new Error('remote MCP servers are disabled in air-gap mode');
        const auth = manifest.remote_mcp.auth;
        if (auth === 'none') return { url: manifest.remote_mcp.url };
        if (auth === 'bearer') {
          const s = await loadSecrets(rt, conn);
          const token = s.values.token ?? s.values.api_key ?? Object.values(s.values)[0];
          return { url: manifest.remote_mcp.url, ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}) };
        }
        // A refresh the authorization server rejects (invalid_grant, …) must surface as the
        // server's 401 so it counts towards the A5 auth-failure intervention; network errors
        // reaching the token endpoint stay transport errors.
        const rejected = (err: unknown) => err instanceof OAuthError && err.code !== undefined;
        return {
          url: manifest.remote_mcp.url,
          auth: {
            token: async () => {
              try {
                return (await freshTokens(rt, conn))?.access_token;
              } catch (err) {
                if (!rejected(err)) throw err;
                log.warn('OAuth refresh rejected', { connection: conn.id, err: (err as Error).message });
                return (await loadSecrets(rt, conn)).oauth?.access_token;
              }
            },
            onUnauthorized: async () => {
              try {
                await freshTokens(rt, conn, { force: true });
              } catch (err) {
                if (!rejected(err)) throw err;
                log.warn('OAuth refresh rejected', { connection: conn.id, err: (err as Error).message });
              }
            },
          },
        };
      }
      // Local app servers require the connection's app token (OT_APP_TOKEN) as a bearer token,
      // so other processes on the host or the apps network cannot call its tools.
      const fg = await rt.foreground.acquire(connectionId);
      const appToken = (await loadSecrets(rt, conn)).app_token;
      return {
        url: fg.url,
        ...(appToken ? { headers: { authorization: `Bearer ${appToken}` } } : {}),
        release: () => fg.release(),
      };
    },
  });
  const foreground = createForegroundRegistry(() => rt, { keepAliveMs });
  const supervisor = createSupervisor(() => rt);
  const appLock = createAppLocker();
  Object.assign(rt, {
    deps,
    db: deps.db,
    repo,
    vault,
    fetch: fetchFn,
    exec,
    http: { fetch: fetchFn, now: () => deps.clock.now(), dev: deps.config.dev },
    appsDir: join(dataDir, DATA_SUBDIRS.apps),
    redirectUri: deps.redirectUri ?? `${base}/api/oauth/callback`,
    coreUrl: {
      process: deps.coreUrl?.process ?? `http://127.0.0.1:${deps.config.server.port}`,
      container: deps.coreUrl?.container ?? `unix://${CONTAINER_CONTEXT_SOCKET}`,
    },
    ...(clientMetadataUrl ? { clientMetadataUrl } : {}),
    runners: { process: deps.processRunner ?? createProcessRunner({ log }), ...(podman ? { podman } : {}) },
    pool,
    foreground,
    supervisor,
    refreshing: new Map(),
    withAppLock: appLock,
    builtins: new Map(deps.builtinApps.map((b) => [b.manifest.bundle_id, b])),
    ...(deps.convo ? { convo: deps.convo } : {}),
    authFailed: (id: string, detail?: string) => recordAuthFailure(rt, id, detail),
    authOk: (id: string) => recordAuthOk(rt, id),
  } satisfies AppsRuntime);

  const catalog = createCatalog(rt, deps.catalog);
  const installer = createInstaller(rt, catalog);
  const updater = createUpdater(rt, catalog);
  registerCycleJob(rt);
  registerToolIndexJob(rt);
  registerUpdateJob(rt, updater);
  ensureUpdateSchedule(rt);

  /**
   * Delete what a source contributed and every copy the box made of it (purge.ts): context items,
   * their search chunks, the Bulletin nodes triage made, cards citing them, context-map items and
   * entity links; memories citing only those nodes are retracted and orphaned attachments pruned.
   * Planning and execution run atomically in one transaction; UI/bus events emit only after commit.
   */
  const purgeContext = (scope: PurgeScope): number => {
    try {
      const committed = deps.db.transaction(() => {
        const plan = planPurge(deps.db, scope);
        if (!plan) return null;
        const res = executePurge(deps.db, plan, deps.clock.now());
        return { plan, res };
      })();
      if (!committed) return 0;
      const { plan, res: r } = committed;
      for (const c of plan.cards) {
        if (!c.active) continue;
        try {
          deps.cards.remove(c.id);
        } catch (err) {
          log.warn('could not remove a card of purged data', { card: c.id, err: String(err) });
        }
        // CardRepo.remove() skips emitting once the row was deleted inside the transaction; emit
        // post-commit so open Home screens drop the card immediately.
        deps.bus.emit('card.removed', { id: c.id, reason: 'removed' });
      }
      for (const id of r.retiredMemories) {
        deps.bus.emit('memory.changed', { entity: 'memory', op: 'retire', id, cause: 'deleted' });
      }
      // Memory writes the entity's search chunk again without the summary; the map forgets its item.
      for (const id of r.clearedSummaries) {
        deps.bus.emit('memory.changed', { entity: 'entity', op: 'update', id, cause: 'summary' });
      }
      if (r.mapItems > 0) {
        const views = hasTable(deps.db, 'map_state')
          ? deps.db.prepare<{ view: 'all' | 'now'; epoch: number }>('SELECT view, epoch FROM map_state').all()
          : [];
        for (const v of views) deps.bus.emit('map.updated', { view: v.view, epoch: v.epoch, full: false });
      }
      // Whether or not a stored map item went: a rebuild in flight collected its items before this
      // purge and commits the ones that were not on the map yet. An enqueue during that run queues
      // one follow-up rebuild, which no longer finds them.
      if (r.items + r.nodes + r.retiredMemories.length + r.deletedAttachments.length > 0) {
        deps.jobs.enqueue(JOB_TYPES.mapRebuild, { full: false }, { dedupeKey: 'map.rebuild', priority: 20 });
      }
      log.info('context purged', {
        app: scope.appId,
        connection: scope.connectionId,
        items: r.items,
        nodes: r.nodes,
        cards: r.cards,
        map_items: r.mapItems,
        retired_memories: r.retiredMemories.length,
        deleted_attachments: r.deletedAttachments.length,
      });
      return r.items;
    } catch (err) {
      log.warn('could not purge context items', { app: scope.appId, connection: scope.connectionId, err: String(err) });
      throw err;
    }
  };

  /** An uninstalled app's directory goes once nothing it brought in is left in the database. */
  const dropLeftoverAppDir = (appId: string) => {
    if (repo.app(appId)) return;
    const left = deps.db.prepare<{ n: number }>('SELECT COUNT(*) AS n FROM context_items WHERE app_id = ?').get(appId);
    if (!left?.n) safeRemoveAppPath(rt.appsDir, appId);
  };

  /** Every source of context on the box, removed apps and connections included (O10). */
  const dataSources = (): DataSource[] => {
    const rows = deps.db
      .prepare<{ app_id: string; connection_id: string | null; n: number; first_at: number; last_at: number }>(
        `SELECT app_id, connection_id, COUNT(*) AS n, MIN(ingested_at) AS first_at, MAX(ingested_at) AS last_at
         FROM context_items GROUP BY app_id, connection_id ORDER BY app_id, connection_id`,
      )
      .all();
    // Self-authored sandbox tools ingest context under `app_id = 'tool.<name>'`.
    const liveTools = hasTable(deps.db, 'user_tools')
      ? new Map(
          deps.db
            .prepare<{ name: string }>('SELECT name FROM user_tools')
            .all()
            .map((t) => [`tool.${t.name}`, t.name]),
        )
      : new Map<string, string>();
    // Uninstalled apps whose files (settings, data) are all that is left. Their manifest also
    // names a removed app that still has items, so the list never falls back to a bare bundle id.
    const leftovers = leftoverAppDirs(rt.appsDir, (id) => repo.app(id) !== undefined);
    const leftoverNames = new Map(leftovers.map((d) => [d.id, d.name]));
    const nameOf = (appId: string): string | null =>
      repo.app(appId)?.name ??
      leftoverNames.get(appId) ??
      rt.builtins.get(appId)?.manifest.name ??
      liveTools.get(appId) ??
      null;
    const sources: DataSource[] = rows.map((r) => {
      const app = repo.app(r.app_id);
      const conn = r.connection_id ? repo.connection(r.connection_id) : undefined;
      const live = r.connection_id ? conn !== undefined : app !== undefined || liveTools.has(r.app_id);
      return {
        app_id: r.app_id,
        app_name: nameOf(r.app_id),
        connection_id: r.connection_id,
        label: conn?.label ?? null,
        items: r.n,
        first_at: r.first_at,
        last_at: r.last_at,
        status: live ? 'connected' : 'removed',
      };
    });
    const listed = new Set(sources.map((x) => x.app_id));
    for (const d of leftovers) {
      if (listed.has(d.id)) continue;
      sources.push({
        app_id: d.id,
        app_name: nameOf(d.id),
        connection_id: null,
        label: null,
        items: 0,
        first_at: null,
        last_at: null,
        status: 'removed',
      });
    }
    return sources;
  };

  /**
   * "Delete data from this connection" (O10), separate from removing it: forget what a
   * connection (or every connection of an app) contributed. The connection keeps working when it
   * is still there; for a removed one, its leftover files go too.
   */
  const purgeData = (target: { connectionId: string } | { appId: string }): { deleted: number; found: boolean } => {
    if ('connectionId' in target) {
      const id = target.connectionId;
      const conn = repo.connection(id);
      const appId =
        conn?.app_id ??
        deps.db.prepare<{ app_id: string }>('SELECT app_id FROM context_items WHERE connection_id = ? LIMIT 1').get(id)
          ?.app_id ??
        null;
      if (!conn && appId === null) return { deleted: 0, found: false };
      const deleted = purgeContext({ appId, connectionId: id, sourceGone: !conn });
      if (!conn && appId) {
        safeRemoveAppPath(rt.appsDir, appId, 'data', 'connections', id);
        dropLeftoverAppDir(appId);
      }
      repo.audit('user', 'app.connection_purge', id, { app_id: appId, deleted, connected: !!conn });
      log.info('connection data deleted', { connection: id, app: appId, deleted });
      return { deleted, found: true };
    }
    const appId = target.appId;
    const installed = repo.app(appId) !== undefined;
    const has = deps.db.prepare<{ n: number }>('SELECT COUNT(*) AS n FROM context_items WHERE app_id = ?').get(appId);
    const leftover = !installed && leftoverAppDirs(rt.appsDir, () => false).some((d) => d.id === appId);
    if (!installed && !has?.n && !leftover) return { deleted: 0, found: false };
    const deleted = purgeContext({ appId, sourceGone: !installed });
    if (!installed) safeRemoveAppPath(rt.appsDir, appId);
    repo.audit('user', 'app.data_purge', appId, { deleted, installed });
    log.info('app data deleted', { app: appId, deleted });
    return { deleted, found: true };
  };

  const removeConnectionUnlocked = async (id: string, o: { purgeData?: boolean } = {}) => {
    const conn = repo.connection(id);
    if (!conn) return false;
    await supervisor.stop(id);
    await foreground.restart(id);
    unscheduleConnection(rt, id);
    repo.deleteTools({ connectionId: id });
    if (conn.vault_ref) await vault.delete(conn.vault_ref);
    const card = deps.cards.active().find((c) => c.dedupe_key === signInCardKey(id));
    if (card) deps.cards.remove(card.id);
    repo.deleteConnection(id);
    if (o.purgeData) {
      try {
        purgeContext({ appId: conn.app_id, connectionId: id, sourceGone: true });
      } catch {
        // logged; the connection is gone either way, and its data can be deleted later (purgeData)
      }
      safeRemoveAppPath(rt.appsDir, conn.app_id, 'data', 'connections', id);
    }
    repo.audit('user', 'app.connection_remove', id, { app_id: conn.app_id, purge_data: !!o.purgeData });
    notifyConvo(rt, (c) => c.removed({ appId: conn.app_id, connectionId: id }));
    return true;
  };

  const removeConnection = async (id: string, o: { purgeData?: boolean } = {}) => {
    const conn = repo.connection(id);
    if (!conn) return false;
    return appLock(conn.app_id, () => removeConnectionUnlocked(id, o));
  };

  const uninstall = async (appId: string, o: { purgeData?: boolean } = {}) =>
    appLock(appId, async () => {
      const app = repo.app(appId);
      if (!app) return false;
      for (const c of repo.connections(appId)) await removeConnectionUnlocked(c.id, o);
      const runtime = repo.runtime(appId);
      if (runtime?.runner === 'podman' && rt.runners.podman) {
        await rt.runners.podman.removeAppContainers(appId).catch(() => undefined);
        if (runtime.image_ref) await rt.runners.podman.removeImage(runtime.image_ref).catch(() => undefined);
      }
      repo.deleteTools({ appId });
      removeSkills(rt, appId);
      repo.deleteApp(appId);
      if (o.purgeData) {
        try {
          purgeContext({ appId, sourceGone: true });
        } catch {
          // logged; the app is gone either way, and its data can be deleted later (purgeData)
        }
        safeRemoveAppPath(rt.appsDir, appId);
      } else {
        safeRemoveAppPath(rt.appsDir, appId, 'src');
      }
      repo.audit('user', 'app.uninstall', appId, { purge_data: !!o.purgeData });
      notifyConvo(rt, (c) => c.removed({ appId }));
      log.info('app uninstalled', { app: appId, purge_data: !!o.purgeData });
      return true;
    });

  const mod: AppsModule = {
    runtime: rt,
    repo,
    installer,
    catalog,
    updater,
    pool,
    foreground,
    ...(contextSocket ? { contextSocket } : {}),
    vault,
    runCycle: (id, signal) => runCycle(rt, id, signal),
    callTool: (name, args, ctx) => callAppTool(rt, name, args, ctx),
    connections: (appId) => repo.connections(appId),
    apps: () => repo.apps(),
    install: (req) => installer.start(req),
    async updateConnection(id, u) {
      const initial = repo.connection(id);
      if (!initial) return undefined;
      return appLock(initial.app_id, async () => {
        const conn = repo.connection(id);
        if (!conn) return undefined;
        if (u.label !== undefined && repo.labelTaken(conn.app_id, u.label, id)) {
          throw new InstallError(`another ${conn.app_id} connection is already called "${u.label}"`, 'conflict');
        }
        repo.updateConnection(id, u);
        repo.audit('user', 'app.connection_update', id, { ...u });
        if (u.label !== undefined && u.label !== conn.label) {
          // Qualified tool names embed the label.
          const next = repo.connection(id)!;
          try {
            await discoverTools(rt, id);
          } catch (err) {
            log.warn('re-indexing after rename failed', { connection: id, err: String(err) });
          }
          const sched = repo.state(id)?.schedule_id;
          const name = repo.app(conn.app_id)?.name ?? conn.app_id;
          if (sched) scheduleConnection(rt, next, name);
        }
        return repo.connection(id);
      });
    },
    removeConnection,
    uninstall,
    dataSources,
    purgeData,
    discoverTools: (id) => discoverTools(rt, id),
    findTools: (q, o) => findTools(rt, q, o),
    submitContext,
    globalPermission: () => ({
      permission: deps.settings.get('global_permission'),
      auto_pay_under_usd: deps.settings.get('auto_pay_under_usd'),
    }),
    setGlobalPermission(p) {
      deps.settings.set('global_permission', p.permission);
      if (p.auto_pay_under_usd !== undefined) deps.settings.set('auto_pay_under_usd', p.auto_pay_under_usd);
      repo.audit('user', 'permissions.global', null, { ...p });
      return mod.globalPermission();
    },
    async close() {
      await installer.idle();
      await supervisor.stopAll();
      await pool.closeAll();
      await foreground.stopAll();
      await contextSocket?.close();
    },
  };
  instances.set(deps.jobs, mod);
  // Supervised `always` processes resume after a restart.
  supervisor.syncAll();
  // Built-in apps re-index their tools once after start so upgraded boxes pick up updated tool
  // schemas/descriptions (and remote MCP presets re-list their servers' tools). Through the job
  // queue, so nothing runs before core starts it and failures stay in the job log.
  for (const [id, b] of rt.builtins) {
    if ((!b.discover && !b.foreground) || !repo.app(id)) continue;
    try {
      deps.jobs.enqueue(JOB_TYPES.toolIndexRefresh, { app_id: id }, { dedupeKey: `tool-index:${id}` });
    } catch (err) {
      log.warn('could not queue built-in tool discovery', { app: id, err: String(err) });
    }
  }
  log.debug('apps ready', {
    builtins: rt.builtins.size,
    podman: !!podman,
    apps_dir: rt.appsDir,
    data_dir_exists: existsSync(appDataDir(rt, '')),
  });
  return mod;
}

/** Routes (§3.4 Apps). */
export function http(deps: AppsModuleDeps & { apps?: AppsModule }): Hono {
  const m = deps.apps ?? createApps(deps);
  return createAppsHttp({
    catalog: (q) => m.catalog.list(q),
    apps: () => m.apps(),
    install: (req) => m.install(req),
    uploadBundle: async (archive) => storeBundle(m.runtime.appsDir, archive),
    session: (id) => m.installer.get(id),
    answer: (id, a) => m.installer.answer(id, a),
    cancel: (id) => m.installer.cancel(id),
    settled: (id) => m.installer.settled(id),
    update: (req) => m.installer.update(req),
    updateInfo: (id) => m.installer.updateInfo(id),
    uninstall: (id, o) => m.uninstall(id, o),
    connections: (appId) => (m.repo.app(appId) ? m.repo.connections(appId) : undefined),
    addConnection: (appId, label) => m.installer.addConnection(appId, label),
    updateConnection: (id, u) => m.updateConnection(id, u),
    reconnect: (id) => m.installer.reconnect(id),
    removeConnection: (id, o) => m.removeConnection(id, o),
    dataSources: () => m.dataSources(),
    purgeData: (t) => m.purgeData(t),
    oauthCallback: (q) => m.installer.oauthCallback(q),
    submitContext: (token, body) => m.submitContext(token, body),
    getGlobalPermission: () => m.globalPermission(),
    setGlobalPermission: (p) => m.setGlobalPermission(p),
    clientMetadata: () =>
      m.runtime.clientMetadataUrl && isPublicRedirectUri(m.runtime.redirectUri)
        ? {
            client_id: m.runtime.clientMetadataUrl,
            client_name: 'opentruffle',
            redirect_uris: [m.runtime.redirectUri],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
          }
        : null,
    ...(deps.httpWaitMs !== undefined ? { waitMs: deps.httpWaitMs } : {}),
  });
}

/** `app_search`, `app_install`, `app_uninstall`, `connection_status` (§4.2). */
export function tools(deps: AppsModuleDeps & { apps?: AppsModule }): ToolProvider {
  const m = deps.apps ?? createApps(deps);
  return appsToolProvider({
    rt: m.runtime,
    search: (q) => m.catalog.list(q),
    async install(source) {
      const s = await m.installer.start({ source });
      const settled = (await m.installer.settled(s.id)) ?? s;
      return {
        status: settled.status,
        app_id: settled.app_id,
        app_name: settled.manifest?.name ?? settled.app_id,
        connection_id: settled.connection_id,
        error: settled.error,
        session_id: settled.id,
        prompt_type: settled.prompt?.type ?? null,
      };
    },
    uninstall: async (id) => {
      await m.uninstall(id);
    },
  });
}
