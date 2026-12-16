import { createHash, randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { newId } from '@opentruffle/kernel';
import {
  AppManifest,
  type AppManifestParsed,
  type AppSource,
  type Connection,
  type InstallPrompt,
  type InstallRequest,
  type InstallSession,
  InstallStep,
  type InstallStepParsed,
  type OAuthCallbackQuery,
  type PermissionLevel,
} from '@opentruffle/shared';
import { stringify as toYaml } from 'yaml';
import { z } from 'zod';
import { scheduleConnection } from './background.js';
import { uploadedBundleDir } from './bundle-upload.js';
import type { Catalog } from './catalog.js';
import {
  type AppsRuntime,
  appDataDir,
  hashToken,
  loadSecrets,
  newAppToken,
  type RunnerKind,
  type StoredSecrets,
  withAppLock,
} from './connections.js';
import { reportInstallEnded, reportReconnected } from './convo.js';
import {
  imageRepository,
  isValidOciRef,
  type LoadedManifest,
  ManifestError,
  parseManifest,
  readManifestDir,
  resolveInside,
  slugify,
  stepsFor,
} from './manifest.js';
import { OAuthError, validateExternalUrl } from './oauth.js';
import {
  type AppUpdateInfo,
  type AppUpdateRequest,
  type AppUpdateResult,
  applyUpdate,
  defaultUpdateSource,
  manifestChanges,
  notUpdatable,
  type UpdateTarget,
  updateBlockers,
} from './redeploy.js';
import { installSkills, removeSkills } from './skills.js';
import {
  completeOAuth,
  hasSecrets,
  planUnits,
  type SessionSecrets,
  type SessionState,
  STEP_HANDLERS,
  type StepEnv,
  StepInputError,
  type StepOutcome,
  splitState,
} from './steps.js';
import { discoverTools } from './tools.js';

// ---------------------------------------------------------------------------
// Install sessions (§3.4 Apps, A7, A9, A11): resolve a source (catalog id, OCI image, git URL,
// local path, remote MCP URL or built-in app), walk the install steps with the user, then
// create the app, its connection, vault record, tool index rows and background schedule.
// ---------------------------------------------------------------------------

export class InstallError extends Error {
  override name = 'InstallError';
  constructor(
    message: string,
    readonly code: 'not_found' | 'conflict' | 'invalid' | 'unavailable' = 'invalid',
    /** Machine-readable detail for the HTTP error envelope (e.g. a redeploy's blockers). */
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export interface Installer {
  start(req: InstallRequest): Promise<InstallSession>;
  addConnection(appId: string, label?: string): Promise<InstallSession>;
  reconnect(connectionId: string): Promise<InstallSession>;
  get(id: string): InstallSession | undefined;
  answer(id: string, answers: Record<string, unknown>): Promise<InstallSession>;
  cancel(id: string): Promise<InstallSession | undefined>;
  /** `GET /oauth/callback`. */
  oauthCallback(q: OAuthCallbackQuery): Promise<{ session: InstallSession | null; ok: boolean; message: string }>;
  /** Resolves once no work is in flight for the session (tests, the HTTP layer's short wait). */
  settled(id: string): Promise<InstallSession | undefined>;
  /** Wait for every in-flight session (shutdown). */
  idle(): Promise<void>;
  /**
   * Redeploy an installed app from a new source in place (`ot apps deploy --update`): its
   * connections, sign-ins, permissions and data stay. Throws InstallError `conflict` with
   * `details.blockers` when the new version needs a reinstall.
   */
  update(req: AppUpdateRequest): Promise<AppUpdateResult>;
  /** Whether an app can be redeployed in place, and the source a redeploy uses by default. */
  updateInfo(appId: string): AppUpdateInfo | undefined;
}

interface SessionRow {
  id: string;
  kind: SessionState['kind'];
  app_id: string;
  connection_id: string | null;
  status: InstallSession['status'];
  step_index: number;
  step_count: number;
  step_type: string | null;
  prompt: string | null;
  error: string | null;
  manifest: string | null;
  state: string;
  created_at: number;
  updated_at: number;
}

interface Resolved extends LoadedManifest {
  source: AppSource;
  runner: RunnerKind;
  sourceRef: string;
  imageRef?: string;
  imageDigest?: string | null;
  sourceDir?: string;
  /** Git checkout waiting in `<apps>/.checkout/` until finalize moves it into place. */
  staging?: string;
  updateStrategy?: 'catalog' | 'oci' | 'none';
  /** The catalog entry's `unofficial` flag (catalog installs only), recorded so `App.unofficial` matches it. */
  unofficial?: boolean;
  steps: InstallStepParsed[];
}

const SESSION_TTL_MS = 24 * 3600_000;
const TERMINAL: ReadonlySet<InstallSession['status']> = new Set(['done', 'error', 'cancelled']);
/** Vault record holding a pending session's credentials. */
export const sessionVaultRef = (sessionId: string) => `install:${sessionId}`;
const StepList = z.array(InstallStep);

/** Guess what kind of source a string names (InstallRequest.kind wins when given). */
export function detectSourceKind(
  source: string,
  builtinIds: ReadonlySet<string>,
): NonNullable<InstallRequest['kind']> | 'builtin' {
  const s = source.trim();
  if (builtinIds.has(s)) return 'builtin';
  if (/^(git\+|git@|ssh:\/\/)/.test(s) || /^https?:\/\/.+\.git(#.*)?$/.test(s)) return 'git';
  if (/^https?:\/\//.test(s)) return 'remote_mcp';
  if (/^upload:[0-9a-f]{64}$/.test(s)) return 'upload';
  if (s.startsWith('file://') || s.startsWith('/') || s.startsWith('./') || s.startsWith('../') || s.startsWith('~/')) {
    return 'local';
  }
  if (isValidOciRef(s) && s.includes('/') && /[.:]/.test(s.split('/')[0]!)) return 'oci';
  return 'catalog';
}

/** Bundle id for a remote MCP server URL: reversed host (+ port), e.g. `mcp.notion.com` → `com.notion.mcp`. */
export function remoteBundleId(url: string): string {
  const u = new URL(url);
  const host = u.hostname
    .toLowerCase()
    .split('.')
    .reverse()
    .map((p) => p.replace(/[^a-z0-9-]/g, '-').replace(/^-+/, '') || 'x');
  const parts = ['mcp', ...host];
  if (u.port) parts.push(`p${u.port}`);
  // `mcp.` prefix keeps a valid first segment and marks the app as a remote connector.
  return parts.join('.').replace(/\.\./g, '.');
}

export function createInstaller(rt: AppsRuntime, catalog: Catalog): Installer {
  const db = rt.db;
  const log = rt.deps.log.child({ pkg: 'apps', part: 'installer' });
  const now = () => rt.deps.clock.now();
  const work = new Map<string, Promise<void>>();
  const wakeTimers = new Map<string, () => void>();

  const clearWake = (id: string) => {
    const cancel = wakeTimers.get(id);
    if (cancel) {
      wakeTimers.delete(id);
      cancel();
    }
  };

  // --- persistence ---------------------------------------------------------------------

  const row = (id: string) => db.prepare<SessionRow>('SELECT * FROM app_install_sessions WHERE id = ?').get(id);

  const toSession = (r: SessionRow): InstallSession => ({
    id: r.id,
    app_id: r.app_id,
    connection_id: r.connection_id,
    status: r.status,
    step_index: r.step_index,
    step_count: r.step_count,
    step_type: r.step_type,
    prompt: r.prompt ? (JSON.parse(r.prompt) as InstallPrompt) : null,
    error: r.error,
    ...(r.manifest ? { manifest: JSON.parse(r.manifest) as AppManifestParsed } : {}),
  });

  /**
   * Persist a session. Credentials collected along the way (secret answers, OAuth tokens and
   * client secrets, device codes, the PKCE verifier) never reach SQLite: they live in the vault
   * under `install:<session>` while the session waits for the user, and are deleted as soon as
   * the session ends (done, error or cancelled).
   */
  const save = async (
    id: string,
    p: Partial<
      Pick<SessionRow, 'app_id' | 'connection_id' | 'status' | 'step_index' | 'step_count' | 'step_type' | 'error'>
    > & {
      prompt?: InstallPrompt | null;
      manifest?: AppManifestParsed;
      state?: SessionState;
    },
  ): Promise<void> => {
    const before = row(id);
    if (!before) {
      if (p.state) removeStaging(p.state);
      return;
    }
    // A cancelled session stays cancelled whatever in-flight work finishes later.
    if (before.status === 'cancelled' && p.status !== 'cancelled') {
      if (p.state) removeStaging(p.state);
      return;
    }
    const terminal = p.status === 'done' || p.status === 'error' || p.status === 'cancelled';
    const split = p.state ? splitState(p.state) : null;
    if (terminal) {
      await rt.vault.delete(sessionVaultRef(id)).catch(() => undefined);
      removeStaging(p.state ?? (JSON.parse(before.state) as Partial<SessionState>));
    } else if (split) {
      if (hasSecrets(split.secret)) await rt.vault.put(sessionVaultRef(id), split.secret as Record<string, unknown>);
      else await rt.vault.delete(sessionVaultRef(id)).catch(() => undefined);
    }
    const cur = row(id);
    if (!cur) {
      if (p.state) removeStaging(p.state);
      return;
    }
    if (cur.status === 'cancelled' && p.status !== 'cancelled') {
      // Cancelled while we were writing the vault: do not leave credentials or staging behind.
      await rt.vault.delete(sessionVaultRef(id)).catch(() => undefined);
      if (p.state) removeStaging(p.state);
      return;
    }
    db.prepare(
      `UPDATE app_install_sessions SET app_id = ?, connection_id = ?, status = ?, step_index = ?, step_count = ?, step_type = ?,
         prompt = ?, error = ?, manifest = ?, state = ?, updated_at = ? WHERE id = ?`,
    ).run(
      p.app_id ?? cur.app_id,
      p.connection_id !== undefined ? p.connection_id : cur.connection_id,
      p.status ?? cur.status,
      p.step_index ?? cur.step_index,
      p.step_count ?? cur.step_count,
      p.step_type !== undefined ? p.step_type : cur.step_type,
      p.prompt !== undefined ? (p.prompt ? JSON.stringify(p.prompt) : null) : cur.prompt,
      p.error !== undefined ? p.error : cur.error,
      p.manifest ? JSON.stringify(p.manifest) : cur.manifest,
      split ? JSON.stringify(split.public) : cur.state,
      now(),
      id,
    );
    if (terminal && !TERMINAL.has(cur.status)) {
      const ended = row(id);
      if (ended) reportInstallEnded(rt, toSession(ended));
    }
  };

  /** The full working state of a session: the row's public part plus its vault record. */
  const loadState = async (r: SessionRow): Promise<SessionState> => {
    const pub = JSON.parse(r.state) as SessionState;
    const secret = ((await rt.vault.get(sessionVaultRef(r.id))) ?? {}) as Partial<SessionSecrets>;
    return { ...pub, ...secret, secrets: { ...(secret.secrets ?? {}) } } as SessionState;
  };

  /** Sessions untouched for a day are dropped, with their vault record and git checkout. */
  const sweep = async () => {
    const stale = db
      .prepare<SessionRow>('SELECT * FROM app_install_sessions WHERE updated_at < ?')
      .all(now() - SESSION_TTL_MS);
    for (const s of stale) {
      if (work.has(s.id)) continue;
      if (!TERMINAL.has(s.status)) {
        // Nobody finished it in a day: the Convo prompt waiting on it stops waiting.
        reportInstallEnded(rt, {
          ...toSession(s),
          status: 'cancelled',
          error: 'The setup expired before it was finished.',
        });
      }
      clearWake(s.id);
      try {
        removeStaging(JSON.parse(s.state) as Partial<SessionState>);
      } catch {
        // unreadable state: nothing to clean
      }
      await rt.vault.delete(sessionVaultRef(s.id)).catch(() => undefined);
      db.prepare('DELETE FROM app_oauth_pending WHERE session_id = ?').run(s.id);
      db.prepare('DELETE FROM app_install_sessions WHERE id = ?').run(s.id);
    }
  };

  /** Remove a session's git checkout unless it was moved into place. */
  const removeStaging = (st: Partial<SessionState>) => {
    if (st.staging?.startsWith(join(rt.appsDir, '.checkout') + sep)) {
      rmSync(st.staging, { recursive: true, force: true });
    }
  };

  const create = (
    kind: SessionState['kind'],
    appId: string,
    connectionId: string | null,
    state: Partial<SessionState>,
  ) => {
    const id = newId();
    const t = now();
    void sweep().catch((err: unknown) => log.warn('install session cleanup failed', { err: String(err) }));
    db.prepare(
      `INSERT INTO app_install_sessions(id, kind, app_id, connection_id, status, step_index, step_count, prompt, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'running', 0, 0, ?, ?, ?, ?)`,
    ).run(
      id,
      kind,
      appId,
      connectionId,
      JSON.stringify({ type: 'progress', message: 'Preparing…' } satisfies InstallPrompt),
      JSON.stringify(state),
      t,
      t,
    );
    return id;
  };

  /** Serialise work per session. */
  const enqueue = (id: string, fn: () => Promise<void>) => {
    const prev = work.get(id) ?? Promise.resolve();
    const next = prev
      .then(fn)
      .catch(async (err: unknown) => {
        log.error('install session crashed', { session: id, err: String(err) });
        await save(id, { status: 'error', error: (err as Error).message ?? String(err), prompt: null }).catch(
          (e: unknown) => log.error('could not record the install error', { session: id, err: String(e) }),
        );
      })
      .finally(() => {
        if (work.get(id) === next) work.delete(id);
      });
    work.set(id, next);
    return next;
  };

  // --- resolution ------------------------------------------------------------------------

  const needPodman = () => {
    if (!rt.runners.podman)
      throw new InstallError('this app runs in a container, but Podman is not available', 'unavailable');
    return rt.runners.podman;
  };

  const fromImage = async (
    ref: string,
    sourceRef: string,
    loaded?: LoadedManifest,
    updateStrategy: 'catalog' | 'oci' | 'none' = 'oci',
  ): Promise<Omit<Resolved, 'steps'>> => {
    if (!isValidOciRef(ref)) throw new InstallError(`"${ref}" is not a valid OCI image reference`);
    if (rt.deps.settings.get('airgap')) {
      throw new InstallError('pulling container images is disabled in air-gap mode', 'unavailable');
    }
    const podman = needPodman();
    const info = await podman.pull(ref);
    const base = ref.split('@')[0]!;
    let l = loaded;
    if (!l) {
      const text = await podman.readFile(ref, '/opentruffle.app.yaml');
      if (!text) throw new InstallError(`${ref} has no /opentruffle.app.yaml`);
      l = parseManifest(text);
    }
    const pinned = info.digest ? `${imageRepository(base)}@${info.digest}` : ref;
    l.manifest.image = pinned;
    return {
      ...l,
      source: 'container',
      runner: 'podman',
      sourceRef,
      imageRef: pinned,
      imageDigest: info.digest,
      updateStrategy,
    };
  };

  /**
   * Code from a directory runs as a plain host process only in dev mode, or for an explicit
   * local path on a box without Podman. Anything else (a git URL above all) must run in a
   * container: the ProcessRunner gives no isolation beyond a scrubbed environment.
   */
  const processAllowed = (origin: 'local' | 'git' | 'upload') =>
    rt.deps.config.dev || (origin === 'local' && !rt.runners.podman);

  /**
   * Whether `dir` lies in opentruffle's own data directory. Unpacked uploads, git checkouts and
   * the files of installed apps live there; naming such a folder as a "local path" must not turn
   * code that has to run in a container into a host process.
   */
  const insideOwnData = (dir: string): boolean => {
    const real = (p: string) => {
      try {
        return realpathSync(p);
      } catch {
        return resolve(p);
      }
    };
    const target = real(dir);
    return [rt.appsDir, rt.deps.config.data_dir]
      .map(real)
      .some((root) => target === root || target.startsWith(root + sep));
  };

  /**
   * Local/git checkout: build or pull with Podman when possible, else run as processes.
   * `rebuild`: a redeploy, whose image gets a tag of its own (`<version>-<random>`) so the
   * installed image keeps its tag (and its code) until the new one is in place.
   */
  const fromDirectory = async (
    dir: string,
    sourceRef: string,
    origin: 'local' | 'git' | 'upload',
    loaded: LoadedManifest,
    o: { rebuild?: boolean } = {},
  ): Promise<Omit<Resolved, 'steps'>> => {
    const m = loaded.manifest;
    if (rt.runners.podman && m.build) {
      // Both paths come from an untrusted manifest: they must stay inside the checkout.
      const containerfile = resolveInside(dir, m.build.containerfile);
      const context = resolveInside(dir, m.build.context ?? '.');
      if (!containerfile || !context) {
        throw new InstallError('build.containerfile and build.context must be paths inside the app directory');
      }
      const idHash = createHash('sha256').update(m.bundle_id).digest('hex').slice(0, 8);
      const version = slugify(m.version, 'latest');
      const tag = `localhost/ot-app-${slugify(m.bundle_id)}-${idHash}:${o.rebuild ? `${version}-${randomBytes(4).toString('hex')}` : version}`;
      const offline = rt.deps.settings.get('airgap');
      const info = await rt.runners.podman.build({ tag, containerfile, context, offline });
      return {
        ...loaded,
        source: 'container',
        runner: 'podman',
        sourceRef,
        imageRef: tag,
        imageDigest: info.digest ?? info.id,
        sourceDir: dir,
        updateStrategy: 'none',
      };
    }
    if (rt.runners.podman && m.image) {
      return { ...(await fromImage(m.image, sourceRef, loaded, 'none')), sourceDir: dir };
    }
    if (origin === 'local' && !rt.deps.config.dev && !rt.runners.podman && insideOwnData(dir)) {
      throw new InstallError(
        `${dir} is inside opentruffle's data directory: code there runs in a container, but Podman is not available`,
        'unavailable',
      );
    }
    if (!processAllowed(origin)) {
      if (!rt.runners.podman) {
        throw new InstallError(
          `apps installed from ${origin === 'upload' ? 'an upload' : 'git'} run in a container, but Podman is not available`,
          'unavailable',
        );
      }
      throw new InstallError(
        `${m.name} declares neither build nor image in opentruffle.app.yaml; apps must run in a container outside dev mode`,
      );
    }
    if (m.foreground && !loaded.ext.foregroundCommand) {
      throw new InstallError('running this app without Podman needs foreground.command in opentruffle.app.yaml');
    }
    return { ...loaded, source: 'local', runner: 'process', sourceRef, sourceDir: dir, updateStrategy: 'none' };
  };

  /** A staging folder under `<apps>/.checkout/` (removed by removeStaging unless moved into place). */
  const stagingDir = () => {
    mkdirSync(join(rt.appsDir, '.checkout'), { recursive: true, mode: 0o700 });
    return join(rt.appsDir, '.checkout', randomBytes(6).toString('hex'));
  };

  const GIT_REF_RE = /^[A-Za-z0-9._/-]{1,256}$/;

  /** Shallow-clone `git+https://...#ref` into a fresh staging folder; the caller owns (and removes) it. */
  const gitCheckout = async (source: string): Promise<string> => {
    if (rt.deps.settings.get('airgap')) {
      throw new InstallError('installing apps from git is disabled in air-gap mode', 'unavailable');
    }
    const stripped = source.replace(/^git\+/, '');
    const parts = stripped.split('#');
    if (parts.length > 2) {
      throw new InstallError('git URL must contain at most one #ref fragment');
    }
    const [rawUrl, ref] = parts as [string, string | undefined];
    let parsedUrl: URL;
    try {
      parsedUrl = validateExternalUrl(rawUrl, { dev: rt.deps.config.dev, label: 'git URL' });
    } catch (err) {
      throw new InstallError(err instanceof OAuthError ? err.message : `"${rawUrl}" is not a valid git URL`);
    }
    if (parsedUrl.protocol !== 'https:') {
      throw new InstallError(`git URL must use https:// (got ${parsedUrl.protocol})`);
    }
    if (ref !== undefined) {
      if (
        !ref ||
        !GIT_REF_RE.test(ref) ||
        ref.startsWith('-') ||
        ref.startsWith('/') ||
        ref.endsWith('/') ||
        ref.includes('..')
      ) {
        throw new InstallError(`invalid git ref "${ref}"`);
      }
    }
    if (!processAllowed('git') && !rt.runners.podman) {
      throw new InstallError('apps installed from git run in a container, but Podman is not available', 'unavailable');
    }
    const tmp = stagingDir();
    try {
      const res = await rt.exec(
        'git',
        ['clone', '--depth', '1', ...(ref ? ['--branch', ref] : []), '--', parsedUrl.href, tmp],
        {
          timeoutMs: 10 * 60_000,
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'https' },
        },
      );
      if (res.code !== 0)
        throw new InstallError(`git clone failed: ${res.stderr.trim().split('\n').at(-1) ?? res.code}`, 'unavailable');
      return tmp;
    } catch (err) {
      rmSync(tmp, { recursive: true, force: true });
      throw err;
    }
  };

  /** The source names an app that is already installed: add a connection, touch nothing else. */
  const installedResolved = (loaded: LoadedManifest, sourceRef: string): Omit<Resolved, 'steps'> => {
    const app = rt.repo.app(loaded.manifest.bundle_id)!;
    return {
      ...loaded,
      source: app.source,
      runner: rt.repo.runtime(app.id)?.runner ?? 'builtin',
      sourceRef,
    };
  };

  /**
   * A built-in app is known by its id alone: its in-process code (`rt.builtins.get(app.id)` in
   * tools.ts and background.ts), its sign-in steps, and the trust other packages give it (calendar
   * events in packages/proactive) are looked up by id, whatever the app row says about its source.
   * So an app from any other source may not carry a built-in's id, installed yet or not. `tool.*`
   * is the context namespace of the tools the assistant writes (`toolAppId` in packages/sandbox).
   */
  const refuseReservedId = (manifest: AppManifestParsed): void => {
    const id = manifest.bundle_id;
    const builtin = rt.builtins.get(id);
    if (builtin) {
      throw new InstallError(
        `${id} is the id of the built-in app ${builtin.manifest.name}: an app from another source cannot use it`,
        'conflict',
      );
    }
    if (id.startsWith('tool.')) {
      throw new InstallError(`${id}: ids starting with "tool." are reserved for the assistant's own tools`, 'conflict');
    }
  };

  const resolveSource = async (req: InstallRequest): Promise<Resolved> => {
    const kind = req.kind ?? detectSourceKind(req.source, new Set(rt.builtins.keys()));
    let r: Omit<Resolved, 'steps'>;
    let builtinSteps: InstallStepParsed[] | undefined;
    const source = req.source.trim();
    if (kind === 'builtin' || (kind === 'catalog' && rt.builtins.has(source))) {
      const b = rt.builtins.get(source);
      if (!b) throw new InstallError(`unknown built-in app ${source}`, 'not_found');
      const manifest = AppManifest.parse(b.manifest);
      builtinSteps = b.installSteps ? StepList.parse(b.installSteps) : manifest.install_steps;
      r = { manifest, ext: { explicitPermission: false }, source: 'builtin', runner: 'builtin', sourceRef: source };
    } else if (kind === 'catalog') {
      if (rt.deps.settings.get('airgap')) {
        throw new InstallError('the app catalog is disabled in air-gap mode', 'unavailable');
      }
      const entry = await catalog.find(source);
      if (!entry) throw new InstallError(`no app "${source}" in the catalog`, 'not_found');
      if (entry.builtin) return resolveSource({ ...req, kind: undefined, source: entry.bundle_id });
      const loaded = await catalog.manifest(entry);
      refuseReservedId(loaded.manifest);
      if (loaded.manifest.image) r = await fromImage(loaded.manifest.image, entry.bundle_id, loaded, 'catalog');
      else if (loaded.manifest.remote_mcp)
        r = { ...loaded, source: 'remote_mcp', runner: 'remote', sourceRef: entry.bundle_id };
      else throw new InstallError(`${entry.bundle_id}: catalog apps must ship an image or be remote MCP servers`);
      if (entry.unofficial !== undefined) r = { ...r, unofficial: entry.unofficial };
    } else if (kind === 'oci') {
      r = await fromImage(source, source, undefined, 'oci');
      refuseReservedId(r.manifest);
    } else if (kind === 'local') {
      const path = source.startsWith('file://')
        ? new URL(source).pathname
        : source.replace(/^~(?=\/)/, process.env.HOME ?? '~');
      const dir = isAbsolute(path) ? path : resolve(path);
      if (!existsSync(dir) || !statSync(dir).isDirectory())
        throw new InstallError(`${dir} is not a directory`, 'not_found');
      const loaded = readManifestDir(dir);
      refuseReservedId(loaded.manifest);
      r = rt.repo.app(loaded.manifest.bundle_id)
        ? installedResolved(loaded, dir)
        : await fromDirectory(dir, dir, 'local', loaded);
    } else if (kind === 'upload') {
      // `POST /apps/bundles` unpacked it under <apps>/uploads/<sha256>; like a git checkout it is
      // untrusted code (a container outside dev mode), staged so the upload stays reusable.
      const dir = uploadedBundleDir(rt.appsDir, source);
      if (!dir) throw new InstallError(`no uploaded bundle ${source} (upload it with POST /apps/bundles)`, 'not_found');
      if (!processAllowed('upload') && !rt.runners.podman) {
        throw new InstallError('uploaded apps run in a container, but Podman is not available', 'unavailable');
      }
      const loaded = readManifestDir(dir);
      refuseReservedId(loaded.manifest);
      if (rt.repo.app(loaded.manifest.bundle_id)) r = installedResolved(loaded, source);
      else {
        const tmp = join(rt.appsDir, '.checkout', randomBytes(6).toString('hex'));
        mkdirSync(join(rt.appsDir, '.checkout'), { recursive: true, mode: 0o700 });
        let keep = false;
        try {
          cpSync(dir, tmp, { recursive: true, verbatimSymlinks: true });
          r = { ...(await fromDirectory(tmp, source, 'upload', loaded)), staging: tmp };
          keep = true;
        } finally {
          if (!keep) rmSync(tmp, { recursive: true, force: true });
        }
      }
    } else if (kind === 'git') {
      // The checkout stays in a staging directory until the install finishes; it replaces
      // nothing that is already installed (finalize moves it into place for new apps only).
      const tmp = await gitCheckout(source);
      let keep = false;
      try {
        const loaded = readManifestDir(tmp);
        refuseReservedId(loaded.manifest);
        if (rt.repo.app(loaded.manifest.bundle_id)) r = installedResolved(loaded, source);
        else {
          r = { ...(await fromDirectory(tmp, source, 'git', loaded)), staging: tmp };
          keep = true;
        }
      } finally {
        if (!keep) rmSync(tmp, { recursive: true, force: true });
      }
    } else {
      // remote_mcp
      if (rt.deps.settings.get('airgap'))
        throw new InstallError('remote MCP servers are disabled in air-gap mode', 'unavailable');
      let url: URL;
      try {
        url = validateExternalUrl(source, { dev: rt.deps.config.dev, label: 'remote MCP URL' });
      } catch (err) {
        throw new InstallError(err instanceof OAuthError ? err.message : `"${source}" is not a valid URL`);
      }
      const probe = await rt
        .fetch(url, {
          method: 'POST',
          redirect: 'error',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 0,
            method: 'initialize',
            params: {
              protocolVersion: '2025-11-25',
              capabilities: {},
              clientInfo: { name: 'opentruffle', version: '1' },
            },
          }),
          signal: AbortSignal.timeout(15_000),
        })
        .catch((err: unknown) => {
          throw new InstallError(`cannot reach ${url.host}: ${(err as Error).message}`, 'unavailable');
        });
      await probe.body?.cancel();
      if (probe.status >= 300 && probe.status < 400) {
        throw new InstallError(`remote MCP server at ${url.host} returned an unsupported redirect (${probe.status})`);
      }
      const needsAuth = probe.status === 401 || probe.status === 403;
      const manifest = AppManifest.parse({
        manifest_version: 1,
        bundle_id: remoteBundleId(url.href),
        name: req.label?.trim() || url.hostname,
        description: `Remote MCP server at ${url.host}`,
        connections: 'multi',
        remote_mcp: { url: url.href, auth: needsAuth ? 'oauth' : 'none' },
        install_steps: needsAuth ? [{ type: 'oauth', provider: { discover: true } }] : [],
        phosphor_icon: 'PlugsConnected',
      });
      r = { manifest, ext: { explicitPermission: false }, source: 'remote_mcp', runner: 'remote', sourceRef: url.href };
    }
    return { ...r, steps: builtinSteps ?? r.manifest.install_steps };
  };

  // --- driving -----------------------------------------------------------------------------

  const envFor = (r: SessionRow, st: SessionState, manifest: AppManifestParsed): StepEnv => ({
    rt,
    sessionId: r.id,
    appId: r.app_id,
    connectionId: r.connection_id,
    manifest,
    state: st,
    progress(line) {
      st.log.push(line);
      if (st.log.length > 200) st.log.splice(0, st.log.length - 200);
    },
    wakeLater(ms, input) {
      clearWake(r.id);
      const unit = r.step_index;
      wakeTimers.set(
        r.id,
        rt.deps.clock.setTimeout(() => {
          wakeTimers.delete(r.id);
          void enqueue(r.id, () => step(r.id, { wake: input, unit }));
        }, ms),
      );
    },
  });

  type StepInput =
    | { answers: Record<string, unknown> }
    | { callback: OAuthCallbackQuery }
    | { wake: Record<string, unknown>; unit: number }
    | undefined;

  async function step(id: string, input?: StepInput): Promise<void> {
    const r = row(id);
    if (!r || r.status === 'done' || r.status === 'error' || r.status === 'cancelled') return;
    if (input && 'wake' in input && (input.unit !== r.step_index || r.status !== 'awaiting_user')) return;
    const st = await loadState(r);
    const manifest = AppManifest.parse(JSON.parse(r.manifest!));
    const env = envFor(r, st, manifest);
    let index = r.step_index;
    const unitAt = (i: number) => st.units[i]!;
    try {
      let outcome: StepOutcome;
      if (index >= st.units.length) outcome = { kind: 'done' };
      else {
        const unit = unitAt(index);
        const handler = STEP_HANDLERS[unit.type];
        if (input && 'callback' in input) {
          if (unit.type !== 'oauth') throw new StepInputError('this session is not waiting for a sign-in');
          outcome = await completeOAuth(env, input.callback);
        } else if (input && 'answers' in input) outcome = await handler.answer(env, unit, input.answers);
        else if (input && 'wake' in input) outcome = await handler.answer(env, unit, input.wake);
        else outcome = await handler.enter(env, unit);
      }
      while (outcome.kind === 'done') {
        if (index < st.units.length) index++;
        if (index >= st.units.length) {
          await save(id, {
            status: 'running',
            step_index: index,
            step_type: null,
            error: null,
            prompt: { type: 'progress', message: 'Finishing…', log: st.log.slice(-20) },
            state: st,
          });
          await finalize(id, st, manifest);
          return;
        }
        const unit = unitAt(index);
        await save(id, {
          status: 'running',
          step_index: index,
          step_type: unit.type === 'form' ? unit.steps[0]!.type : unit.type,
          error: null,
          prompt: { type: 'progress', message: 'Working…', log: st.log.slice(-20) },
          state: st,
        });
        outcome = await STEP_HANDLERS[unit.type].enter(env, unit);
      }
      const unit = unitAt(index);
      await save(id, {
        status: 'awaiting_user',
        step_index: index,
        step_type: unit.type === 'form' ? unit.steps[0]!.type : unit.type,
        prompt: outcome.prompt,
        error: outcome.error ?? null,
        state: st,
      });
    } catch (err) {
      if (err instanceof StepInputError) {
        await save(id, {
          status: 'awaiting_user',
          step_index: index,
          error: err.message,
          ...(err.prompt ? { prompt: err.prompt } : {}),
          state: st,
        });
        return;
      }
      log.warn('install step failed', { session: id, app: r.app_id, err: (err as Error).message });
      db.prepare('DELETE FROM app_oauth_pending WHERE session_id = ?').run(id);
      await save(id, { status: 'error', error: (err as Error).message, prompt: null, state: st });
    }
  }

  async function finalize(id: string, st: SessionState, manifest: AppManifestParsed): Promise<void> {
    const r = row(id);
    if (!r || r.status === 'cancelled') {
      removeStaging(st);
      return;
    }
    const appId = r.app_id;
    await withAppLock(rt, appId, async () => {
      await finalizeLocked(id, appId, r.connection_id, st, manifest);
    });
  }

  async function finalizeLocked(
    id: string,
    appId: string,
    connectionIdParam: string | null,
    st: SessionState,
    manifest: AppManifestParsed,
  ): Promise<void> {
    const r = row(id);
    if (!r || r.status === 'cancelled') {
      removeStaging(st);
      return;
    }
    if (st.kind === 'reconnect') {
      const conn = rt.repo.connection(connectionIdParam!);
      if (!conn) throw new InstallError('the connection was removed', 'not_found');
      const prev = await loadSecrets(rt, conn);
      const next: StoredSecrets = {
        ...prev,
        values: { ...prev.values, ...st.secrets },
        ...(st.oauth ? { oauth: st.oauth } : {}),
        ...(st.client ? { client: st.client } : {}),
      };
      await rt.vault.put(conn.vault_ref!, next as unknown as Record<string, unknown>);
      rt.repo.patchState(conn.id, { config: { ...(rt.repo.state(conn.id)?.config ?? {}), ...st.answers } });
      // authOk first: it clears the sign-in card and audits while the status is still needs_auth
      // (and reports the connection as reconnected; a reconnect of a working one is reported below).
      const wasNeedsAuth = conn.status === 'needs_auth';
      await rt.authOk(conn.id);
      rt.repo.setStatus(conn.id, 'ok', 0);
      await rt.foreground.restart(conn.id);
      try {
        await discoverTools(rt, conn.id);
      } catch (err) {
        log.warn('tool discovery after reconnect failed', { connection: conn.id, err: String(err) });
      }
      rt.repo.audit('user', 'app.reconnect', conn.id, { app_id: appId });
      if (!wasNeedsAuth) reportReconnected(rt, { appId, connectionId: conn.id });
      rt.supervisor.ensure(conn.id);
      await done(id, st);
      return;
    }

    const createdApp = st.kind === 'install' && !rt.repo.app(appId);
    let conn: Connection | undefined;
    const connectionId = connectionIdParam!;
    let movedSource: string | undefined;
    try {
      if (createdApp && st.staging) {
        // Move the reviewed git checkout into place now that the install goes ahead.
        const dest = join(rt.appsDir, appId, 'src');
        mkdirSync(join(rt.appsDir, appId), { recursive: true, mode: 0o700 });
        rmSync(dest, { recursive: true, force: true });
        renameSync(st.staging, dest);
        movedSource = dest;
        st.staging = undefined;
        if (st.sourceDir) st.sourceDir = dest;
      }
      if (createdApp) {
        rt.repo.insertApp({
          id: appId,
          name: manifest.name,
          version: manifest.version,
          source: st.source,
          manifest,
          image_digest: st.imageDigest ?? null,
        });
        rt.repo.upsertRuntime({
          app_id: appId,
          runner: st.runner,
          source_ref: st.sourceRef,
          image_ref: st.imageRef ?? null,
          source_dir: st.sourceDir ?? null,
          install_config: {
            ...(st.ext.foreground_command ? { foreground_command: st.ext.foreground_command } : {}),
            explicit_permission: st.ext.explicit_permission ?? false,
            ...(st.ext.update_strategy ? { update_strategy: st.ext.update_strategy } : {}),
            ...(st.ext.unofficial !== undefined ? { unofficial: st.ext.unofficial } : {}),
          },
        });
        mkdirSync(appDataDir(rt, appId), { recursive: true, mode: 0o700 });
        writeFileSync(join(rt.appsDir, appId, 'manifest.yaml'), toYaml(manifest), { mode: 0o600 });
        await installSkills(rt, appId, manifest, {
          ...(st.sourceDir ? { dir: st.sourceDir } : {}),
          ...(st.imageRef ? { image: st.imageRef } : {}),
        });
      }
      let label = st.label.trim() || 'default';
      for (let n = 2; rt.repo.labelTaken(appId, label); n++) label = `${st.label.trim() || 'default'} ${n}`;
      const permission: PermissionLevel = rt.repo.runtime(appId)?.install_config.explicit_permission
        ? manifest.permissions_default
        : 'default';
      const token = newAppToken();
      const vaultRef = `connection:${connectionId}`;
      const secrets: StoredSecrets = {
        values: st.secrets,
        app_token: token,
        ...(st.oauth ? { oauth: st.oauth } : {}),
        ...(st.client ? { client: st.client } : {}),
      };
      await rt.vault.put(vaultRef, secrets as unknown as Record<string, unknown>);
      rt.repo.insertConnection({ id: connectionId, app_id: appId, label, permission, vault_ref: vaultRef });
      rt.repo.patchState(connectionId, { token_hash: hashToken(token), config: st.answers });
      conn = rt.repo.connection(connectionId)!;
      await discoverTools(rt, connectionId);
    } catch (err) {
      // Roll back so a failed install leaves nothing half-configured.
      await rt.foreground.restart(connectionId).catch(() => undefined);
      rt.repo.deleteTools({ connectionId });
      if (rt.repo.connection(connectionId)) rt.repo.deleteConnection(connectionId);
      await rt.vault.delete(`connection:${connectionId}`).catch(() => undefined);
      if (createdApp) {
        removeSkills(rt, appId);
        rt.repo.deleteApp(appId);
        rmSync(join(rt.appsDir, appId, 'manifest.yaml'), { force: true });
        if (movedSource) rmSync(movedSource, { recursive: true, force: true });
      }
      throw err;
    }
    scheduleConnection(rt, conn, manifest.name);
    rt.repo.audit('user', st.kind === 'install' ? 'app.install' : 'app.connection_add', connectionId, {
      app_id: appId,
      version: manifest.version,
      source: st.sourceRef,
    });
    rt.deps.bus.emit('app.installed', { app_id: appId, version: manifest.version, connection_id: connectionId });
    await done(id, st);
  }

  const done = async (id: string, st: SessionState) => {
    clearWake(id);
    await save(id, {
      status: 'done',
      step_type: null,
      error: null,
      prompt: st.welcome.length ? { type: 'welcome', markdown: st.welcome.join('\n\n') } : null,
      state: st,
    });
  };

  /** Shared tail of every session kind: compute units, then enter the first one. */
  const begin = (
    id: string,
    prepare: () => Promise<{ state: SessionState; manifest: AppManifestParsed; appId: string }>,
  ) =>
    enqueue(id, async () => {
      if (row(id)?.status === 'cancelled') return;
      let prepared: Awaited<ReturnType<typeof prepare>>;
      try {
        prepared = await prepare();
      } catch (err) {
        await save(id, { status: 'error', error: (err as Error).message, prompt: null });
        return;
      }
      await save(id, {
        app_id: prepared.appId,
        manifest: prepared.manifest,
        state: prepared.state,
        step_count: prepared.state.units.length,
        step_index: 0,
      });
      if (row(id)?.status === 'cancelled') return;
      await step(id);
    });

  const baseState = (kind: SessionState['kind'], req: InstallRequest): SessionState => ({
    kind,
    request: req,
    source: 'local',
    runner: 'process',
    sourceRef: req.source,
    ext: {},
    label: req.label ?? 'default',
    units: [],
    welcome: [],
    answers: {},
    secrets: {},
    log: [],
    appExisted: false,
  });

  const sessionFor = async (id: string) => toSession(row(id)!);

  const fromInstalled = (
    appId: string,
  ): { manifest: AppManifestParsed; steps: InstallStepParsed[]; runner: RunnerKind; source: AppSource } => {
    const app = rt.repo.app(appId);
    if (!app) throw new InstallError(`app ${appId} is not installed`, 'not_found');
    const manifest = AppManifest.parse(app.manifest);
    const b = rt.builtins.get(appId);
    const steps = b
      ? b.installSteps
        ? StepList.parse(b.installSteps)
        : AppManifest.parse(b.manifest).install_steps
      : manifest.install_steps;
    return { manifest, steps, runner: rt.repo.runtime(appId)?.runner ?? 'builtin', source: app.source };
  };

  const runtimeFields = (appId: string): Partial<SessionState> => {
    const rtRow = rt.repo.runtime(appId);
    return {
      ...(rtRow?.image_ref ? { imageRef: rtRow.image_ref } : {}),
      ...(rtRow?.source_dir ? { sourceDir: rtRow.source_dir } : {}),
    };
  };

  // --- redeploy in place (`ot apps deploy --update`) ---------------------------------------

  const updating = new Set<string>();
  const detect = (s: string) => detectSourceKind(s, new Set(rt.builtins.keys()));

  interface UpdatePlan {
    loaded: LoadedManifest;
    sourceRef: string;
    /** Build or pull the new version (the slow part; never runs on a dry run). */
    build(): Promise<UpdateTarget>;
    /** Remove any staged checkout or temporary pulled image that was not applied. */
    cleanup(applied?: boolean): Promise<void> | void;
  }

  /**
   * Read the new version's manifest without building anything. Git sources and uploads are
   * checked out into a staging folder first, like an install; `cleanup` removes it unless
   * applyUpdate moved it to `<apps>/<id>/src`.
   */
  const loadUpdate = async (
    source: string,
    kind: ReturnType<typeof detect>,
    o: { dryRun?: boolean } = {},
  ): Promise<UpdatePlan> => {
    const none = () => undefined;
    if (kind === 'builtin') throw new InstallError(`${source} is built in; it updates with opentruffle itself`);
    if (kind === 'remote_mcp') {
      throw new InstallError('a remote MCP server has no code on the box to redeploy');
    }
    if (kind === 'local') {
      const path = source.startsWith('file://')
        ? new URL(source).pathname
        : source.replace(/^~(?=\/)/, process.env.HOME ?? '~');
      const dir = isAbsolute(path) ? path : resolve(path);
      if (!existsSync(dir) || !statSync(dir).isDirectory())
        throw new InstallError(`${dir} is not a directory`, 'not_found');
      const loaded = readManifestDir(dir);
      return {
        loaded,
        sourceRef: dir,
        build: () => fromDirectory(dir, dir, 'local', loaded, { rebuild: true }),
        cleanup: none,
      };
    }
    if (kind === 'upload' || kind === 'git') {
      let tmp: string;
      if (kind === 'upload') {
        const dir = uploadedBundleDir(rt.appsDir, source);
        if (!dir)
          throw new InstallError(`no uploaded bundle ${source} (upload it with POST /apps/bundles)`, 'not_found');
        if (!processAllowed('upload') && !rt.runners.podman) {
          throw new InstallError('uploaded apps run in a container, but Podman is not available', 'unavailable');
        }
        tmp = stagingDir();
        cpSync(dir, tmp, { recursive: true, verbatimSymlinks: true });
      } else tmp = await gitCheckout(source);
      const cleanup = () => rmSync(tmp, { recursive: true, force: true });
      try {
        const loaded = readManifestDir(tmp);
        return {
          loaded,
          sourceRef: source,
          cleanup,
          build: async () => ({
            ...(await fromDirectory(tmp, source, kind, loaded, { rebuild: true })),
            staging: tmp,
          }),
        };
      } catch (err) {
        cleanup();
        throw err;
      }
    }
    if (kind === 'oci') {
      if (!isValidOciRef(source)) throw new InstallError(`"${source}" is not a valid OCI image reference`);
      const podman = needPodman();
      const local = podman.inspectImage ? await podman.inspectImage(source) : null;
      if (o.dryRun && local) {
        // Inspect the already-present local image without pulling on dry_run.
        const text = await podman.readFile(source, '/opentruffle.app.yaml');
        if (!text) throw new InstallError(`${source} has no /opentruffle.app.yaml`);
        const loaded = parseManifest(text);
        const base = source.split('@')[0]!;
        const pinned = local.digest ? `${imageRepository(base)}@${local.digest}` : source;
        loaded.manifest.image = pinned;
        return {
          loaded,
          sourceRef: source,
          build: () => fromImage(source, source, undefined, 'oci'),
          cleanup: none,
        };
      }
      const pulled = await fromImage(source, source, undefined, 'oci');
      const removeIfUnused = async (applied?: boolean) => {
        if (applied || local) return;
        const refToRemove = pulled.imageRef ?? source;
        const inUse = rt.repo.apps().some((a) => rt.repo.runtime(a.id)?.image_ref === refToRemove);
        if (!inUse && podman.removeImage) {
          await podman.removeImage(refToRemove).catch(() => undefined);
        }
      };
      return { loaded: pulled, sourceRef: source, build: async () => pulled, cleanup: removeIfUnused };
    }
    // catalog
    if (rt.deps.settings.get('airgap')) {
      throw new InstallError('the app catalog is disabled in air-gap mode', 'unavailable');
    }
    const entry = await catalog.find(source);
    if (!entry) throw new InstallError(`no app "${source}" in the catalog`, 'not_found');
    if (entry.builtin) throw new InstallError(`${entry.bundle_id} is built in; it updates with opentruffle itself`);
    const loaded = await catalog.manifest(entry);
    const image = loaded.manifest.image;
    if (!image) throw new InstallError(`${entry.bundle_id} in the catalog has no container image to redeploy`);
    return {
      loaded,
      sourceRef: entry.bundle_id,
      build: async () => ({
        ...(await fromImage(image, entry.bundle_id, loaded, 'catalog')),
        ...(entry.unofficial !== undefined ? { unofficial: entry.unofficial } : {}),
      }),
      cleanup: none,
    };
  };

  return {
    async update(req) {
      const target = req.app_id ? rt.repo.app(req.app_id) : undefined;
      if (req.app_id && !target) throw new InstallError(`app ${req.app_id} is not installed`, 'not_found');
      if (target) {
        const why = notUpdatable(target);
        if (why) throw new InstallError(why);
      }
      let source = req.source?.trim();
      let kind = req.kind;
      if (!source) {
        if (!target) throw new InstallError('give the source of the new version, or the app to redeploy');
        const d = defaultUpdateSource(target, rt.repo.runtime(target.id), detect);
        if (!d.source) throw new InstallError(`give the source of the new version: ${d.reason}`);
        source = d.source;
        kind = d.kind ?? undefined;
      }
      const plan = await loadUpdate(source, kind ?? detect(source), { dryRun: !!req.dry_run });
      let locked: string | null = null;
      let applied = false;
      try {
        const next = plan.loaded.manifest;
        const appId = next.bundle_id;
        if (target && target.id !== appId) {
          throw new InstallError(`${source} is the app ${appId}, not ${target.id}`);
        }
        const initialApp = rt.repo.app(appId);
        if (!initialApp) {
          throw new InstallError(
            `${next.name} (${appId}) is not installed; deploy it without --update first`,
            'not_found',
          );
        }
        if (updating.has(appId)) throw new InstallError(`${initialApp.name} is already being redeployed`, 'conflict');
        updating.add(appId);
        locked = appId;
        return await withAppLock(rt, appId, async () => {
          const app = rt.repo.app(appId);
          if (!app) {
            throw new InstallError(
              `${next.name} (${appId}) is not installed; deploy it without --update first`,
              'not_found',
            );
          }
          const why = notUpdatable(app);
          if (why) throw new InstallError(why);
          const conns = rt.repo.connections(appId);
          const connections = conns.length;
          const answers = conns.map((c) => rt.repo.state(c.id)?.config ?? {});
          const blockers = updateBlockers(app.manifest, next, connections, answers);
          const base = {
            app_id: appId,
            from_version: app.version,
            source: plan.sourceRef,
            blockers,
            connections,
          };
          if (req.dry_run) {
            return {
              ...base,
              to_version: next.version,
              changes: manifestChanges(app.manifest, next),
              dry_run: true,
              applied: false,
            };
          }
          if (blockers.length) {
            throw new InstallError(
              `${app.name} cannot be updated in place: ${blockers.join('; ')}. Uninstall it and install the new version instead (ot apps deploy --replace).`,
              'conflict',
              { blockers, changes: manifestChanges(app.manifest, next) },
            );
          }
          const built = await plan.build();
          const changes = manifestChanges(app.manifest, built.manifest);
          const res = await applyUpdate(rt, appId, built);
          applied = true;
          return {
            ...base,
            connections: res.connections,
            to_version: built.manifest.version,
            changes,
            dry_run: false,
            applied: true,
            tools: res.tools,
            app: res.app,
          };
        });
      } finally {
        if (locked) updating.delete(locked);
        await plan.cleanup(applied);
      }
    },

    updateInfo(appId) {
      const app = rt.repo.app(appId);
      if (!app) return undefined;
      const runtime = rt.repo.runtime(appId);
      const why = notUpdatable(app);
      const d = defaultUpdateSource(app, runtime, detect);
      return {
        app_id: appId,
        updatable: why === null,
        reason: why ?? d.reason,
        source: d.source,
        kind: d.kind,
        runner: runtime?.runner ?? null,
      };
    },

    async start(req) {
      if (req.app_id) return this.addConnection(req.app_id, req.label);
      const id = create('install', '', newId(), {});
      void begin(id, async () => {
        const r = await resolveSource(req);
        const appId = r.manifest.bundle_id;
        const existing = rt.repo.app(appId);
        if (existing && existing.manifest.connections === 'single' && rt.repo.connections(appId).length > 0) {
          throw new InstallError(`${r.manifest.name} is already installed`, 'conflict');
        }
        const kind: SessionState['kind'] = existing ? 'connection' : 'install';
        // An installed app keeps its reviewed manifest: never plan steps from the new source.
        const steps = existing ? fromInstalled(appId).steps : r.steps;
        const { units, welcome } = planUnits(stepsFor(steps, { install: !existing, connection: true }));
        const state: SessionState = {
          ...baseState(kind, req),
          source: r.source,
          runner: r.runner,
          sourceRef: r.sourceRef,
          ...(r.imageRef ? { imageRef: r.imageRef } : {}),
          ...(r.imageDigest !== undefined ? { imageDigest: r.imageDigest } : {}),
          ...(r.sourceDir ? { sourceDir: r.sourceDir } : {}),
          ...(r.staging ? { staging: r.staging } : {}),
          ...(existing ? runtimeFields(appId) : {}),
          ext: {
            ...(r.ext.foregroundCommand ? { foreground_command: r.ext.foregroundCommand } : {}),
            explicit_permission: r.ext.explicitPermission,
            ...(r.updateStrategy ? { update_strategy: r.updateStrategy } : {}),
            ...(r.unofficial !== undefined ? { unofficial: r.unofficial } : {}),
          },
          label: req.label?.trim() || 'default',
          units,
          welcome,
          appExisted: !!existing,
        };
        if (existing) {
          db.prepare('UPDATE app_install_sessions SET kind = ? WHERE id = ?').run('connection', id);
          return { state, manifest: AppManifest.parse(existing.manifest), appId };
        }
        return { state, manifest: r.manifest, appId };
      });
      return sessionFor(id);
    },

    async addConnection(appId, label) {
      const { manifest, steps, runner, source } = fromInstalled(appId);
      const conns = rt.repo.connections(appId);
      if (manifest.connections === 'single' && conns.length > 0) {
        throw new InstallError(`${manifest.name} supports a single connection`, 'conflict');
      }
      const id = create('connection', appId, newId(), {});
      void begin(id, async () => {
        const { units, welcome } = planUnits(stepsFor(steps, { install: false, connection: true }));
        const state: SessionState = {
          ...baseState('connection', { source: appId, app_id: appId, ...(label ? { label } : {}) }),
          source,
          runner,
          sourceRef: appId,
          ...runtimeFields(appId),
          label: label?.trim() || (conns.length ? `account ${conns.length + 1}` : 'default'),
          units,
          welcome,
          appExisted: true,
        };
        return { state, manifest, appId };
      });
      return sessionFor(id);
    },

    async reconnect(connectionId) {
      const conn = rt.repo.connection(connectionId);
      if (!conn) throw new InstallError(`unknown connection ${connectionId}`, 'not_found');
      const { manifest, steps, runner, source } = fromInstalled(conn.app_id);
      const id = create('reconnect', conn.app_id, connectionId, {});
      void begin(id, async () => {
        const authSteps = stepsFor(steps, {
          install: false,
          connection: true,
          only: ['oauth', 'device_code', 'browser_login', 'secret'],
        });
        const { units } = planUnits(authSteps);
        const existingSecrets = await loadSecrets(rt, conn);
        const state: SessionState = {
          ...baseState('reconnect', { source: conn.app_id, app_id: conn.app_id }),
          source,
          runner,
          sourceRef: conn.app_id,
          ...runtimeFields(conn.app_id),
          label: conn.label,
          answers: { ...(rt.repo.state(connectionId)?.config ?? {}) },
          secrets: { ...existingSecrets.values },
          ...(existingSecrets.client ? { client: existingSecrets.client } : {}),
          units,
          appExisted: true,
        };
        return { state, manifest, appId: conn.app_id };
      });
      return sessionFor(id);
    },

    get(id) {
      const r = row(id);
      return r ? toSession(r) : undefined;
    },

    async answer(id, answers) {
      const r = row(id);
      if (!r) throw new InstallError(`unknown install session ${id}`, 'not_found');
      // Atomically claim the transition from awaiting_user -> running synchronously before
      // enqueuing so concurrent double-submits get a 409 conflict instead of racing.
      const updated = db
        .prepare(
          "UPDATE app_install_sessions SET status = 'running', updated_at = ? WHERE id = ? AND status = 'awaiting_user'",
        )
        .run(now(), id);
      if (updated.changes !== 1) {
        const cur = row(id);
        throw new InstallError(
          `the install session is ${cur?.status ?? r.status}, not waiting for an answer`,
          'conflict',
        );
      }
      void enqueue(id, () => step(id, { answers }));
      return sessionFor(id);
    },

    async cancel(id) {
      const r = row(id);
      if (!r) return undefined;
      clearWake(id);
      if (r.status === 'awaiting_user' || r.status === 'running') {
        await save(id, { status: 'cancelled', prompt: null, state: JSON.parse(r.state) as SessionState });
        db.prepare('DELETE FROM app_oauth_pending WHERE session_id = ?').run(id);
      }
      return toSession(row(id)!);
    },

    async oauthCallback(q) {
      const pending = db
        .prepare<{ session_id: string }>('SELECT session_id FROM app_oauth_pending WHERE state = ?')
        .get(q.state);
      if (!pending) return { session: null, ok: false, message: 'This sign-in link has expired or was already used.' };
      const id = pending.session_id;
      await enqueue(id, () => step(id, { callback: q }));
      const s = toSession(row(id)!);
      const ok = s.status === 'done' || (s.status !== 'error' && !s.error);
      return {
        session: s,
        ok,
        message: ok ? 'Signed in. You can close this window.' : `Sign-in failed: ${s.error ?? 'unknown error'}`,
      };
    },

    async settled(id) {
      for (let i = 0; i < 100; i++) {
        const p = work.get(id);
        if (!p) break;
        await p;
      }
      const r = row(id);
      return r ? toSession(r) : undefined;
    },

    async idle() {
      while (work.size) await Promise.all([...work.values()]);
    },
  };
}

export { ManifestError };
