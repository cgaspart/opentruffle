/**
 * @opentruffle/memory — Layer 2 memory plus the global retrieval index (§3.2, §4.6):
 * 4-way TEMPR recall (FTS5 + sqlite-vec + entity-graph hop + temporal filter) with optional
 * mxbai-rerank-large-v2 cross-encoder reranking, bi-temporal ADD-only structured memory,
 * canonical entities, the reflector, sweeper and weekly review, memory tools and HTTP routes.
 *
 * Factories (shared/interfaces.ts): `createMemory(deps): MemoryModule`, `http(deps): Hono`,
 * `tools(deps): ToolProvider`. Migrations (range 0200–0299): `memoryMigrationSource()`.
 */
import { fileURLToPath } from 'node:url';
import { createIdGenerator } from '@opentruffle/kernel';
import {
  type CreateMemory,
  type InsightScope,
  JOB_TYPES,
  type MemoryDeps,
  type MemoryModule,
  type ToolProvider,
} from '@opentruffle/shared';
import type { Hono } from 'hono';
import { type Captioner, createCaptioner, type VideoCaptionDeps } from './captions.js';
import type { MemoryContext } from './context.js';
import { createEntities, type Entities } from './entities.js';
import { createMemoryHttp } from './http.js';
import { createIndexer, type Indexer } from './indexer.js';
import { createInsights, type Insights } from './insights.js';
import { loadPrompts, type Prompts } from './prompts.js';
import { recallFor } from './recall.js';
import { createReflector, type Reflector } from './reflector.js';
import { createRepo, type Repo } from './repo.js';
import { createRerankEngine } from './rerank.js';
import { createRetrieval, type Retrieval } from './retrieve.js';
import { createSweeper, type Sweeper } from './sweeper.js';
import { memoryToolProvider } from './tools.js';
import { ffmpegVideoAnalyzer } from './video.js';
import { createWeeklyReview, type WeeklyReview } from './weekly-review.js';
import { createWriter, type Writer } from './writer.js';
import { createMemoryWrites } from './writes.js';

export * from './captions.js';
export * from './chunker.js';
export * from './context.js';
export * from './entities.js';
export * from './fts.js';
export * from './graph.js';
export * from './http.js';
export * from './indexer.js';
export * from './insights.js';
export * from './llm.js';
export * from './prompts.js';
export * from './recall.js';
export * from './reflector.js';
export * from './repo.js';
export * from './rerank.js';
export * from './retrieve.js';
export * from './sweeper.js';
export * from './temporal.js';
export * from './tools.js';
export * from './trust.js';
export * from './video.js';
export * from './weekly-review.js';
export * from './writer.js';
export * from './writes.js';

// ---------------------------------------------------------------------------
// Migrations (range 0200–0299, §8.1)
// ---------------------------------------------------------------------------

/** This package's migrations directory (works from both src/ and dist/). */
export const MEMORY_MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url));
/** Migration source for `@opentruffle/db`'s `migrate(db, {sources})`. */
export const memoryMigrationSource = (): { owner: 'memory'; dir: string } => ({
  owner: 'memory',
  dir: MEMORY_MIGRATIONS_DIR,
});

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export interface MemoryOptions {
  /** Prompt overrides (`prompts/<name>.md` otherwise). */
  prompts?: Partial<Prompts>;
  /** Register the memory.* job handlers (default true). `http`/`tools` without a module set false. */
  registerJobs?: boolean;
  /**
   * Enqueue `memory.weekly_review` for the next Sunday 02:00 (user timezone) and again after each
   * run. Default false: proactive's system automations own the weekly schedule (§4.8).
   */
  scheduleWeeklyReview?: boolean;
  /**
   * Build a reranker client from `config.engines.rerank_url` when `rerank` is not passed
   * (default true). The lean profile leaves the URL unset, so retrieval uses RRF + MMR.
   */
  autoRerank?: boolean;
  /** Blob reader for image captions (default: the content-addressed blob store under data_dir). */
  readBlob?: (sha256: string) => Promise<Buffer>;
  /**
   * Video captions: keyframes (default analyser: ffmpeg/ffprobe on PATH; `analyzer: null` turns
   * video captions off), speech-to-text for the audio track and the poster writer (both lazy).
   */
  video?: VideoCaptionDeps;
}

export type MemoryModuleDeps = MemoryDeps & MemoryOptions;

/** The full memory module: MemoryApi + retriever, plus the internals other tooling may use. */
export interface MemoryModuleFull extends MemoryModule {
  retriever: Retrieval;
  ctx: MemoryContext;
  repo: Repo;
  insights: Insights;
  entities: Entities;
  indexer: Indexer;
  writer: Writer;
  reflector: Reflector;
  sweeper: Sweeper;
  weeklyReview: WeeklyReview;
  captioner: Captioner;
  /** The memory ToolProvider (§4.2). */
  toolProvider: ToolProvider;
  /** The memory routes (§3.4), mounted under /api by the server. */
  routes(): Hono;
}

function buildModule(deps: MemoryModuleDeps): MemoryModuleFull {
  const log = deps.log.child({ pkg: 'memory' });
  const rerank =
    deps.rerank ??
    (deps.autoRerank !== false && deps.config.engines.rerank_url
      ? createRerankEngine({ clock: deps.clock, log, config: deps.config, baseUrl: deps.config.engines.rerank_url })
      : undefined);
  const ctx: MemoryContext = {
    db: deps.db,
    bus: deps.bus,
    jobs: deps.jobs,
    clock: deps.clock,
    log,
    settings: deps.settings,
    config: deps.config,
    chat: deps.chat,
    embed: deps.embed,
    rerank,
    cards: deps.cards,
    newId: createIdGenerator(deps.clock),
    prompts: loadPrompts(deps.prompts),
  };
  const indexer = createIndexer(ctx);
  const entities = createEntities(ctx, indexer);
  const repo = createRepo(ctx, indexer, entities);
  const insights = createInsights(ctx);
  const retrieval = createRetrieval(ctx, indexer, entities);
  const writer = createWriter(ctx, repo, entities, indexer);
  const reflector = createReflector({ ctx, repo, insights, entities, retrieval, writer, indexer });
  const sweeper = createSweeper({ ctx, repo, insights, retrieval, writer });
  const weeklyReview = createWeeklyReview({
    ctx,
    repo,
    insights,
    entities,
    selfSchedule: deps.scheduleWeeklyReview === true,
  });
  const captioner = createCaptioner(ctx, indexer, deps.readBlob, {
    ...deps.video,
    analyzer: deps.video?.analyzer === undefined ? ffmpegVideoAnalyzer() : deps.video.analyzer,
  });
  const toolProvider = memoryToolProvider({ repo, insights, retrieval, writer });
  entities.ensureAliases();
  const writes = createMemoryWrites(ctx, writer, entities);

  return {
    // MemoryApi
    recallFor: (threadId, query, budgetTokens) => recallFor(ctx, retrieval, threadId, query, budgetTokens),
    insightsAsOf: (ts: number, scope?: InsightScope) => insights.asOf(ts, scope),
    profile: () => repo.activeProfile(),
    customInstructions: () => deps.settings.get('custom_instructions'),
    insightChanges: (o) => insights.changes(o),
    markDreamed: (ids, dreamId) => insights.markDreamed(ids, dreamId),
    retriever: retrieval,
    writes,
    // internals
    ctx,
    repo,
    insights,
    entities,
    indexer,
    writer,
    reflector,
    sweeper,
    weeklyReview,
    captioner,
    toolProvider,
    routes: () => createMemoryHttp({ ctx, repo, insights, entities, writer, writes }),
  };
}

/** Build the memory module and register its jobs (`memory.reflect|embed|sweep|weekly_review|caption`). */
export const createMemory = ((deps: MemoryModuleDeps): MemoryModuleFull => {
  const m = buildModule(deps);
  // Deleting a source's data (packages/apps purge.ts) drops an entity's summary and the search
  // chunk that carried it, and has no indexer: write the name-and-aliases chunk again here. A no-op
  // for this module's own summary changes, whose chunk is already right.
  deps.bus.on('memory.changed', (e) => {
    const { entity, op, id, cause } = e.payload;
    if (entity !== 'entity' || op !== 'update' || cause !== 'summary' || !id) return;
    try {
      m.entities.reindex(id);
    } catch (err) {
      m.ctx.log.warn('could not reindex an entity whose summary changed', { err: String(err), id });
    }
  });
  if (deps.registerJobs !== false) {
    deps.jobs.register(JOB_TYPES.memoryReflect, (p, jctx) => m.reflector.job(p, jctx), { concurrency: 1 });
    deps.jobs.register(JOB_TYPES.memoryEmbed, (p, jctx) => m.indexer.embedJob(p, jctx), { concurrency: 1 });
    deps.jobs.register(JOB_TYPES.memorySweep, (p, jctx) => m.sweeper.job(p, jctx), { concurrency: 1 });
    deps.jobs.register(JOB_TYPES.memoryWeeklyReview, (p, jctx) => m.weeklyReview.job(p, jctx), { concurrency: 1 });
    deps.jobs.register(JOB_TYPES.captionImage, (p, jctx) => m.captioner.job(p, jctx), { concurrency: 1 });
    if (deps.scheduleWeeklyReview) m.weeklyReview.scheduleNext();
  }
  return m;
}) satisfies CreateMemory;

/** Memory routes (§3.4). Pass the module built by createMemory to share it. */
export function http(deps: MemoryModuleDeps & { memory?: MemoryModuleFull }): Hono {
  return (deps.memory ?? buildModule({ ...deps, registerJobs: false })).routes();
}

/** Memory tools (§4.2). Pass the module built by createMemory to share it. */
export function tools(deps: MemoryModuleDeps & { memory?: MemoryModuleFull }): ToolProvider {
  return (deps.memory ?? buildModule({ ...deps, registerJobs: false })).toolProvider;
}
