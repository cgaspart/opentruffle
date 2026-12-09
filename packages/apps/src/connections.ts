import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  type App,
  AppManifest,
  type AppManifestParsed,
  type AppSource,
  type AppsDeps,
  type BuiltinApp,
  type Connection,
  type ConnectionCtx,
  type ConnectionStatus,
  type ConnectionUpdate,
  hasUnofficialCategory,
  type JSONSchema,
  type OAuthTokens,
  type PermissionLevel,
  type SqlDb,
  type ToolAnnotations,
  type ToolIndexEntry,
  type Vault,
} from '@opentruffle/shared';
import type { AppsConvoPort } from './convo.js';
import { labelKey } from './manifest.js';
import { McpAuthError, type McpPool } from './mcp-manager.js';
import { OAuthError, type OAuthHttp, type OAuthPlan, refreshTokens, tokenExpired } from './oauth.js';
import type { Exec } from './runners/exec.js';
import type { PodmanRunner } from './runners/podman.js';
import type { AppRunner, ForegroundHandle } from './runners/types.js';

// ---------------------------------------------------------------------------
// Apps, connections and their runtime state (§3.3 apps/connections/tool_index, A5, A11, A12).
// ---------------------------------------------------------------------------

export type RunnerKind = 'builtin' | 'podman' | 'process' | 'remote';

export interface AppRuntimeRow {
  app_id: string;
  runner: RunnerKind;
  source_ref: string | null;
  image_ref: string | null;
  source_dir: string | null;
  /** `{foreground_command?, explicit_permission, update_strategy?}` (manifest extensions, see manifest.ts). */
  install_config: {
    foreground_command?: string[];
    explicit_permission?: boolean;
    update_strategy?: 'catalog' | 'oci' | 'none';
    /**
     * The catalog's `unofficial` flag when the app was installed or redeployed from the catalog
     * (the signed index may set it over the manifest categories). `App.unofficial` uses it so
     * the badge does not change on install; absent for other sources.
     */
    unofficial?: boolean;
  };
  latest_digest: string | null;
  checked_at: number | null;
  updated_at: number;
}

export interface ConnectionStateRow {
  connection_id: string;
  cursor: string | null;
  schedule_id: string | null;
  token_hash: string | null;
  last_cycle_at: number | null;
  last_cycle_status: string | null;
  last_error: string | null;
  /** Non-secret answers from `text` install steps, by step id. */
  config: Record<string, string>;
  updated_at: number;
}

/**
 * The vault record behind `connections.vault_ref` (shared ConnectionSecrets plus the app token).
 * `client.registration` holds the OAuth plan needed to refresh tokens later.
 */
export interface StoredSecrets {
  oauth?: OAuthTokens;
  client?: { client_id: string; client_secret?: string; registration?: StoredOAuthPlan };
  values: Record<string, string>;
  /** Token apps use for `POST /api/apps/context` (hash in app_connection_state.token_hash). */
  app_token?: string;
}

export type StoredOAuthPlan = Pick<OAuthPlan, 'tokenUrl' | 'issuer' | 'resource' | 'tokenAuthMethod' | 'scopes'>;

interface AppRow {
  id: string;
  name: string;
  version: string;
  source: AppSource;
  manifest: string;
  image_digest: string | null;
  enabled: number;
  installed_at: number;
  updated_at: number;
  connection_count?: number;
  /** `app_runtime.install_config` (LEFT JOIN; null without a runtime row). */
  runtime_config?: string | null;
}

/** The catalog's recorded flag wins; otherwise the manifest categories decide (as the catalog does). */
const appUnofficial = (r: AppRow, manifest: App['manifest']): boolean => {
  if (r.runtime_config) {
    try {
      const flag = (JSON.parse(r.runtime_config) as AppRuntimeRow['install_config']).unofficial;
      if (typeof flag === 'boolean') return flag;
    } catch {
      // a broken runtime row falls back to the manifest
    }
  }
  return hasUnofficialCategory(manifest.categories);
};

interface ConnectionRow {
  id: string;
  app_id: string;
  label: string;
  account_hint: string | null;
  permission: PermissionLevel;
  review_notes: string | null;
  allow_proactive_writes: number;
  vault_ref: string | null;
  status: ConnectionStatus;
  consecutive_auth_failures: number;
  created_at: number;
}

const toApp = (r: AppRow): App => {
  const manifest = AppManifest.parse(JSON.parse(r.manifest));
  return {
    id: r.id,
    name: r.name,
    version: r.version,
    source: r.source,
    manifest,
    image_digest: r.image_digest,
    enabled: r.enabled === 1,
    installed_at: r.installed_at,
    updated_at: r.updated_at,
    ...(r.connection_count !== undefined ? { connection_count: r.connection_count } : {}),
    unofficial: appUnofficial(r, manifest),
  };
};

const toConnection = (r: ConnectionRow): Connection => ({
  ...r,
  allow_proactive_writes: r.allow_proactive_writes === 1,
});

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
export const newAppToken = () => `ot_app_${randomBytes(32).toString('base64url')}`;

/** Thin SQL layer over the apps tables. Synchronous like better-sqlite3. */
export function createAppsRepo(db: SqlDb, now: () => number) {
  const repo = {
    // --- apps ---
    app(id: string): App | undefined {
      const r = db
        .prepare<AppRow>(
          'SELECT a.*, r.install_config AS runtime_config FROM apps a LEFT JOIN app_runtime r ON r.app_id = a.id WHERE a.id = ?',
        )
        .get(id);
      return r ? toApp(r) : undefined;
    },
    apps(): App[] {
      return db
        .prepare<AppRow>(
          'SELECT a.*, (SELECT COUNT(*) FROM connections c WHERE c.app_id = a.id) AS connection_count, r.install_config AS runtime_config FROM apps a LEFT JOIN app_runtime r ON r.app_id = a.id ORDER BY a.name COLLATE NOCASE',
        )
        .all()
        .map(toApp);
    },
    manifest(id: string): AppManifestParsed | undefined {
      const r = db.prepare<{ manifest: string }>('SELECT manifest FROM apps WHERE id = ?').get(id);
      return r ? AppManifest.parse(JSON.parse(r.manifest)) : undefined;
    },
    insertApp(a: {
      id: string;
      name: string;
      version: string;
      source: AppSource;
      manifest: AppManifestParsed;
      image_digest: string | null;
    }) {
      const t = now();
      db.prepare(
        'INSERT INTO apps(id, name, version, source, manifest, image_digest, enabled, installed_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
      ).run(a.id, a.name, a.version, a.source, JSON.stringify(a.manifest), a.image_digest, t, t);
    },
    updateApp(
      id: string,
      p: {
        version?: string;
        manifest?: AppManifestParsed;
        image_digest?: string | null;
        enabled?: boolean;
        name?: string;
        /** Where the code now comes from (a redeploy may move a local app into a container). */
        source?: AppSource;
      },
    ) {
      const cur = db.prepare<AppRow>('SELECT * FROM apps WHERE id = ?').get(id);
      if (!cur) return;
      db.prepare(
        'UPDATE apps SET name = ?, source = ?, version = ?, manifest = ?, image_digest = ?, enabled = ?, updated_at = ? WHERE id = ?',
      ).run(
        p.name ?? cur.name,
        p.source ?? cur.source,
        p.version ?? cur.version,
        p.manifest ? JSON.stringify(p.manifest) : cur.manifest,
        p.image_digest !== undefined ? p.image_digest : cur.image_digest,
        p.enabled === undefined ? cur.enabled : p.enabled ? 1 : 0,
        now(),
        id,
      );
    },
    deleteApp(id: string) {
      db.prepare('DELETE FROM apps WHERE id = ?').run(id);
    },

    // --- runtime ---
    runtime(appId: string): AppRuntimeRow | undefined {
      const r = db
        .prepare<Omit<AppRuntimeRow, 'install_config'> & { install_config: string }>(
          'SELECT * FROM app_runtime WHERE app_id = ?',
        )
        .get(appId);
      return r ? { ...r, install_config: JSON.parse(r.install_config) } : undefined;
    },
    upsertRuntime(
      r: Omit<AppRuntimeRow, 'updated_at' | 'latest_digest' | 'checked_at'> &
        Partial<Pick<AppRuntimeRow, 'latest_digest' | 'checked_at'>>,
    ) {
      const setLatest = 'latest_digest' in r && r.latest_digest !== undefined;
      const setChecked = 'checked_at' in r && r.checked_at !== undefined;
      db.prepare(
        `INSERT INTO app_runtime(app_id, runner, source_ref, image_ref, source_dir, install_config, latest_digest, checked_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(app_id) DO UPDATE SET runner = excluded.runner, source_ref = excluded.source_ref, image_ref = excluded.image_ref,
           source_dir = excluded.source_dir, install_config = excluded.install_config,
           latest_digest = ${setLatest ? 'excluded.latest_digest' : 'app_runtime.latest_digest'},
           checked_at = ${setChecked ? 'excluded.checked_at' : 'app_runtime.checked_at'}, updated_at = excluded.updated_at`,
      ).run(
        r.app_id,
        r.runner,
        r.source_ref,
        r.image_ref,
        r.source_dir,
        JSON.stringify(r.install_config),
        r.latest_digest ?? null,
        r.checked_at ?? null,
        now(),
      );
    },
    markChecked(appId: string, latestDigest: string | null) {
      db.prepare('UPDATE app_runtime SET latest_digest = ?, checked_at = ?, updated_at = ? WHERE app_id = ?').run(
        latestDigest,
        now(),
        now(),
        appId,
      );
    },

    // --- connections ---
    connection(id: string): Connection | undefined {
      const r = db.prepare<ConnectionRow>('SELECT * FROM connections WHERE id = ?').get(id);
      return r ? toConnection(r) : undefined;
    },
    connections(appId?: string): Connection[] {
      const rows = appId
        ? db.prepare<ConnectionRow>('SELECT * FROM connections WHERE app_id = ? ORDER BY created_at, id').all(appId)
        : db.prepare<ConnectionRow>('SELECT * FROM connections ORDER BY app_id, created_at, id').all();
      return rows.map(toConnection);
    },
    insertConnection(c: {
      id: string;
      app_id: string;
      label: string;
      account_hint?: string | null;
      permission: PermissionLevel;
      vault_ref: string;
    }) {
      db.prepare(
        'INSERT INTO connections(id, app_id, label, account_hint, permission, vault_ref, status, consecutive_auth_failures, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)',
      ).run(c.id, c.app_id, c.label, c.account_hint ?? null, c.permission, c.vault_ref, 'ok', now());
      db.prepare(
        'INSERT INTO app_connection_state(connection_id, updated_at) VALUES (?, ?) ON CONFLICT DO NOTHING',
      ).run(c.id, now());
    },
    updateConnection(id: string, u: ConnectionUpdate & { account_hint?: string | null }) {
      const sets: string[] = [];
      const vals: unknown[] = [];
      if (u.label !== undefined) sets.push('label = ?') && vals.push(u.label);
      if (u.permission !== undefined) sets.push('permission = ?') && vals.push(u.permission);
      if (u.review_notes !== undefined) sets.push('review_notes = ?') && vals.push(u.review_notes);
      if (u.allow_proactive_writes !== undefined)
        sets.push('allow_proactive_writes = ?') && vals.push(u.allow_proactive_writes ? 1 : 0);
      if (u.account_hint !== undefined) sets.push('account_hint = ?') && vals.push(u.account_hint);
      if (sets.length) db.prepare(`UPDATE connections SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
    },
    setStatus(id: string, status: ConnectionStatus, failures?: number) {
      if (failures === undefined) db.prepare('UPDATE connections SET status = ? WHERE id = ?').run(status, id);
      else
        db.prepare('UPDATE connections SET status = ?, consecutive_auth_failures = ? WHERE id = ?').run(
          status,
          failures,
          id,
        );
    },
    /** Atomically bump the failure counter; returns the new count. */
    incrementAuthFailures(id: string): number {
      db.prepare('UPDATE connections SET consecutive_auth_failures = consecutive_auth_failures + 1 WHERE id = ?').run(
        id,
      );
      return (
        db.prepare<{ n: number }>('SELECT consecutive_auth_failures AS n FROM connections WHERE id = ?').get(id)?.n ?? 0
      );
    },
    deleteConnection(id: string) {
      db.prepare('DELETE FROM connections WHERE id = ?').run(id);
    },
    labelTaken(appId: string, label: string, exceptId?: string): boolean {
      const rows = db
        .prepare<{ id: string; label: string }>('SELECT id, label FROM connections WHERE app_id = ?')
        .all(appId);
      // Labels are compared the way qualified tool names use them (`Work Mail` = `work-mail`).
      const key = labelKey(label);
      return rows.some((r) => r.id !== exceptId && labelKey(r.label) === key);
    },

    // --- connection state ---
    state(id: string): ConnectionStateRow | undefined {
      const r = db
        .prepare<Omit<ConnectionStateRow, 'config'> & { config: string }>(
          'SELECT * FROM app_connection_state WHERE connection_id = ?',
        )
        .get(id);
      return r ? { ...r, config: JSON.parse(r.config) } : undefined;
    },
    patchState(id: string, p: Partial<Omit<ConnectionStateRow, 'connection_id' | 'updated_at'>>) {
      const cur = repo.state(id);
      if (!cur) return;
      const next = { ...cur, ...p };
      db.prepare(
        'UPDATE app_connection_state SET cursor = ?, schedule_id = ?, token_hash = ?, last_cycle_at = ?, last_cycle_status = ?, last_error = ?, config = ?, updated_at = ? WHERE connection_id = ?',
      ).run(
        next.cursor,
        next.schedule_id,
        next.token_hash,
        next.last_cycle_at,
        next.last_cycle_status,
        next.last_error,
        JSON.stringify(next.config),
        now(),
        id,
      );
    },
    connectionByToken(token: string): Connection | undefined {
      const r = db
        .prepare<ConnectionRow>(
          'SELECT c.* FROM app_connection_state s JOIN connections c ON c.id = s.connection_id WHERE s.token_hash = ?',
        )
        .get(hashToken(token));
      return r ? toConnection(r) : undefined;
    },

    // --- tool index ---
    tool(qualifiedName: string): ToolIndexEntry | undefined {
      const r = db
        .prepare<{
          qualified_name: string;
          app_id: string;
          connection_id: string | null;
          name: string;
          description: string;
          input_schema: string;
          annotations: string;
          icon: string | null;
          updated_at: number;
        }>('SELECT * FROM tool_index WHERE qualified_name = ?')
        .get(qualifiedName);
      return r
        ? {
            ...r,
            input_schema: JSON.parse(r.input_schema) as JSONSchema,
            annotations: JSON.parse(r.annotations) as ToolAnnotations,
          }
        : undefined;
    },
    tools(filter: { appId?: string; connectionId?: string } = {}): ToolIndexEntry[] {
      const where: string[] = [];
      const vals: unknown[] = [];
      if (filter.appId) where.push('app_id = ?') && vals.push(filter.appId);
      if (filter.connectionId) where.push('connection_id = ?') && vals.push(filter.connectionId);
      return db
        .prepare<{
          qualified_name: string;
          app_id: string;
          connection_id: string | null;
          name: string;
          description: string;
          input_schema: string;
          annotations: string;
          icon: string | null;
          updated_at: number;
        }>(`SELECT * FROM tool_index ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY qualified_name`)
        .all(...vals)
        .map((r) => ({
          ...r,
          input_schema: JSON.parse(r.input_schema) as JSONSchema,
          annotations: JSON.parse(r.annotations) as ToolAnnotations,
        }));
    },
    replaceTools(appId: string, connectionId: string, entries: Omit<ToolIndexEntry, 'updated_at'>[]) {
      const t = now();
      db.transaction(() => {
        const old = db
          .prepare<{ qualified_name: string }>('SELECT qualified_name FROM tool_index WHERE connection_id = ?')
          .all(connectionId);
        db.prepare('DELETE FROM tool_index WHERE connection_id = ?').run(connectionId);
        // Never let one connection's tools silently take over another connection's names.
        const owner = db.prepare<{ connection_id: string | null }>(
          'SELECT connection_id FROM tool_index WHERE qualified_name = ?',
        );
        for (const e of entries) {
          const other = owner.get(e.qualified_name);
          if (other && other.connection_id !== connectionId) {
            throw new Error(`tool name ${e.qualified_name} is already used by another connection`);
          }
        }
        const ins = db.prepare(
          'INSERT INTO tool_index(qualified_name, app_id, connection_id, name, description, input_schema, annotations, icon, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        );
        for (const e of entries) {
          ins.run(
            e.qualified_name,
            appId,
            connectionId,
            e.name,
            e.description,
            JSON.stringify(e.input_schema),
            JSON.stringify(e.annotations),
            e.icon,
            t,
          );
        }
        const keep = new Set(entries.map((e) => e.qualified_name));
        const delEmb = db.prepare('DELETE FROM app_tool_embeddings WHERE qualified_name = ?');
        for (const o of old) if (!keep.has(o.qualified_name)) delEmb.run(o.qualified_name);
      })();
    },
    deleteTools(filter: { appId?: string; connectionId?: string }) {
      const col = filter.connectionId ? 'connection_id' : 'app_id';
      const val = filter.connectionId ?? filter.appId;
      db.prepare(
        `DELETE FROM app_tool_embeddings WHERE qualified_name IN (SELECT qualified_name FROM tool_index WHERE ${col} = ?)`,
      ).run(val);
      db.prepare(`DELETE FROM tool_index WHERE ${col} = ?`).run(val);
    },
    embedding(qualifiedName: string): { text_hash: string } | undefined {
      return db
        .prepare<{ text_hash: string }>('SELECT text_hash FROM app_tool_embeddings WHERE qualified_name = ?')
        .get(qualifiedName);
    },
    embeddingVector(qualifiedName: string): Float32Array | undefined {
      const r = db
        .prepare<{ embedding: Buffer; dim: number }>(
          'SELECT embedding, dim FROM app_tool_embeddings WHERE qualified_name = ?',
        )
        .get(qualifiedName);
      if (!r) return undefined;
      // Copy into a fresh, 4-byte aligned buffer.
      const bytes = new Uint8Array(r.embedding);
      return new Float32Array(bytes.buffer, 0, Math.min(r.dim, Math.floor(bytes.byteLength / 4)));
    },
    putEmbedding(qualifiedName: string, vec: Float32Array, textHash: string) {
      db.prepare(
        'INSERT OR REPLACE INTO app_tool_embeddings(qualified_name, dim, embedding, text_hash, updated_at) VALUES (?, ?, ?, ?, ?)',
      ).run(qualifiedName, vec.length, Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength), textHash, now());
    },

    audit(actor: string, action: string, target: string | null, details?: Record<string, unknown>) {
      db.prepare('INSERT INTO audit_log(ts, actor, action, target, details) VALUES (?, ?, ?, ?, ?)').run(
        now(),
        actor,
        action,
        target,
        details ? JSON.stringify(details) : null,
      );
    },
  };
  return repo;
}

export type AppsRepo = ReturnType<typeof createAppsRepo>;

// ---------------------------------------------------------------------------
// Shared runtime context passed between the apps modules.
// ---------------------------------------------------------------------------

export interface AppsRuntime {
  deps: AppsDeps;
  db: SqlDb;
  repo: AppsRepo;
  vault: Vault;
  fetch: typeof fetch;
  exec: Exec;
  http: OAuthHttp;
  /** `<data_dir>/apps`. */
  appsDir: string;
  /** Redirect URI registered with OAuth providers (`<public>/api/oauth/callback`). */
  redirectUri: string;
  /** Base URL apps use to reach core (`POST /api/apps/context`). */
  coreUrl: { process: string; container: string };
  /** Public URL of our client ID metadata document, when the box is reachable by authorization servers. */
  clientMetadataUrl?: string;
  runners: { process: AppRunner; podman?: PodmanRunner };
  pool: McpPool;
  foreground: ForegroundRegistry;
  builtins: Map<string, BuiltinApp>;
  /** Record an auth failure (A5); returns true when it flipped the connection to needs_auth. */
  authFailed(connectionId: string, detail?: string): Promise<boolean>;
  /** A connection authenticated fine again: reset the counter (and leave needs_auth if set). */
  authOk(connectionId: string): Promise<void>;
  /** Long-running background processes (`default_schedule: {kind: always}`). */
  supervisor: BackgroundSupervisor;
  /** Convo's inline setup and sign-in prompts (AppsOptions.convo); absent → nothing to tell. */
  convo?: AppsConvoPort;
  /** Per-runtime single-flight OAuth refresh table keyed by vault ref. */
  refreshing?: Map<string, RefreshSlot>;
  /** Per-app async mutex serialising redeploy, auto-update, uninstall and connection mutations. */
  withAppLock?<T>(appId: string, fn: () => Promise<T>): Promise<T>;
}

const fallbackAppLocks = new WeakMap<object, Map<string, Promise<void>>>();

/** Create a per-appId FIFO async lock function. */
export function createAppLocker(): <T>(appId: string, fn: () => Promise<T>) => Promise<T> {
  const queues = new Map<string, Promise<void>>();
  return async <T>(appId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = queues.get(appId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = prev.then(() => gate);
    queues.set(appId, next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (queues.get(appId) === next) queues.delete(appId);
    }
  };
}

/** Run `fn` exclusively for `appId` across installer, updater, uninstall and connection mutations. */
export function withAppLock<T>(
  rt: Pick<AppsRuntime, 'db'> & Partial<Pick<AppsRuntime, 'withAppLock'>>,
  appId: string,
  fn: () => Promise<T>,
): Promise<T> {
  if (rt.withAppLock) return rt.withAppLock(appId, fn);
  let queues = fallbackAppLocks.get(rt.db);
  if (!queues) {
    queues = new Map();
    fallbackAppLocks.set(rt.db, queues);
  }
  const map = queues;
  return (async () => {
    const prev = map.get(appId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = prev.then(() => gate);
    map.set(appId, next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (map.get(appId) === next) map.delete(appId);
    }
  })();
}

export interface RefreshSlot {
  promise: Promise<OAuthTokens | undefined>;
  force: boolean;
}

export interface BackgroundSupervisor {
  /** Start the connection's supervised process unless it is already running. */
  ensure(connectionId: string): void;
  /** Stop it (unscheduled, removed, needs_auth) and wait until it exited. */
  stop(connectionId: string): Promise<void>;
  /** Restart it with fresh code/credentials if it is running. */
  restart(connectionId: string): Promise<void>;
  /** Start every connection that should be supervised (boot). */
  syncAll(): void;
  stopAll(): Promise<void>;
  running(): string[];
}

/** An OAuth refresh the authorization server rejected (as opposed to a network error). */
export const isRejectedRefresh = (err: unknown): err is OAuthError =>
  err instanceof OAuthError && err.code !== undefined;

export interface ForegroundRegistry {
  /** Start (or reuse) a connection's foreground server; `release()` arms the idle stop. */
  acquire(connectionId: string): Promise<{ url: string; internalUrl?: string; release(): Promise<void> }>;
  /** Stop a connection's server now (credentials rotated, app updated, connection removed). */
  restart(connectionId: string): Promise<void>;
  stopAll(): Promise<void>;
  running(): string[];
}

export const appDataDir = (rt: Pick<AppsRuntime, 'appsDir'>, appId: string) => join(rt.appsDir, appId, 'data');
export const connectionDataDir = (rt: Pick<AppsRuntime, 'appsDir'>, appId: string, connectionId: string) =>
  join(rt.appsDir, appId, 'data', 'connections', connectionId);

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

export async function loadSecrets(
  rt: Pick<AppsRuntime, 'vault'>,
  conn: Pick<Connection, 'vault_ref'>,
): Promise<StoredSecrets> {
  if (!conn.vault_ref) return { values: {} };
  const rec = (await rt.vault.get(conn.vault_ref)) as Partial<StoredSecrets> | null;
  return { values: {}, ...(rec ?? {}) } as StoredSecrets;
}

const fallbackRefreshing = new WeakMap<object, Map<string, RefreshSlot>>();

function refreshingMap(
  rt: Pick<AppsRuntime, 'vault'> & Partial<Pick<AppsRuntime, 'refreshing'>>,
): Map<string, RefreshSlot> {
  if (rt.refreshing) return rt.refreshing;
  let m = fallbackRefreshing.get(rt.vault);
  if (!m) {
    m = new Map();
    fallbackRefreshing.set(rt.vault, m);
  }
  return m;
}

/**
 * The connection's OAuth tokens, refreshed when they expire within `skewMs`. Throws OAuthError
 * when the refresh is rejected (the caller counts that as an auth failure).
 */
export async function freshTokens(
  rt: Pick<AppsRuntime, 'vault' | 'http'> & Partial<Pick<AppsRuntime, 'refreshing'>>,
  conn: Pick<Connection, 'vault_ref'>,
  o: { force?: boolean; skewMs?: number } = {},
): Promise<OAuthTokens | undefined> {
  const key = conn.vault_ref;
  if (!key) return undefined;
  const map = refreshingMap(rt);
  for (;;) {
    // Acquire single-flight BEFORE loadSecrets so concurrent callers never read the same
    // expiring token and send duplicate rotated refresh tokens.
    const inflight = map.get(key);
    if (inflight) {
      if (!o.force || inflight.force) return inflight.promise;
      await inflight.promise.catch(() => undefined);
      continue;
    }
    const slot: RefreshSlot = {
      force: !!o.force,
      promise: (async (): Promise<OAuthTokens | undefined> => {
        const s = await loadSecrets(rt, conn);
        if (!s.oauth) return undefined;
        if (!o.force && !tokenExpired(s.oauth, rt.http.now(), o.skewMs)) return s.oauth;
        const client = s.client;
        const registration = client?.registration;
        if (!client || !registration || !s.oauth.refresh_token) {
          if (!o.force && s.oauth.expires_at === undefined) return s.oauth;
          throw new OAuthError('the access token expired and cannot be refreshed', 'invalid_grant');
        }
        return refreshNow(rt, conn, s.oauth, { ...client, registration });
      })().finally(() => {
        if (map.get(key) === slot) map.delete(key);
      }),
    };
    map.set(key, slot);
    return slot.promise;
  }
}

async function refreshNow(
  rt: Pick<AppsRuntime, 'vault' | 'http'>,
  conn: Pick<Connection, 'vault_ref'>,
  tokens: OAuthTokens,
  client: NonNullable<StoredSecrets['client']> & { registration: StoredOAuthPlan },
): Promise<OAuthTokens> {
  const plan = client.registration;
  const next = await refreshTokens(
    {
      tokenUrl: plan.tokenUrl,
      client: {
        client_id: client.client_id,
        ...(client.client_secret ? { client_secret: client.client_secret } : {}),
      },
      tokenAuthMethod: plan.tokenAuthMethod,
      ...(plan.issuer ? { issuer: plan.issuer } : {}),
      ...(plan.resource ? { resource: plan.resource } : {}),
    },
    tokens,
    rt.http,
  );
  // Re-read the raw vault record: abort writing if the connection was deleted (never resurrect)
  // or if a concurrent reconnect replaced the OAuth tokens while we were refreshing.
  const rawCurrent = (await rt.vault.get(conn.vault_ref!)) as Partial<StoredSecrets> | null;
  if (!rawCurrent) return next;
  if (
    rawCurrent.oauth &&
    (rawCurrent.oauth.access_token !== tokens.access_token || rawCurrent.oauth.refresh_token !== tokens.refresh_token)
  ) {
    return rawCurrent.oauth;
  }
  const current: StoredSecrets = { values: {}, ...rawCurrent };
  await rt.vault.put(conn.vault_ref!, { ...current, oauth: next } as unknown as Record<string, unknown>);
  return next;
}

const envKey = (prefix: string, id: string) => `${prefix}${id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;

/** Environment for an app process/container (see docs/app-sdk.md "Environment"). */
export async function appEnv(
  rt: AppsRuntime,
  appId: string,
  connection: Connection | null,
  o: { container: boolean; mcpUrl?: string },
): Promise<Record<string, string>> {
  const env: Record<string, string> = {
    OT_APP_ID: appId,
    OT_CORE_URL: o.container ? rt.coreUrl.container : rt.coreUrl.process,
  };
  if (o.mcpUrl) env.OT_MCP_URL = o.mcpUrl;
  if (!connection) return env;
  env.OT_CONNECTION_ID = connection.id;
  env.OT_CONNECTION_LABEL = connection.label;
  const state = rt.repo.state(connection.id);
  for (const [k, v] of Object.entries(state?.config ?? {})) env[envKey('OT_CONFIG_', k)] = v;
  const secrets = await loadSecrets(rt, connection);
  for (const [k, v] of Object.entries(secrets.values)) env[envKey('OT_SECRET_', k)] = v;
  if (secrets.app_token) env.OT_APP_TOKEN = secrets.app_token;
  const tokens = secrets.oauth ? await freshTokens(rt, connection, { skewMs: 5 * 60_000 }) : undefined;
  if (tokens) {
    env.OT_OAUTH_ACCESS_TOKEN = tokens.access_token;
    env.OT_OAUTH_TOKEN_TYPE = tokens.token_type;
    if (tokens.expires_at) env.OT_OAUTH_EXPIRES_AT = String(tokens.expires_at);
  }
  return env;
}

/** The `ConnectionCtx` handed to built-in apps. */
export function connectionCtx(rt: AppsRuntime, connection: Connection, app: BuiltinApp): ConnectionCtx {
  const log = rt.deps.log.child({ app: connection.app_id, connection: connection.id });
  return {
    appId: connection.app_id,
    connectionId: connection.id,
    label: connection.label,
    async secret(key) {
      const s = await loadSecrets(rt, connection);
      if (key === 'access_token' && s.oauth) return (await freshTokens(rt, connection))?.access_token;
      if (key === 'refresh_token') return s.oauth?.refresh_token;
      if (key === 'client_id') return s.client?.client_id ?? s.values.client_id;
      if (key === 'client_secret') return s.client?.client_secret ?? s.values.client_secret;
      return s.values[key] ?? rt.repo.state(connection.id)?.config[key];
    },
    cursor: {
      get: () => rt.repo.state(connection.id)?.cursor ?? undefined,
      set: (v) => rt.repo.patchState(connection.id, { cursor: v }),
    },
    authFailed(detail) {
      void rt.authFailed(connection.id, detail);
    },
    dataDir: connectionDataDir(rt, app.manifest.bundle_id, connection.id),
    log,
    fetch: rt.fetch,
    ...(rt.deps.attachments ? { attachments: rt.deps.attachments } : {}),
  };
}

// ---------------------------------------------------------------------------
// Foreground servers (container or process), started on demand and stopped when idle.
// ---------------------------------------------------------------------------

/** Longest delay handed to a single timer (one day; Node's limit is 2^31-1 ms). */
const MAX_TIMER_MS = 24 * 3600_000;

export function createForegroundRegistry(rt: () => AppsRuntime, o: { keepAliveMs: number }): ForegroundRegistry {
  interface Slot {
    handle: ForegroundHandle;
    users: number;
    cancelIdle: (() => void) | null;
    cancelRotate: (() => void) | null;
    /** The token rotation fired while calls were in flight: stop after the last release. */
    rotatePending: boolean;
  }
  const slots = new Map<string, Slot>();
  const starting = new Map<string, Promise<Slot>>();

  const stopSlot = async (id: string, slot: Slot) => {
    slot.cancelIdle?.();
    slot.cancelRotate?.();
    if (slots.get(id) === slot) slots.delete(id);
    await slot.handle.stop().catch(() => undefined);
  };

  const rotate = (id: string, slot: Slot) => {
    rt().deps.log.info('rotating app server for a fresh token', { connection: id });
    void rt()
      .pool.close(id)
      .then(() => (slots.get(id) === slot ? stopSlot(id, slot) : undefined));
  };

  const start = async (id: string): Promise<Slot> => {
    const r = rt();
    const conn = r.repo.connection(id);
    if (!conn) throw new Error(`unknown connection ${id}`);
    const manifest = r.repo.manifest(conn.app_id);
    const runtime = r.repo.runtime(conn.app_id);
    if (!manifest?.foreground || !runtime) throw new Error(`${conn.app_id} has no foreground MCP server`);
    const runner =
      runtime.runner === 'podman' ? r.runners.podman : runtime.runner === 'process' ? r.runners.process : undefined;
    if (!runner) throw new Error(`${conn.app_id} needs the ${runtime.runner} runner, which is not available`);
    const container = runner.kind === 'podman';
    let env: Record<string, string>;
    try {
      env = await appEnv(r, conn.app_id, conn, { container });
    } catch (err) {
      // A revoked refresh token is an auth failure (A5), not a broken app.
      if (isRejectedRefresh(err)) throw new McpAuthError(`sign-in expired: ${err.message}`);
      throw err;
    }
    const handle = await runner.startForeground({
      appId: conn.app_id,
      connectionId: id,
      ...(runtime.image_ref ? { image: runtime.image_ref } : {}),
      ...(runtime.source_dir ? { sourceDir: runtime.source_dir } : {}),
      ...(runtime.install_config.foreground_command ? { command: runtime.install_config.foreground_command } : {}),
      env,
      dataDir: appDataDir(r, conn.app_id),
      egress: manifest.network?.egress ?? [],
      port: manifest.foreground.mcp.port,
      path: manifest.foreground.mcp.path,
    });
    const slot: Slot = { handle, users: 0, cancelIdle: null, cancelRotate: null, rotatePending: false };
    handle.onExit(() => {
      if (slots.get(id) === slot) {
        slots.delete(id);
        slot.cancelIdle?.();
        slot.cancelRotate?.();
      }
      void r.pool.close(id);
    });
    // Access tokens are injected as env: restart shortly before they expire (§4.9 "rotated
    // through a restart"); the next acquire starts it again with a refreshed token.
    const exp = env.OT_OAUTH_EXPIRES_AT ? Number(env.OT_OAUTH_EXPIRES_AT) : undefined;
    if (exp) {
      const rotateAt = exp - 5 * 60_000;
      const arm = () => {
        // Timers cannot exceed 2^31-1 ms (Node fires them at once): wait at most a day, re-arm.
        const delay = Math.min(MAX_TIMER_MS, Math.max(30_000, rotateAt - r.deps.clock.now()));
        slot.cancelRotate = r.deps.clock.setTimeout(() => {
          slot.cancelRotate = null;
          if (slots.get(id) !== slot) return;
          if (r.deps.clock.now() < rotateAt - 1000) {
            arm();
            return;
          }
          if (slot.users > 0) {
            slot.rotatePending = true;
            return;
          }
          rotate(id, slot);
        }, delay);
      };
      arm();
    }
    slots.set(id, slot);
    return slot;
  };

  return {
    async acquire(id) {
      let slot = slots.get(id);
      if (!slot?.handle.alive) {
        if (slot) await stopSlot(id, slot);
        let p = starting.get(id);
        if (!p) {
          p = start(id).finally(() => starting.delete(id));
          starting.set(id, p);
        }
        slot = await p;
      }
      const s = slot;
      s.users++;
      s.cancelIdle?.();
      s.cancelIdle = null;
      let released = false;
      return {
        url: s.handle.url,
        ...(s.handle.internalUrl ? { internalUrl: s.handle.internalUrl } : {}),
        async release() {
          if (released) return;
          released = true;
          s.users--;
          if (s.users <= 0 && s.rotatePending && slots.get(id) === s) {
            rotate(id, s);
            return;
          }
          if (s.users <= 0 && slots.get(id) === s) {
            s.cancelIdle = rt().deps.clock.setTimeout(() => {
              if (s.users <= 0) void stopSlot(id, s);
            }, o.keepAliveMs);
          }
        },
      };
    },
    async restart(id) {
      const pending = starting.get(id);
      if (pending) await pending.catch(() => undefined);
      await rt().pool.close(id);
      const slot = slots.get(id);
      if (slot) await stopSlot(id, slot);
    },
    async stopAll() {
      await Promise.all([...starting.values()].map((p) => p.catch(() => undefined)));
      await Promise.all([...slots].map(([id, s]) => stopSlot(id, s)));
    },
    running: () => [...slots.keys()],
  };
}
