import type {
  AgentApi,
  CardStore,
  ChatEngine,
  Clock,
  EmbedEngine,
  EventBus,
  JobQueue,
  Logger,
  MapView,
  OtConfig,
  Retriever,
  SettingsRepo,
  SqlDb,
} from '@opentruffle/shared';

/** Everything the map's components share (built once by createMap). */
export interface MapContext {
  db: SqlDb;
  bus: EventBus;
  jobs: JobQueue;
  clock: Clock;
  log: Logger;
  settings: SettingsRepo;
  config: OtConfig;
  chat: ChatEngine;
  embed: EmbedEngine;
  retriever: Retriever;
  agent: AgentApi;
  cards?: () => CardStore;
  newId: () => string;
}

/** Tunables (§4.11 values by default). */
export interface MapTuning {
  /** `now` view window (spec: last 7 days). */
  nowWindowMs: number;
  /** Deepest cluster depth index per view (`all`: 0–3, `now`: 0–2). */
  maxDepth: Record<MapView, number>;
  /** Items highlighted by a map query at most. */
  queryHighlights: number;
  /** A highlighted item scores at least this fraction of the best match. */
  queryRelative: number;
  /** Absolute cosine floor for a highlight. */
  queryMinCosine: number;
  /** `project_create` candidates score at least this fraction of the best match. */
  projectRelative: number;
  /** `project_create` candidates proposed at most. */
  projectCandidates: number;
  /** Representative titles sent to the labeller (spec: 12). */
  labelTitles: number;
  /** Max chunk vectors averaged per item (most recent first). */
  maxChunksPerItem: number;
  /** Per-call timeout of a cluster label request. */
  labelTimeoutMs: number;
  /** Consecutive failed label calls after which a rebuild stops asking the model. */
  labelMaxFailures: number;
}

export const DEFAULT_TUNING: MapTuning = {
  nowWindowMs: 7 * 86_400_000,
  maxDepth: { all: 3, now: 2 },
  queryHighlights: 24,
  queryRelative: 0.8,
  queryMinCosine: 0.05,
  projectRelative: 0.6,
  projectCandidates: 40,
  labelTitles: 12,
  maxChunksPerItem: 64,
  labelTimeoutMs: 30_000,
  labelMaxFailures: 3,
};

export const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function truncate(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : `${t.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

export function isoDay(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}
