import { z } from 'zod';
import { TimeOfDay, Urgency } from './common.js';
import { ServerTasksPolicy } from './server-tasks.js';

// ---------------------------------------------------------------------------
// Constants shared by core, the deploy scripts' generators and the CLI (§2, §4)
// ---------------------------------------------------------------------------

/** Ports (§2.2). Engines bind only to loopback. */
export const PORTS = {
  tailnet: 443,
  core: 7300,
  lan: 7443,
  llmCore: 7301,
  llmEmbed: 7302,
  gufo: 7303,
  searxng: 7304,
  browser: 7305,
  novnc: 7306,
  llmRerank: 7307,
  appMcp: 8080,
} as const;

/** Well-known thread ids (§1.2 C1/C3). */
export const THREAD_IDS = { main: 0, bulletin: -1, system: -2, private: -3 } as const;

/** Engine slot policy (§2.4). */
export const SLOTS = { main: 0, bulletin: 1, side: 2, worker: 3 } as const;
export const SLOT_COUNT = 4;

/** Engine profiles (§0, §2.4). */
export const EngineProfile = z.enum(['standard', 'lean', 'turbo', 'max']);
export type EngineProfile = z.infer<typeof EngineProfile>;

export const HardwareProfile = z.enum(['strix-128', 'strix-64', 'cuda', 'apple-silicon']);
export type HardwareProfile = z.infer<typeof HardwareProfile>;

/** Systemd/Quadlet units the supervisor manages. */
export const EngineUnit = z.enum([
  'ot-llm-core',
  'ot-llm-embed',
  'ot-llm-rerank',
  'ot-gufo',
  'ot-searxng',
  'ot-browser',
]);
export type EngineUnit = z.infer<typeof EngineUnit>;

/** Default paths (§2.3). */
export const PATHS = {
  optRoot: '/opt/opentruffle',
  configFile: '/etc/opentruffle/opentruffle.toml',
  vaultCred: '/etc/opentruffle/vault.cred',
  dataDir: '/var/lib/opentruffle',
} as const;

/** Paths relative to the data dir (§2.3). */
export const DATA_SUBDIRS = {
  db: 'db/opentruffle.sqlite',
  blobs: 'blobs/sha256',
  models: 'models',
  modelManifest: 'models/manifest.json',
  customModels: 'models/custom',
  customModelManifest: 'models/custom/manifest.json',
  serverTaskBackups: 'server-task-backups',
  adapters: 'adapters',
  dream: 'dream',
  evals: 'evals',
  slotCache: 'cache/slots',
  apps: 'apps',
  tools: 'tools',
  skills: 'skills',
  workspace: 'workspace',
  browserProfiles: 'browser-profiles',
  vault: 'vault/vault.age',
  backups: 'backups',
} as const;

/** llama-server core defaults (§2.4). */
export const CORE_ENGINE_DEFAULTS = {
  alias: 'core',
  ctxTotal: 524_288,
  ctxTotalReduced: 393_216,
  parallel: 4,
  ctxPerSlot: 131_072,
  batch: 2048,
  ubatch: 2048,
  specDraftNMax: 2,
  cacheReuse: 256,
  reasoningFormat: 'deepseek',
  kvBudgetBytes: 16 * 1024 ** 3,
} as const;

/** Embedding server defaults (§2.4). */
export const EMBED_ENGINE_DEFAULTS = {
  alias: 'embed',
  hfRepo: 'mradermacher/harrier-oss-v1-0.6b-GGUF',
  filename: 'harrier-oss-v1-0.6b.Q8_0.gguf',
  pooling: 'last',
  dim: 1024,
  mapDim: 1024,
  ctx: 32_768,
  parallel: 4,
  batch: 8192,
  queryInstruction: 'Instruct: Given a personal-assistant query, retrieve relevant memories and messages\nQuery: ',
  batchSize: 64,
} as const;

/** Optional cross-encoder reranker defaults (§2.4, §4.6). */
export const RERANK_ENGINE_DEFAULTS = {
  alias: 'rerank',
  hfRepo: 'ggml-org/Qwen3-Reranker-0.6B-Q8_0-GGUF',
  filename: 'qwen3-reranker-0.6b-q8_0.gguf',
  pooling: 'rank',
  ctx: 8192,
  parallel: 2,
  batch: 4096,
  topKIn: 40,
  timeoutMs: 1500,
} as const;

/** Agent loop limits (§4.1, §4.4, §4.5). */
export const AGENT_LIMITS = {
  maxSteps: 40,
  wallClockMs: 10 * 60_000,
  reflectDebounceMs: 90_000,
  compactionTriggerTokens: 96_000,
  compactionChunkTokens: 40_000,
  summaryRecompactTokens: 16_000,
  profileCapTokens: 1500,
  globalInsightsCapTokens: 1500,
  recallBudgetTokens: 750,
  recallMemories: 5,
  recallHistory: 3,
  bulletinDigestMax: 10,
  inlinedTopTools: 8,
} as const;

/** Retrieval constants (§4.6). */
export const RETRIEVAL = {
  chunkTokens: 512,
  chunkOverlap: 64,
  ftsTopK: 50,
  vecTopK: 50,
  graphTopK: 30,
  graphMaxHops: 2,
  graphHopDecay: 0.65,
  rerankTopK: 40,
  rrfK: 60,
  typeBoost: { profile: 1.3, memory: 1.2, node: 1.0, context_item: 0.9 },
  kindBoost: { decision: 1.35, preference: 1.35, fact: 1.2, episode: 1.05 },
  trustBoost: { user: 1.1, agent: 1.0, external: 0.85 },
  nodeHalfLifeDays: 45,
  mmrLambda: 0.7,
  dedupeCosine: 0.92,
  entityMergeCosine: 0.88,
  minNodeChars: 200,
} as const;

/** Home feed constants (§4.8). */
export const HOME = { maxActiveCards: 12, triageEveryMs: 120_000, triageBatch: 20 } as const;

/** Dream constants (§4.7). */
export const DREAM = {
  idleMs: 45 * 60_000,
  defaultWindow: ['01:00', '07:00'] as [string, string],
  durationHours: { light: 2, regular: 4, deep: 6 },
  minLessons: 40,
  minScoredTokens: 50_000,
  maxAppliesTo: 8,
  lintMaxOverlap6: 0.15,
  lintMaxChars: 600,
  heldoutFraction: 0.15,
  wakeRestartMs: 60_000,
} as const;

/** App runtime limits (§4.9). */
export const APP_LIMITS = {
  maxImageBytes: 200 * 1024 * 1024,
  memory: '512m',
  pidsLimit: 256,
  authFailuresBeforeIntervention: 3,
  mcpKeepAliveMs: 10 * 60_000,
} as const;

/**
 * Reserved migration number ranges per owner (§8.1). The migration runner
 * refuses files whose number falls outside the owning package's range.
 */
export const MIGRATION_RANGES = {
  db: [1, 99],
  agent: [100, 199],
  memory: [200, 299],
  proactive: [300, 399],
  apps: [400, 499],
  map: [500, 599],
  dream: [600, 699],
  server: [700, 799],
  notify: [800, 899],
  speech: [900, 999],
} as const satisfies Record<string, readonly [number, number]>;
export type MigrationOwner = keyof typeof MIGRATION_RANGES;

// ---------------------------------------------------------------------------
// opentruffle.toml (§2.3, §6.1 step 7)
// ---------------------------------------------------------------------------

export const LogLevel = z.enum(['trace', 'debug', 'info', 'warn', 'error', 'silent']);
export type LogLevel = z.infer<typeof LogLevel>;

export const OtConfig = z.object({
  hardware: HardwareProfile.default('strix-128'),
  profile: EngineProfile.default('standard'),
  data_dir: z.string().default(PATHS.dataDir),
  log_level: LogLevel.default('info'),
  /** Development mode: use mock-llm, relaxed cookies, etc. */
  dev: z.boolean().default(false),
  server: z
    .object({
      host: z.string().default('127.0.0.1'),
      port: z.number().int().default(PORTS.core),
      public_url: z.string().optional(),
      /**
       * The OAuth client ID metadata document (A6, `GET /oauth/client-metadata.json`): `auto`
       * (default: published when `public_url` looks internet-reachable), `on` (also on a tailnet
       * name, for Tailscale Funnel), `off`, or the https URL to publish it at. The installer's
       * `OT_OAUTH_CLIENT_METADATA_URL` (core.env, `install.sh --oauth-client-metadata`) wins.
       */
      oauth_client_metadata: z
        .string()
        .refine((v) => /^(auto|on|off)$/i.test(v.trim()) || /^https:\/\/\S+$/i.test(v.trim()), {
          message: 'expected auto, on, off or an https URL',
        })
        .optional(),
    })
    .prefault({}),
  lan: z
    .object({
      enabled: z.boolean().default(true),
      port: z.number().int().default(PORTS.lan),
      hostname: z.string().default('opentruffle.local'),
      cert_file: z.string().optional(),
      key_file: z.string().optional(),
    })
    .prefault({}),
  engines: z
    .object({
      core_url: z.string().default(`http://127.0.0.1:${PORTS.llmCore}`),
      embed_url: z.string().default(`http://127.0.0.1:${PORTS.llmEmbed}`),
      rerank_url: z.string().optional(),
      gufo_url: z.string().default(`http://127.0.0.1:${PORTS.gufo}`),
      searxng_url: z.string().default(`http://127.0.0.1:${PORTS.searxng}`),
      browser_url: z.string().default(`http://127.0.0.1:${PORTS.browser}`),
      novnc_url: z.string().default(`http://127.0.0.1:${PORTS.novnc}`),
      ctx_total: z.number().int().default(CORE_ENGINE_DEFAULTS.ctxTotal),
      parallel: z.number().int().default(CORE_ENGINE_DEFAULTS.parallel),
      /** 'systemd' in production; 'none' for dev (engines managed externally). */
      supervisor: z.enum(['systemd', 'none']).default('systemd'),
    })
    .prefault({}),
  /**
   * Dream's enabled flag, window and duration live in SettingsSchema.dream (the `settings` table,
   * edited via `GET|PUT /dreams/settings`), which is authoritative. The optional keys here only
   * seed those settings at first boot (when no `dream` settings row exists yet; see
   * settingsSeedFromConfig); later edits to the toml do not override them.
   */
  dream: z
    .object({
      enabled: z.boolean().optional(),
      window: z.tuple([TimeOfDay, TimeOfDay]).optional(),
      duration: z.enum(['light', 'regular', 'deep']).optional(),
      trainer_image: z.string().default('ghcr.io/cgaspart/dream-trainer:latest'),
      /** Optional override for the host HF bf16 base checkpoint directory mounted into the trainer. */
      base_model_dir: z.string().optional(),
    })
    .prefault({}),
  podman: z
    .object({
      socket: z.string().optional(),
      apps_network: z.string().default('ot-apps'),
    })
    .prefault({}),
  updates: z
    .object({
      check: z.boolean().default(false),
      channel: z.string().default('stable'),
    })
    .prefault({}),
});
export type OtConfig = z.infer<typeof OtConfig>;
export type OtConfigInput = z.input<typeof OtConfig>;

// ---------------------------------------------------------------------------
// Runtime settings (the `settings` table, edited from the PWA)
// ---------------------------------------------------------------------------

export const GlobalPermission = z.enum(['read_only', 'read_write', 'auto_review']);
export type GlobalPermission = z.infer<typeof GlobalPermission>;

export const AmbientProvider = z.enum(['none', 'wled', 'homeassistant']);
export type AmbientProvider = z.infer<typeof AmbientProvider>;

/** How long the model thinks before it answers (Qwen4's levels). */
export const ChatReasoningEffort = z.enum(['off', 'low', 'high']);
export type ChatReasoningEffort = z.infer<typeof ChatReasoningEffort>;

/**
 * Every settings key with its schema and default. The kernel Settings repo
 * stores one row per key (`settings.key`), value JSON-encoded.
 */
export const SettingsSchema = z.object({
  /** User's display name. */
  user_name: z.string().default(''),
  /** Assistant display name, chosen during onboarding (default: project name). */
  assistant_name: z.string().default('opentruffle'),
  timezone: z.string().default('UTC'),
  locale: z.string().default('en-US'),
  onboarding_complete: z.boolean().default(false),
  /** §4.3: the effective permission for connections set to 'default'. */
  global_permission: GlobalPermission.default('read_only'),
  /** §4.3: read_write payment tools under this amount do not need approval (null = always ask). */
  auto_pay_under_usd: z.number().nonnegative().nullable().default(null),
  custom_instructions: z.string().default(''),
  quiet_hours: z
    .object({ enabled: z.boolean().default(true), start: TimeOfDay.default('23:00'), end: TimeOfDay.default('07:30') })
    .prefault({}),
  notify_channels: z
    .object({
      telegram_chat_id: z.string().nullable().default(null),
      ntfy_url: z.string().nullable().default(null),
      ntfy_topic: z.string().nullable().default(null),
      min_urgency_outside_push: Urgency.default('high'),
    })
    .prefault({}),
  audio: z
    .object({
      voice: z.string().default('af_heart'),
      auto_speak: z.boolean().default(false),
      mic_device_id: z.string().nullable().default(null),
    })
    .prefault({}),
  ambient: z
    .object({
      provider: AmbientProvider.default('none'),
      wled_url: z.string().nullable().default(null),
      ha_entity_id: z.string().nullable().default(null),
      theme: z.string().default('default'),
      dim: z
        .object({
          enabled: z.boolean().default(false),
          from: TimeOfDay.default('20:00'),
          to: TimeOfDay.default('06:00'),
        })
        .prefault({}),
    })
    .prefault({}),
  frontier: z
    .object({
      enabled: z.boolean().default(false),
      provider: z.enum(['anthropic', 'openai']).nullable().default(null),
      model: z.string().nullable().default(null),
      approval: z.enum(['per_use', 'policy']).default('per_use'),
    })
    .prefault({}),
  web_search: z
    .object({
      provider: z.enum(['searxng', 'brave', 'exa']).default('searxng'),
    })
    .prefault({}),
  briefing: z.object({ enabled: z.boolean().default(true), time: TimeOfDay.default('08:30') }).prefault({}),
  airgap: z.boolean().default(false),
  remote: z
    .object({
      enabled: z.boolean().default(false),
      login_server: z
        .string()
        .min(1)
        .max(2048)
        .refine(
          (s) => {
            if (/\s/.test(s)) return false;
            try {
              const u = new URL(s);
              return u.protocol === 'https:' || u.protocol === 'http:';
            } catch {
              return false;
            }
          },
          { message: 'login_server must be an http:// or https:// URL' },
        )
        .nullable()
        .default(null),
    })
    .prefault({}),
  update_check: z.boolean().default(false),
  dream: z
    .object({
      enabled: z.boolean().default(true),
      window: z.tuple([TimeOfDay, TimeOfDay]).default(['01:00', '07:00']),
      duration: z.enum(['light', 'regular', 'deep']).default('regular'),
      review_before: z.boolean().default(false),
      /** Set by the install-time smoke test (§4.7.3). */
      mode: z.enum(['weights', 'insights_only']).default('weights'),
      mode_reason: z.string().nullable().default(null),
    })
    .prefault({}),
  /** Map rebuild cadence (§4.8 system automations). */
  map_rebuild_every: z.string().default('6h'),
  /** How long the model thinks in chats, unless a message asks for something else. */
  reasoning_effort: ChatReasoningEffort.default('low'),
  /** Delegated background server tasks policy (Settings → Permissions → Server tasks). */
  server_tasks: ServerTasksPolicy.prefault({}),
});
export type Settings = z.infer<typeof SettingsSchema>;
export type SettingsKey = keyof Settings;
export const SETTINGS_KEYS = Object.keys(SettingsSchema.shape) as SettingsKey[];

/** Fully defaulted settings object. */
export const defaultSettings = (): Settings => SettingsSchema.parse({});

/** Optional, with the top-level `.default()` removed (a missing key must stay missing). */
type PatchShape = {
  [K in SettingsKey]: z.ZodOptional<z.ZodType<Settings[K], z.input<(typeof SettingsSchema.shape)[K]>>>;
};

/**
 * `PUT /settings` body: any subset of the settings, each key replacing its whole value. Unlike
 * `SettingsSchema.partial()` (whose fields keep their `.default()`, so zod fills every key left
 * out), a key the client did not send is absent from the parsed patch. Nested objects that are
 * sent are still completed with their own defaults.
 */
export const SettingsPatch = z.object(
  Object.fromEntries(
    Object.entries(SettingsSchema.shape).map(([k, field]) => {
      let inner = field as z.ZodType;
      // `.default(v)` and `.prefault(v)` both fill a missing key; peel them off.
      while (inner instanceof z.ZodDefault || inner instanceof z.ZodPrefault) inner = inner.unwrap() as z.ZodType;
      return [k, inner.optional()];
    }),
  ) as unknown as PatchShape,
);
export type SettingsPatch = z.infer<typeof SettingsPatch>;

/**
 * First-boot settings seeded from opentruffle.toml (passed to the kernel's createSettings as
 * `seed`; applied only to keys that have no stored row).
 */
export function settingsSeedFromConfig(c: OtConfig): Partial<Settings> {
  const { enabled, window, duration } = c.dream;
  if (enabled === undefined && window === undefined && duration === undefined) return {};
  const dream = { ...defaultSettings().dream };
  if (enabled !== undefined) dream.enabled = enabled;
  if (window !== undefined) dream.window = window;
  if (duration !== undefined) dream.duration = duration;
  return { dream };
}
