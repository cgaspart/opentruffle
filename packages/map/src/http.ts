/**
 * Map routes (§3.4 Map): the map of a view, cluster items with a breadcrumb, items by id, the
 * search panel, Ask-the-map, project creation and mood boards. Every request and response follows
 * the zod schemas in `@opentruffle/shared` (`routes`), except the mood board routes, which the
 * shared table does not have yet (their schemas live here and in tools.ts).
 */
import { type ApiError, type MapResponse, type MapView, routes } from '@opentruffle/shared';
import { type Context, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { z } from 'zod';
import { errorMessage, type MapContext } from './context.js';
import type { Moodboards } from './moodboards.js';
import type { Projects } from './projects.js';
import type { QueryEngine } from './query.js';
import { publicCluster, type Repo } from './repo.js';
import { MoodboardCreateArgs } from './tools.js';

export interface MapHttpDeps {
  ctx: MapContext;
  repo: Repo;
  query: QueryEngine;
  projects: Projects;
  moodboards: Moodboards;
}

const DEFAULT_PAGE = 100;
const MAX_PAGE = 500;
const DEFAULT_SEARCH = 50;

const apiError = (code: string, message: string, details?: unknown): ApiError => ({
  error: { code, message, ...(details !== undefined ? { details } : {}) },
});

const fail = (status: ContentfulStatusCode, code: string, message: string, details?: unknown) =>
  new Response(JSON.stringify(apiError(code, message, details)), {
    status,
    headers: { 'content-type': 'application/json' },
  });

async function readBody<S extends z.ZodType>(
  c: Context,
  schema: S,
): Promise<{ ok: true; data: z.infer<S> } | { ok: false; res: Response }> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return { ok: false, res: fail(400, 'invalid_json', 'request body must be JSON') };
  }
  const r = schema.safeParse(raw);
  if (!r.success) return { ok: false, res: fail(400, 'validation_error', 'invalid request body', r.error.issues) };
  return { ok: true, data: r.data };
}

function readQuery<S extends z.ZodType>(
  c: Context,
  schema: S,
): { ok: true; data: z.infer<S> } | { ok: false; res: Response } {
  const r = schema.safeParse(c.req.query());
  if (!r.success) return { ok: false, res: fail(400, 'validation_error', 'invalid query', r.error.issues) };
  return { ok: true, data: r.data };
}

/** Opaque page cursor (an offset). */
const encodeCursor = (offset: number) => Buffer.from(`o:${offset}`).toString('base64url');
function decodeCursor(cursor: string | undefined): number | null {
  if (!cursor) return 0;
  const m = /^o:(\d+)$/.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  return m ? Number(m[1]) : null;
}

export function createMapHttp(d: MapHttpDeps): Hono {
  const { ctx, repo, query, projects, moodboards } = d;
  const app = new Hono();

  app.onError((err) => {
    ctx.log.error('map http error', { err: errorMessage(err) });
    return fail(500, 'internal', 'internal error');
  });

  // ---- GET /map ---------------------------------------------------------------------------
  const getMap = routes['GET /map'];
  app.get(getMap.path, (c) => {
    const q = readQuery(c, getMap.query);
    if (!q.ok) return q.res;
    const view: MapView = q.data.view;
    const state = repo.state(view);
    const epoch = state?.epoch ?? 0;
    // Only the current epoch is kept; the ETag lets clients skip refetching an unchanged map
    // (`map2`: bodies carry `occurred_at`, so a body cached from an older core is not reused).
    const etag = `W/"map2-${view}-${epoch}"`;
    c.header('ETag', etag);
    c.header('Cache-Control', 'private, no-cache');
    if (c.req.header('if-none-match') === etag) return c.body(null, 304);
    const compact = repo.compact(view);
    const body: MapResponse = {
      view,
      epoch,
      built_at: state?.built_at ?? null,
      clusters: repo.clusters(view).map(publicCluster),
      items: compact.points,
      occurred_at: compact.occurredAt,
    };
    return c.json(body, 200);
  });

  // ---- GET /map/search --------------------------------------------------------------------
  const search = routes['GET /map/search'];
  app.get(search.path, async (c) => {
    const q = readQuery(c, search.query);
    if (!q.ok) return q.res;
    const items = await query.search(q.data.q, q.data.view, q.data.limit ?? DEFAULT_SEARCH);
    return c.json({ items }, 200);
  });

  // ---- GET /map/items ---------------------------------------------------------------------
  const items = routes['GET /map/items'];
  app.get(items.path, (c) => {
    const q = readQuery(c, items.query);
    if (!q.ok) return q.res;
    return c.json({ items: repo.items(q.data.ids, 'all') }, 200);
  });

  // ---- GET /map/clusters/:id/items --------------------------------------------------------
  const clusterItems = routes['GET /map/clusters/:id/items'];
  app.get(clusterItems.path, (c) => {
    const params = clusterItems.params.safeParse(c.req.param());
    if (!params.success) return fail(400, 'validation_error', 'invalid cluster id', params.error.issues);
    const q = readQuery(c, clusterItems.query);
    if (!q.ok) return q.res;
    const cluster = repo.cluster(params.data.id);
    if (!cluster) return fail(404, 'not_found', 'cluster not found');
    const offset = decodeCursor(q.data.cursor);
    if (offset === null) return fail(400, 'validation_error', 'invalid cursor');
    const limit = Math.min(Math.max(q.data.limit ?? DEFAULT_PAGE, 1), MAX_PAGE);
    const page = repo.clusterItems(cluster, offset, limit);
    const next = offset + page.items.length;
    return c.json(
      {
        cluster: publicCluster(cluster),
        breadcrumb: repo.breadcrumb(cluster.id).map((b) => ({ id: b.id, label: b.label, depth: b.depth })),
        items: page.items,
        next_cursor: page.items.length > 0 && next < page.total ? encodeCursor(next) : null,
      },
      200,
    );
  });

  // ---- POST /map/query --------------------------------------------------------------------
  const postQuery = routes['POST /map/query'];
  app.post(postQuery.path, async (c) => {
    const b = await readBody(c, postQuery.body);
    if (!b.ok) return b.res;
    const r = await query.query(b.data.q, b.data.view ?? 'all');
    return c.json(
      { highlight_ids: r.highlight_ids, focus_cluster_id: r.focus_cluster_id, answer_run_id: r.answer_run_id },
      200,
    );
  });

  // ---- POST /map/projects -----------------------------------------------------------------
  const postProject = routes['POST /map/projects'];
  app.post(postProject.path, async (c) => {
    const b = await readBody(c, postProject.body);
    if (!b.ok) return b.res;
    if (!b.data.name.trim() || !b.data.query.trim()) {
      return fail(400, 'validation_error', 'name and query must not be blank');
    }
    const r = await projects.create({ name: b.data.name, query: b.data.query });
    return c.json(
      { entity_id: r.entity_id, candidate_item_ids: r.candidate_item_ids, card_id: r.card_id, filed: r.filed },
      201,
    );
  });

  // ---- mood boards (M8) ---------------------------------------------------------------------
  // Not in the shared route table (contract gap): the PWA's Map builds and shows boards here.
  app.post(MOODBOARD_ROUTES.create, async (c) => {
    const b = await readBody(c, MoodboardCreateArgs);
    if (!b.ok) return b.res;
    const r = await moodboards.build({
      ...(b.data.query?.trim() ? { query: b.data.query } : {}),
      ...(b.data.title?.trim() ? { title: b.data.title } : {}),
      ...(b.data.project?.trim() ? { project: b.data.project } : {}),
      ...(b.data.attachment_ids ? { attachment_ids: b.data.attachment_ids } : {}),
      ...(b.data.layout ? { layout: b.data.layout } : {}),
    });
    if (!r.ok) {
      return fail(r.reason === 'project_not_found' ? 404 : 422, r.reason, r.message, {
        attachment_ids: r.attachment_ids,
      });
    }
    return c.json({ moodboard: r.board, created: r.created }, r.created ? 201 : 200);
  });

  app.get(MOODBOARD_ROUTES.list, (c) => {
    const limit = Number(c.req.query('limit') ?? 100);
    return c.json({ moodboards: moodboards.list(Number.isFinite(limit) ? limit : 100) }, 200);
  });

  app.get(MOODBOARD_ROUTES.one, (c) => {
    const board = moodboards.get(c.req.param('id'));
    if (!board) return fail(404, 'not_found', 'mood board not found');
    return c.json({ moodboard: board }, 200);
  });

  app.delete(MOODBOARD_ROUTES.one, (c) => {
    if (!moodboards.remove(c.req.param('id'))) return fail(404, 'not_found', 'mood board not found');
    return c.json({ ok: true }, 200);
  });

  return app;
}

/** Mood board routes (under `/api`): create, list, read, delete. */
export const MOODBOARD_ROUTES = {
  create: '/map/moodboards',
  list: '/map/moodboards',
  one: '/map/moodboards/:id',
} as const;
