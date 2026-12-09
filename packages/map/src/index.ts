/**
 * @opentruffle/map — the context map (§1.3, §4.11): map items, UMAP projection (worker thread),
 * recursive spherical k-means clusters with Hungarian-stable ids, LLM labels, Ask-the-map query,
 * the Map search panel and `project_create`.
 *
 * Factories (shared/interfaces.ts): `createMap(deps): MapModule`, `http(deps): Hono`,
 * `tools(deps): ToolProvider`. Migrations (range 0500–0599): `mapMigrationSource()`.
 */
import { fileURLToPath } from 'node:url';
import { createIdGenerator } from '@opentruffle/kernel';
import {
  type CreateMap,
  JOB_TYPES,
  type MapApi,
  type MapDeps,
  type MapQueryResult,
  type ToolProvider,
} from '@opentruffle/shared';
import type { Hono } from 'hono';
import { DEFAULT_TUNING, type MapContext, type MapTuning } from './context.js';
import { createMapHttp } from './http.js';
import { type ConversationKeyFn, entityItemId, memoryItemId } from './items.js';
import { createRebuilder, enqueueRebuild, type Rebuilder, type RebuildResult } from './job.js';
import { CLUSTER_LABEL_SYSTEM, createLabeller, type Labeller } from './label.js';
import { createMoodboards, type Moodboards } from './moodboards.js';
import { inlineRunner, type ProjectionParams, type ProjectionRunner, workerRunner } from './project.js';
import { createProjects, type Projects } from './projects.js';
import { createQueryEngine, type QueryEngine } from './query.js';
import { createRepo, type Repo } from './repo.js';
import { mapToolProvider } from './tools.js';

export * from './cluster.js';
export * from './context.js';
export * from './http.js';
export * from './items.js';
export * from './job.js';
export * from './label.js';
export * from './moodboards.js';
export * from './project.js';
export * from './projects.js';
export * from './query.js';
export * from './refs.js';
export * from './repo.js';
export * from './stable-ids.js';
export * from './tables.js';
export * from './tools.js';
export * from './vec.js';

// ---------------------------------------------------------------------------
// Migrations (range 0500–0599, §8.1)
// ---------------------------------------------------------------------------

/** This package's migrations directory (works from both src/ and dist/). */
export const MAP_MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url));
/** Migration source for `@opentruffle/db`'s `migrate(db, {sources})`. */
export const mapMigrationSource = (): { owner: 'map'; dir: string } => ({ owner: 'map', dir: MAP_MIGRATIONS_DIR });

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export interface MapOptions {
  /**
   * Where projection and clustering run: `'worker'` (default, a worker thread per rebuild),
   * `'inline'` (the calling thread; tests) or a custom runner.
   */
  runner?: 'worker' | 'inline' | ProjectionRunner;
  /** Register the `map.rebuild` job handler (default true). */
  registerJobs?: boolean;
  /**
   * Enqueue a full rebuild at startup when no map has been built yet (default false: proactive's
   * system automations own the schedule, §4.8).
   */
  bootstrap?: boolean;
  tuning?: Partial<MapTuning>;
  projection?: Partial<ProjectionParams>;
  /** Custom grouping of context items into conversations / calendar events. */
  conversationKey?: ConversationKeyFn;
  /** Override the cluster-label system prompt. */
  labelPrompt?: string;
  clusterSeed?: number;
}

export type MapModuleDeps = MapDeps & MapOptions;

/** The full map module: MapApi plus the internals the HTTP routes and tools share. */
export interface MapModuleFull extends MapApi {
  ctx: MapContext;
  repo: Repo;
  rebuilder: Rebuilder;
  queryEngine: QueryEngine;
  projects: Projects;
  moodboards: Moodboards;
  labeller: Labeller;
  tuning: MapTuning;
  /** Rebuild with the result (MapApi.rebuild resolves void). */
  rebuildNow(o: { full: boolean; signal?: AbortSignal }): Promise<RebuildResult>;
  /** The map ToolProvider (§4.2). */
  toolProvider: ToolProvider;
  /** The map routes (§3.4), mounted under /api by the server. */
  routes(): Hono;
}

function resolveRunner(r: MapOptions['runner']): ProjectionRunner {
  if (r === 'inline') return inlineRunner;
  if (r === undefined || r === 'worker') return workerRunner();
  return r;
}

function buildModule(deps: MapModuleDeps): MapModuleFull {
  const log = deps.log.child({ pkg: 'map' });
  const ctx: MapContext = {
    db: deps.db,
    bus: deps.bus,
    jobs: deps.jobs,
    clock: deps.clock,
    log,
    settings: deps.settings,
    config: deps.config,
    chat: deps.chat,
    embed: deps.embed,
    retriever: deps.retriever,
    agent: deps.agent,
    ...(deps.cards ? { cards: deps.cards } : {}),
    newId: createIdGenerator(deps.clock),
  };
  const tuning: MapTuning = {
    ...DEFAULT_TUNING,
    ...deps.tuning,
    maxDepth: { ...DEFAULT_TUNING.maxDepth, ...deps.tuning?.maxDepth },
  };
  const repo = createRepo(ctx.db);
  const labeller = createLabeller(ctx.chat, log, deps.labelPrompt ?? CLUSTER_LABEL_SYSTEM);
  const rebuilder = createRebuilder({
    ctx,
    repo,
    labeller,
    runner: resolveRunner(deps.runner),
    tuning,
    collect: {
      maxChunksPerItem: tuning.maxChunksPerItem,
      ...(deps.conversationKey ? { conversationKey: deps.conversationKey } : {}),
    },
    ...(deps.projection ? { projection: deps.projection } : {}),
    ...(deps.clusterSeed !== undefined ? { clusterSeed: deps.clusterSeed } : {}),
  });
  const queryEngine = createQueryEngine(ctx, repo, tuning);
  const moodboards = createMoodboards(ctx, repo, tuning);
  const projects = createProjects(ctx, repo, tuning, moodboards);
  const toolProvider = mapToolProvider({ query: queryEngine, projects, repo, moodboards });

  return {
    async rebuild(o) {
      await rebuilder.rebuild({ full: o.full });
    },
    async query(q): Promise<MapQueryResult> {
      const r = await queryEngine.query(q, 'all');
      return { highlight_ids: r.highlight_ids, focus_cluster_id: r.focus_cluster_id, answer_run_id: r.answer_run_id };
    },
    ctx,
    repo,
    rebuilder,
    queryEngine,
    projects,
    moodboards,
    labeller,
    tuning,
    rebuildNow: (o) => rebuilder.rebuild(o),
    toolProvider,
    routes: () => createMapHttp({ ctx, repo, query: queryEngine, projects, moodboards }),
  };
}

/**
 * Forgetting is immediate: when memory reports that a memory is no longer current (deleted,
 * retracted, retired or superseded), or that an entity is gone or had its summary dropped, the map
 * item is removed at once instead of staying on the map (title, preview and embedding, all
 * searchable) until the next rebuild. A rebuild in flight is told too, so it does not commit the
 * item again. An entity whose summary was dropped comes back with the next rebuild, enqueued here.
 */
function watchMemory(m: MapModuleFull): void {
  const { ctx, repo, rebuilder } = m;
  /** Take the item off the map now; returns whether a rebuild in flight or a stored item was affected. */
  const remove = (itemId: string, stored = true): boolean => {
    const inFlight = rebuilder.forget([itemId]);
    const removed = stored ? repo.removeItems([itemId]) : [];
    if (removed.length > 0) {
      for (const view of ['all', 'now'] as const) {
        const state = repo.state(view);
        if (state) ctx.bus.emit('map.updated', { view, epoch: state.epoch, full: false });
      }
    }
    return inFlight || removed.length > 0;
  };
  ctx.bus.on('memory.changed', (e) => {
    const { entity, op, id, cause } = e.payload;
    if (!id) return;
    try {
      if (entity === 'memory' && (op === 'retire' || op === 'delete')) {
        // The map shows current versions only (`collectItems`).
        const current = ctx.db
          .prepare<{ x: number }>(
            'SELECT 1 AS x FROM memories WHERE id = ? AND retired_at IS NULL AND superseded_by IS NULL',
          )
          .get(id);
        if (!current) remove(memoryItemId(id));
      } else if (entity === 'entity' && (op === 'update' || op === 'delete')) {
        const itemId = entityItemId(id);
        const row = ctx.db.prepare<{ summary: string | null }>('SELECT summary FROM entities WHERE id = ?').get(id);
        if (!row) remove(itemId);
        else if (!row.summary && cause === 'summary') {
          // The summary was dropped: a stored preview and embedding still carry it.
          const stale = !!repo.items([itemId])[0]?.preview;
          if (remove(itemId, stale)) enqueueRebuild(ctx, false);
        }
      }
    } catch (err) {
      ctx.log.warn('map: could not remove a forgotten item', { err: String(err), entity, id });
    }
  });
}

/** Build the map module and register its `map.rebuild` job. */
export const createMap = ((deps: MapModuleDeps): MapModuleFull => {
  const m = buildModule(deps);
  watchMemory(m);
  if (deps.registerJobs !== false) {
    deps.jobs.register(JOB_TYPES.mapRebuild, (p, jctx) => m.rebuilder.job(p, jctx), { concurrency: 1 });
    if (deps.bootstrap && m.repo.currentEpoch() === 0) enqueueRebuild(m.ctx, true);
  }
  return m;
}) satisfies CreateMap;

/** Map routes (§3.4). Pass the module built by createMap to share it. */
export function http(deps: MapModuleDeps & { map?: MapModuleFull }): Hono {
  return (deps.map ?? buildModule({ ...deps, registerJobs: false })).routes();
}

/** Map tools (§4.2). Pass the module built by createMap to share it. */
export function tools(deps: MapModuleDeps & { map?: MapModuleFull }): ToolProvider {
  return (deps.map ?? buildModule({ ...deps, registerJobs: false })).toolProvider;
}
