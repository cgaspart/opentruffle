import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as agentPkg from '@opentruffle/agent';
import * as ambientPkg from '@opentruffle/ambient';
import * as appsPkg from '@opentruffle/apps';
import * as browserPkg from '@opentruffle/browser';
import * as connectorsPkg from '@opentruffle/connectors';
import { dbMigrationSource, migrate, openDb } from '@opentruffle/db';
import * as dreamPkg from '@opentruffle/dream';
import * as inference from '@opentruffle/inference';
import { createEventBus, createJobQueue, createSettings, type EventBusControl, systemClock } from '@opentruffle/kernel';
import * as mapPkg from '@opentruffle/map';
import * as memoryPkg from '@opentruffle/memory';
import * as notifyPkg from '@opentruffle/notify';
import * as proactivePkg from '@opentruffle/proactive';
import * as sandboxPkg from '@opentruffle/sandbox';
import {
  type BackupFile,
  type BuiltinApp,
  type ChatEngine,
  type Clock,
  type CustomModelCatalogPort,
  DATA_SUBDIRS,
  type DreamDeps,
  type EmbedEngine,
  JOB_TYPES,
  type JobQueueControl,
  type KernelDeps,
  type Logger,
  type OtConfig,
  type RestoreOutcome,
  type RestoreRequest,
  type RestoreResult,
  type ServerTaskHostPort,
  type SettingsRepo,
  type SqlDb,
  settingsSeedFromConfig,
  type TailscaleHostPort,
  type Vault,
} from '@opentruffle/shared';
import * as speechPkg from '@opentruffle/speech';
import { type Argon2Params, type AuthServices, createAuthServices } from './auth/index.js';
import { ExportDownloads, runBackup, runExport } from './backup.js';
import { type CommandRunner, execCommand } from './commands.js';
import { missingJobHandlers, registerSystemJobs, trackedJobs } from './jobs.js';
import { defaultRestart, listBackups, RestoreError, readLastRestore, stageRestore } from './restore.js';
import { createSecrets, type Secrets } from './secrets.js';
import { createServerState, type ServerState } from './state.js';
import {
  readProfileRecord,
  type ServerSupervisor,
  type SystemDeps,
  SystemService,
  writeProfileRecord,
} from './system.js';
import { Updates, type UpdatesDeps, updateCheckSeed } from './updates.js';

/** Directory of this package's migrations (range 0700–0799). */
export const SERVER_MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url));
export const serverMigrationSource = (): { owner: 'server'; dir: string } => ({
  owner: 'server',
  dir: SERVER_MIGRATIONS_DIR,
});

/** Every package's migrations, in the order the composition root applies them. */
export const migrationSources = () => [
  dbMigrationSource(),
  agentPkg.agentMigrationSource(),
  memoryPkg.memoryMigrationSource(),
  proactivePkg.proactiveMigrationSource(),
  appsPkg.appsMigrationSource(),
  mapPkg.mapMigrationSource(),
  dreamPkg.dreamMigrationSource(),
  serverMigrationSource(),
  notifyPkg.notifyMigrationSource(),
  speechPkg.speechMigrationSource(),
];

/** Parse `git describe --tags --match 'v[0-9]*'` into SemVer (`v0.2.0` → `0.2.0`, `v0.2.0-3-gabc` → `0.2.0+3.gabc`). */
export function parseGitDescribe(raw: string): string | null {
  const s = raw.trim().replace(/^v/, '');
  const ahead = /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)-(\d+)-g([0-9a-f]+)$/.exec(s);
  if (ahead) return `${ahead[1]}+${ahead[2]}.g${ahead[3]}`;
  if (/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/.test(s)) return s;
  return null;
}

/** The release version: `<release>/VERSION`, else package version, else git tag in a checkout. */
export function readVersion(dir: string = dirname(fileURLToPath(import.meta.url))): string {
  for (const f of [join(dir, '../../../VERSION'), join(dir, '../../VERSION')]) {
    try {
      const v = readFileSync(f, 'utf8').trim();
      if (/^\d+\.\d+\.\d+/.test(v)) return v;
    } catch {
      // not a release layout
    }
  }
  let pkgVersion: string | null = null;
  try {
    const v = (JSON.parse(readFileSync(join(dir, '../package.json'), 'utf8')) as { version?: string }).version;
    if (v && v !== '0.0.0') return v;
    if (v) pkgVersion = v;
  } catch {
    // no package.json next to the build
  }
  try {
    const described = execFileSync('git', ['-C', dir, 'describe', '--tags', '--match', 'v[0-9]*'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    });
    const parsed = parseGitDescribe(described);
    if (parsed) return parsed;
  } catch {
    // not a git checkout or no version tags
  }
  return pkgVersion ?? '0.0.0';
}

/** Callers that arrive while `fn` runs share its promise; the next call after it settles starts anew. */
export function singleFlight<T>(fn: () => Promise<T>): () => Promise<T> {
  let inflight: Promise<T> | null = null;
  return () => {
    inflight ??= fn().finally(() => {
      inflight = null;
    });
    return inflight;
  };
}

/** Seams for tests and dev; production leaves them unset. */
export interface CoreOptions {
  config: OtConfig;
  log: Logger;
  clock?: Clock;
  version?: string;
  /** An open database (default `<data>/db/opentruffle.sqlite`); migrations are applied either way. */
  db?: SqlDb;
  fetch?: typeof fetch;
  /** External commands (systemctl, tailscale, journalctl). */
  run?: CommandRunner;
  chat?: ChatEngine;
  embed?: EmbedEngine;
  supervisor?: ServerSupervisor;
  vault?: Vault;
  trainer?: DreamDeps['trainer'];
  dreamTuning?: dreamPkg.DreamOptions['tuning'];
  dreamAutoStart?: boolean;
  speechEngine?: speechPkg.SpeechEngine;
  sandboxRunner?: sandboxPkg.SandboxRunner;
  browserDriver?: browserPkg.BrowserDriver;
  appsProcessRunner?: appsPkg.AppRunner;
  /** `false` disables Podman for apps even when a socket is configured. */
  podman?: boolean;
  /**
   * The OAuth client ID metadata document URL (A6). Default: OT_OAUTH_CLIENT_METADATA_URL, else
   * `server.oauth_client_metadata`, else derived from `server.public_url` when authorization
   * servers can reach it; `null` turns it off.
   */
  clientMetadataUrl?: string | null;
  mapRunner?: mapPkg.MapOptions['runner'];
  /** Video caption analyser (default: ffmpeg on PATH; null turns video captions off). */
  videoAnalyzer?: memoryPkg.VideoAnalyzer | null;
  agentLimits?: agentPkg.AgentOptions['limits'];
  argon2?: Argon2Params;
  /**
   * How core restarts after `POST /system/restore` (default: SIGTERM under systemd, which restarts
   * it; null outside systemd, where the restore is applied at the next manual start).
   */
  restart?: (() => void) | null;
  system?: Partial<Pick<SystemDeps, 'connector' | 'statusFile' | 'testTarget' | 'sysfs' | 'systemd' | 'recentLogs'>>;
  updates?: Partial<Pick<UpdatesDeps, 'apiBase' | 'download' | 'repo' | 'updateTarget'>>;
  /** Override custom model discovery/download options or host boundary services (tests). */
  customModels?: Partial<inference.CustomModelCatalogOptions>;
  serverTaskHost?: Partial<ServerTaskHostPort>;
  serverTaskLoginPollMs?: number;
  /**
   * More built-in apps, offered next to the first-party connectors (a dev world's demo apps,
   * tests). Their bundle ids must not clash with the connectors'.
   */
  builtinApps?: BuiltinApp[];
}

/** Every module, wired. The HTTP app is built from this (app.ts); main.ts starts and stops it. */
export interface Core {
  readonly config: OtConfig;
  readonly version: string;
  readonly startedAt: number;
  readonly db: SqlDb;
  readonly bus: EventBusControl;
  readonly jobs: JobQueueControl;
  readonly clock: Clock;
  readonly log: Logger;
  readonly settings: SettingsRepo;
  readonly state: ServerState;
  readonly kernel: KernelDeps;
  readonly chat: ChatEngine;
  readonly embed: EmbedEngine;
  readonly supervisor: ServerSupervisor;
  readonly vault: Vault;
  readonly secrets: Secrets;
  readonly frontier: ReturnType<typeof inference.createFrontierClient>;
  readonly customModels: CustomModelCatalogPort;
  readonly memory: memoryPkg.MemoryModuleFull;
  readonly notifier: notifyPkg.NotifierModule;
  readonly agent: agentPkg.Agent;
  readonly agentDeps: agentPkg.AgentFactoryDeps;
  readonly proactive: proactivePkg.ProactiveModule;
  readonly apps: appsPkg.AppsModule;
  readonly appsDeps: appsPkg.AppsModuleDeps;
  readonly browser: browserPkg.BrowserModule;
  readonly browserDeps: browserPkg.BrowserModuleDeps;
  readonly sandbox: sandboxPkg.SandboxModule;
  readonly sandboxDeps: sandboxPkg.SandboxModuleDeps;
  readonly speech: speechPkg.SpeechModule;
  readonly speechDeps: speechPkg.SpeechModuleDeps;
  readonly map: mapPkg.MapModuleFull;
  readonly dream: dreamPkg.DreamModule;
  readonly ambient: ambientPkg.AmbientModule;
  readonly ambientDeps: ambientPkg.AmbientModuleDeps;
  readonly notifyDeps: notifyPkg.NotifyModuleDeps;
  readonly auth: AuthServices;
  readonly system: SystemService;
  readonly updates: Updates;
  readonly downloads: ExportDownloads;
  backup(): ReturnType<typeof runBackup>;
  exportData(): ReturnType<typeof runExport>;
  /** `GET /system/backups`. */
  listBackups(): BackupFile[];
  /** `GET /system/backups` `last_restore`. */
  lastRestore(): RestoreOutcome | null;
  /** `POST /system/restore`: stage the backup, then restart (applied by start.ts). */
  restore(req: RestoreRequest): Promise<RestoreResult>;
  /** Job types with a registered handler. */
  registeredJobs(): string[];
  /** Re-read the installer's files (air-gap marker; profile record when it changed underneath). */
  resync(): { airgap: boolean; profile: string };
  /** Start the job queue, proactive scheduler and timers. */
  start(): void;
  /** Stop everything and close the database. */
  stop(): Promise<void>;
}

/**
 * The composition root (§3.1): the only place that knows every package. Builds the kernel, the
 * engines, then each domain package with its real `create*`, registers every ToolProvider on the
 * agent and every job handler, and syncs the installer's state (air-gap marker, engine profile).
 */
export function createCore(o: CoreOptions): Core {
  const { config } = o;
  const clock = o.clock ?? systemClock;
  const log = o.log;
  const version = o.version ?? readVersion();
  const startedAt = clock.now();
  const dataDir = config.data_dir;
  const run = o.run ?? execCommand;
  const fetchFn = o.fetch ?? globalThis.fetch.bind(globalThis);

  // ---- kernel ---------------------------------------------------------------------------------
  const db = o.db ?? openDb(join(dataDir, DATA_SUBDIRS.db));
  migrate(db, { sources: migrationSources(), now: () => clock.now() });
  const bus = createEventBus({ db, clock, log: log.child({ mod: 'bus' }) });
  const tracked = trackedJobs(createJobQueue({ db, clock, log: log.child({ mod: 'jobs' }) }));
  const jobs = tracked.jobs;
  // `[updates] check` seeds the setting at first boot only (insert-if-absent): from then on
  // Settings → System is the authority, and the toml cannot override the owner's choice.
  const settings = createSettings({
    db,
    clock,
    log,
    seed: { ...settingsSeedFromConfig(config), ...updateCheckSeed(config) },
  });
  const state = createServerState(db, clock);
  const kernel: KernelDeps = { db, bus, jobs, clock, log, settings, config };
  const workspaceDir = join(dataDir, DATA_SUBDIRS.workspace);
  for (const sub of [DATA_SUBDIRS.blobs, DATA_SUBDIRS.models, DATA_SUBDIRS.workspace, 'run'])
    mkdirSync(join(dataDir, sub), { recursive: true });

  // ---- installer state: engine profile record (the air-gap marker is synced below) -------------
  const recorded = readProfileRecord(dataDir);

  // ---- engines --------------------------------------------------------------------------------
  const supervisor: ServerSupervisor =
    o.supervisor ??
    inference.createSupervisor({
      clock,
      log,
      config,
      fetch: fetchFn,
      ...(recorded ? { initialProfile: recorded } : {}),
      onProfileChange: (p) => writeProfileRecord(dataDir, p),
    });
  const { chat, background } = inference.chatFirst(
    o.chat ??
      inference.createChatEngine({
        clock,
        log,
        config,
        fetch: fetchFn,
        baseUrl: inference.chatEngineUrl(config),
        profile: () => supervisor.profile(),
      }),
  );
  const embed =
    o.embed ?? inference.createEmbedEngine({ clock, log, config, fetch: fetchFn, baseUrl: config.engines.embed_url });

  // ---- vault and secrets ----------------------------------------------------------------------
  const vault =
    o.vault ??
    appsPkg.createFileVault({
      path: join(dataDir, DATA_SUBDIRS.vault),
      keys: [
        appsPkg.systemdCredsKeySource({}),
        ...(config.dev ? [appsPkg.fileKeySource(join(dataDir, 'vault', 'vault.key'))] : []),
      ],
      log: log.child({ mod: 'vault' }),
    });
  const secrets = createSecrets(() => vault);
  const frontier = inference.createFrontierClient({
    clock,
    log,
    config,
    fetch: fetchFn,
    settings,
    secret: (k) => secrets.get(k),
  });
  const customModels = inference.createCustomModelCatalog({
    clock,
    log,
    config,
    fetch: fetchFn,
    dataDir,
    ...(o.customModels ?? {}),
  });

  // ---- domain packages ------------------------------------------------------------------------
  let proactive: proactivePkg.ProactiveModule | undefined;
  let dream: dreamPkg.DreamModule | undefined;
  /** Set once the SystemService exists (the long-context runner asks it about profile switches). */
  let systemRef: SystemService | undefined;
  // Video captions (memory) need speech-to-text and the agent's blob store, both built later.
  let speechRef: speechPkg.SpeechModule | undefined;
  let agentRef: agentPkg.Agent | undefined;
  // Background callers (memory, proactive, map, dream) share slot 3 with agent compaction/reviewer:
  // serialize them through agent.slots so nothing evicts slot 3 between warmMain() and saveSlot().
  const workerChat = agentPkg.serializeWorkerChat(background, () => agentRef?.slots);
  const memory = memoryPkg.createMemory({
    ...kernel,
    chat: workerChat,
    embed,
    cards: () => requireProactive().cards,
    video: {
      ...(o.videoAnalyzer !== undefined ? { analyzer: o.videoAnalyzer } : {}),
      transcribe: async (audio, mime, signal) => {
        if (!speechRef) throw new Error('speech is not ready');
        if (signal?.aborted) throw signal.reason ?? new Error('aborted');
        const fn = speechRef.transcribe as unknown as (
          a: Buffer,
          m: string,
          s?: AbortSignal,
        ) => Promise<{ text: string }>;
        const pending = fn(audio, mime, signal);
        if (!signal) return (await pending).text;
        return await new Promise<string>((resolve, reject) => {
          const onAbort = () => reject(signal.reason ?? new Error('aborted'));
          signal.addEventListener('abort', onAbort, { once: true });
          pending.then(
            (r) => {
              signal.removeEventListener('abort', onAbort);
              resolve(r.text);
            },
            (err) => {
              signal.removeEventListener('abort', onAbort);
              reject(err);
            },
          );
        });
      },
      attachments: () => agentRef?.attachments,
    },
  });
  const notifyDeps: notifyPkg.NotifyModuleDeps = { ...kernel, vault, fetch: fetchFn };
  const notifier = notifyPkg.createNotifier(notifyDeps);
  // One-off long-context jobs (§1.4 L4): core restarts with the native 1M context for one job.
  // The restart goes through Dream's engine lock, so it never overlaps a night, a smoke test or an
  // adapter change; while either holds the engines the job waits and retries.
  const longEngine = inference.createLongContextEngine({ clock, log, config, supervisor, dataDir });
  const longContext: agentPkg.LongContextRunner = {
    maxTokens: longEngine.maxTokens,
    available: () => longEngine.available(),
    active: () => longEngine.active(),
    // Checked before a job gathers its material, slot-sized ones too: during a night, a smoke test,
    // an adapter change or a profile switch core may be stopped or restarting.
    busy() {
      if (systemRef?.profileSwitching()) return { reason: 'an engine profile switch is running', retryAfterMs: 60_000 };
      const why = dream?.orchestrator.busyReason();
      return why ? { reason: `the engines are busy (${why})`, retryAfterMs: 60_000 } : null;
    },
    async run(fn, ro) {
      if (systemRef?.profileSwitching()) {
        throw new agentPkg.LongContextBusyError('an engine profile switch is running', 60_000);
      }
      let entered = false;
      try {
        return await requireDream().orchestrator.exclusive('a long-context job', () => {
          entered = true;
          return longEngine.run(fn, ro);
        });
      } catch (err) {
        if (!entered && err instanceof dreamPkg.DreamConflictError) {
          throw new agentPkg.LongContextBusyError(err.message);
        }
        if (err instanceof inference.LongContextError && err.code === 'busy') {
          throw new agentPkg.LongContextBusyError(err.message, 60_000);
        }
        throw err;
      }
    },
  };
  const tailscaleHost: TailscaleHostPort = {
    inspect: () => {
      if (!systemRef) throw new Error('system service is not ready');
      return systemRef.inspectTailscale();
    },
    install: () => {
      if (!systemRef) throw new Error('system service is not ready');
      return systemRef.installTailscale();
    },
    connect: (loginServer) => {
      if (!systemRef) throw new Error('system service is not ready');
      return systemRef.connectTailscale(loginServer);
    },
    enableServe: (loginServer) => {
      if (!systemRef) throw new Error('system service is not ready');
      return systemRef.enableTailscaleServe(loginServer);
    },
    snapshotServe: () => {
      if (!systemRef) throw new Error('system service is not ready');
      return systemRef.snapshotTailscaleServe();
    },
    restoreServe: (snap) => {
      if (!systemRef) throw new Error('system service is not ready');
      return systemRef.restoreTailscaleServe(snap);
    },
  };
  const serverTaskHost: ServerTaskHostPort = {
    customModels,
    tailscale: tailscaleHost,
    backupsDir: join(dataDir, DATA_SUBDIRS.serverTaskBackups),
    ...(o.serverTaskHost ?? {}),
  };
  const agentDeps: agentPkg.AgentFactoryDeps = {
    ...kernel,
    chat,
    memory,
    retriever: memory.retriever,
    notifier,
    dream: () => requireDream(),
    blobsDir: join(dataDir, DATA_SUBDIRS.blobs),
    workspaceDir,
    serverTaskHost,
    ...(o.serverTaskLoginPollMs !== undefined ? { serverTaskLoginPollMs: o.serverTaskLoginPollMs } : {}),
    ...(o.agentLimits ? { limits: o.agentLimits } : {}),
    longContext,
    deferRecover: true,
  };
  const agent = agentPkg.createAgent(agentDeps);
  agentRef = agent;
  proactive = proactivePkg.createProactive({
    ...kernel,
    agent,
    retriever: memory.retriever,
    memory,
    notifier,
    chat: workerChat,
  });
  const requireProactive = () => {
    if (!proactive) throw new Error('proactive is not ready');
    return proactive;
  };
  const podmanSocket = config.podman.socket ?? process.env.CONTAINER_HOST?.replace(/^unix:\/\//, '');
  const builtinApps: BuiltinApp[] = [
    ...connectorsPkg.builtinApps.map((app) =>
      app.manifest.bundle_id === connectorsPkg.GITHUB_BUNDLE_ID
        ? connectorsPkg.createGithubApp({ clientId: process.env.OT_GITHUB_OAUTH_CLIENT_ID })
        : app,
    ),
    ...(o.builtinApps ?? []),
  ];
  const appsDeps: appsPkg.AppsModuleDeps = {
    ...kernel,
    sink: proactive,
    notifier,
    scheduler: proactive.scheduler,
    cards: proactive.cards,
    embed,
    builtinApps,
    vault,
    fetch: fetchFn,
    attachments: agent.attachments,
    // Inline setup and sign-in prompts in Convo (C5): apps reports, the agent keeps the nodes.
    convo: agent.userActions,
    clientMetadataUrl:
      o.clientMetadataUrl !== undefined
        ? o.clientMetadataUrl
        : appsPkg.resolveClientMetadataUrl(config.server.public_url, process.env, config.server.oauth_client_metadata),
    ...(podmanSocket && o.podman !== false ? { podmanSocket } : {}),
    ...(o.podman === false ? { podmanRunner: null } : {}),
    ...(o.appsProcessRunner ? { processRunner: o.appsProcessRunner } : {}),
  };
  const apps = appsPkg.createApps(appsDeps);
  // The agent reads `apps` lazily (dynamic app tools, app_call): late-bind it on the same deps object.
  agentDeps.apps = apps;

  const browserDeps: browserPkg.BrowserModuleDeps = {
    ...kernel,
    vault,
    fetch: fetchFn,
    attachments: agent.attachments,
    ...(o.browserDriver ? { driver: o.browserDriver } : {}),
  };
  const browser = browserPkg.createBrowser(browserDeps);
  try {
    // The ot-browser container reads the control token from the profiles volume at start.
    browser.vncToken();
  } catch (err) {
    log.warn('could not create the browser control token', { err });
  }

  const sandboxDeps: sandboxPkg.SandboxModuleDeps = {
    ...kernel,
    agent,
    gate: agent.gate,
    apps,
    notifier,
    sink: proactive,
    attachments: agent.attachments,
    ...(agent.workspace ? { workspace: agent.workspace } : {}),
    ...(o.sandboxRunner
      ? { runner: o.sandboxRunner }
      : config.dev
        ? { runner: sandboxPkg.createProcessRunner({ log }) }
        : {}),
  };
  const sandbox = sandboxPkg.createSandbox(sandboxDeps);

  const speechDeps: speechPkg.SpeechModuleDeps = {
    ...kernel,
    modelsDir: join(dataDir, DATA_SUBDIRS.models),
    agent,
    attachments: agent.attachments,
    ...(o.speechEngine ? { engine: o.speechEngine } : {}),
  };
  const speech = speechPkg.createSpeech(speechDeps);
  speechRef = speech;

  const map = mapPkg.createMap({
    ...kernel,
    chat: workerChat,
    embed,
    retriever: memory.retriever,
    agent,
    cards: () => requireProactive().cards,
    ...(o.mapRunner ? { runner: o.mapRunner } : {}),
  });

  dream = dreamPkg.createDream({
    ...kernel,
    chat: workerChat,
    supervisor,
    agent,
    memory,
    retriever: memory.retriever,
    notifier,
    profile: () => supervisor.profile(),
    ...(o.trainer ? { trainer: o.trainer } : {}),
    ...(o.dreamTuning ? { tuning: o.dreamTuning } : {}),
    autoStart: false,
  });
  const requireDream = () => {
    if (!dream) throw new Error('dream is not ready');
    return dream;
  };

  const ambientDeps: ambientPkg.AmbientModuleDeps = { ...kernel, vault, fetch: fetchFn };
  const ambient = ambientPkg.createAmbient(ambientDeps);

  // ---- tools: every package's ToolProvider on the agent (proactive registers its own) ----------
  const providers = [
    memory.toolProvider,
    appsPkg.tools({ ...appsDeps, apps }),
    connectorsPkg.tools({
      settings,
      config,
      log: log.child({ pkg: 'connectors' }),
      fetch: fetchFn,
      secret: (k) => secrets.get(k),
    }),
    notifyPkg.tools({ ...notifyDeps, notifier }),
    browser.provider,
    sandbox.provider,
    speechPkg.tools({ ...speechDeps, speech }),
    map.toolProvider,
    dream.toolProvider,
    ambientPkg.tools({ ...ambientDeps, ambient }),
    inference.frontierTools({ db, settings, log, frontier }),
  ];
  for (const p of providers) agent.registerProvider(p);

  // ---- server services --------------------------------------------------------------------------
  const auth = createAuthServices(db, clock, state, {
    rpName: () => settings.get('assistant_name') || 'opentruffle',
    ...(o.argon2 ? { argon2: o.argon2 } : {}),
  });
  let updatesRef: Updates | undefined;
  const system = new SystemService({
    db,
    config,
    settings,
    clock,
    log: log.child({ mod: 'system' }),
    run,
    supervisor,
    dream: () => dream,
    engineBusy: () => dream?.orchestrator.busyReason() ?? null,
    engineLock: (label, fn) => requireDream().orchestrator.exclusive(label, fn),
    onAirgapEnable: () => updatesRef?.abortDownload(),
    longContextActive: () => longEngine.active() !== null,
    longContext: () => agent.longJobs.engineState(),
    version,
    startedAt,
    ...o.system,
  });
  systemRef = system;
  const updates = new Updates({
    dataDir,
    version,
    config,
    settings,
    state,
    clock,
    log: log.child({ mod: 'updates' }),
    run,
    fetch: fetchFn,
    notifier,
    cards: () => proactive?.cards,
    ...o.updates,
  });
  updatesRef = updates;
  const downloads = new ExportDownloads(clock);
  const backupDeps = { db, dataDir, clock, log: log.child({ mod: 'backup' }) };
  // One run of each at a time: the nightly job, "Back up now" and a double click share the run in
  // flight instead of writing the same day's files concurrently.
  const backup = singleFlight(() => runBackup(backupDeps));
  const exportData = singleFlight(() => runExport({ ...backupDeps, downloads }));
  registerSystemJobs({ jobs, backup, updates, airgap: () => settings.get('airgap') });
  const restart = o.restart === undefined ? defaultRestart() : o.restart;
  /** One restore at a time: `staging` from before the first await, `restarting` once staged. */
  let restoreState: 'idle' | 'staging' | 'restarting' = 'idle';

  const missing = missingJobHandlers(tracked.registered());
  if (missing.length) throw new Error(`no handler registered for job types: ${missing.join(', ')}`);

  // ---- installer sync ---------------------------------------------------------------------------
  system.syncAirgapFromMarker();
  if (!recorded && !o.supervisor) {
    try {
      writeProfileRecord(dataDir, supervisor.profile());
    } catch (err) {
      log.warn('could not record the engine profile', { err });
    }
  }

  let started = false;
  let stopped = false;
  let maintenanceTimer: ReturnType<typeof setInterval> | null = null;
  const BUS_RETENTION_MS = 72 * 3600_000;
  const MAINTENANCE_INTERVAL_MS = 3600_000;
  const runMaintenance = () => {
    try {
      auth.sessions.prune();
      bus.prune(clock.now() - BUS_RETENTION_MS);
    } catch (err) {
      log.warn('periodic maintenance failed', { err });
    }
  };
  const ensureUpdateSchedule = () => {
    const exists = db
      .prepare(
        "SELECT 1 FROM schedules WHERE owner = 'system' AND json_extract(action, '$.type') = 'job' AND json_extract(action, '$.job') = ? LIMIT 1",
      )
      .get(JOB_TYPES.updateCheck);
    if (exists) return;
    proactive?.scheduler.create({
      name: 'Release update check',
      spec: { kind: 'times', run_times: ['05:15'] },
      action: { type: 'job', job: JOB_TYPES.updateCheck },
      owner: 'system',
    });
  };

  const core: Core = {
    config,
    version,
    startedAt,
    db,
    bus,
    jobs,
    clock,
    log,
    settings,
    state,
    kernel,
    chat,
    embed,
    supervisor,
    vault,
    secrets,
    frontier,
    customModels,
    memory,
    notifier,
    agent,
    agentDeps,
    proactive,
    apps,
    appsDeps,
    browser,
    browserDeps,
    sandbox,
    sandboxDeps,
    speech,
    speechDeps,
    map,
    dream,
    ambient,
    ambientDeps,
    notifyDeps,
    auth,
    system,
    updates,
    downloads,
    backup,
    exportData,
    listBackups: () => listBackups(dataDir),
    lastRestore: () => readLastRestore(dataDir),
    async restore(req) {
      // The flag is set before the first await, so a second request cannot pass this check while
      // the first is still staging (both would fill the restore directory at once).
      if (restoreState === 'restarting')
        throw new RestoreError(409, 'restore_pending', 'a restore is already staged; core is restarting');
      if (restoreState === 'staging')
        throw new RestoreError(409, 'restore_in_progress', 'another restore is being staged');
      restoreState = 'staging';
      let staged: Awaited<ReturnType<typeof stageRestore>>;
      try {
        staged = await stageRestore(
          { dataDir, log: log.child({ mod: 'restore' }), now: () => clock.now(), live: db },
          req,
        );
      } catch (err) {
        restoreState = 'idle';
        throw err;
      }
      restoreState = restart ? 'restarting' : 'idle';
      if (restart) restart();
      return {
        backup: staged.backup,
        extras: staged.extras,
        restarting: restart !== null,
        staged_at: staged.staged_at,
      };
    },
    registeredJobs: () => tracked.registered(),
    resync() {
      const airgap = system.syncAirgapFromMarker();
      const rec = readProfileRecord(dataDir);
      if (rec && rec !== supervisor.profile()) {
        log.warn('the recorded engine profile differs from the running one; switch it with the control channel', {
          recorded: rec,
          running: supervisor.profile(),
        });
      }
      return { airgap, profile: supervisor.profile() };
    },
    start() {
      if (started) return;
      started = true;
      stopped = false;
      try {
        ensureUpdateSchedule();
      } catch (err) {
        log.warn('could not create the update-check schedule', { err });
      }
      jobs.start();
      requireProactive().start();
      // A core process that died mid long-context job left core on the long launch: restore it
      // under the shared engine lock BEFORE Dream starts and BEFORE queued agent/long jobs recover.
      void requireDream()
        .orchestrator.exclusive('restoring the core context', () => longEngine.recover())
        .catch((err: unknown) => log.warn('could not restore the core engine context', { err }))
        .finally(() => {
          if (stopped) return;
          if (o.dreamAutoStart !== false) requireDream().start();
          agent.recover();
        });
      runMaintenance();
      maintenanceTimer = setInterval(runMaintenance, MAINTENANCE_INTERVAL_MS);
      maintenanceTimer.unref?.();
      // Remote access left on (a reboot, or a sign-in that finished after the toggle answered):
      // put `tailscale serve` back in place once the node runs.
      system.watchRemote();
      log.info('core started', { version, profile: supervisor.profile(), airgap: settings.get('airgap') });
    },
    async stop() {
      stopped = true;
      const step = async (what: string, fn: () => unknown) => {
        try {
          await fn();
        } catch (err) {
          log.warn(`shutdown: ${what} failed`, { err });
        }
      };
      if (maintenanceTimer) {
        clearInterval(maintenanceTimer);
        maintenanceTimer = null;
      }
      updates.abortDownload();
      system.unwatchRemote();
      // Stop schedulers/timers first, then drain jobs BEFORE stopping agent so leased jobs
      // cannot run against stopped subsystems.
      await step('proactive', () => proactive?.stop());
      await step('dream', () => dream?.stop());
      await step('jobs', () => jobs.stop());
      await step('agent', () => agent.stop());
      await step('ambient', () => ambient.stop());
      await step('speech', () => speech.close());
      await step('apps', () => apps.close());
      if (!o.db) await step('db', () => db.close());
    },
  };
  return core;
}
