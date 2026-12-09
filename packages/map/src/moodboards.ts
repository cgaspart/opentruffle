/**
 * Mood boards (M8 "build a mood board from saved images"): one sentence gathers the saved images
 * that fit it — uploads, screenshots, pictures apps saved with a message — and keeps them as a
 * board. A board is a Map item of its own (`mb:<id>`, drawn as a collage) and, with a card store,
 * a `moodboard` card on Home.
 *
 * Gathering (`build`):
 * 1. Images whose own content (caption, the message that saved them) is close to the sentence.
 * 2. Images that belong to the closest other items: pictures attached to a matching conversation's
 *    messages, saved with a matching chat/mail thread (`attachment:` uris), or filed into a
 *    matching project.
 * 3. With a project, every image already filed into it.
 * Explicit `attachment_ids` are used as given (still checked to be stored images).
 *
 * One board per project (`project:<entity id>`) and one per title otherwise, so asking again
 * refreshes the board instead of piling up copies. Project filing (`project_create`) saves its
 * project's board through `save`.
 */
import type { CardStore, MapItem, SqlDb } from '@opentruffle/shared';
import { errorMessage, type MapContext, type MapTuning, truncate } from './context.js';
import { isMoodboardItemId, moodboardItemId } from './items.js';
import { enqueueRebuild } from './job.js';
import { queryTerms } from './query.js';
import { attachmentRefs, isSha256 } from './refs.js';
import type { Repo } from './repo.js';
import { MAP_DIM, normalizeQueryVec } from './vec.js';

/** Images a board keeps at most. */
export const MOODBOARD_MAX_IMAGES = 48;
/** Images a board needs at least (one picture is not a board). */
export const MOODBOARD_MIN_IMAGES = 2;
/** Closest non-image items whose pictures are collected too. */
const RELATED_ITEMS = 12;

export type MoodboardLayout = 'grid' | 'collage';

export interface Moodboard {
  id: string;
  /** Map item id of the board (`mb:<id>`; on the Map after the next rebuild). */
  item_id: string;
  title: string;
  query: string | null;
  /** Attachment ids (sha256), cover first. */
  attachment_ids: string[];
  layout: MoodboardLayout;
  project_entity_id: string | null;
  card_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface MoodboardRequest {
  /** What the board is about ("the autumn shoot, warm film tones"). */
  query?: string;
  /** Board title (default: from the project or the query). */
  title?: string;
  /** Use exactly these images (sha256 attachment ids) in addition to the project's. */
  attachment_ids?: readonly string[];
  /** A project (name or entity id): its filed images join the board, which becomes its board. */
  project?: string;
  layout?: MoodboardLayout;
}

export type MoodboardOutcome =
  | { ok: true; board: Moodboard; created: boolean }
  | { ok: false; reason: 'not_enough_images' | 'project_not_found'; message: string; attachment_ids: string[] };

export interface SaveMoodboard {
  title: string;
  query: string | null;
  attachment_ids: readonly string[];
  project_entity_id?: string | null;
  layout?: MoodboardLayout;
  /** Card body (default: "N saved images …"). */
  body?: string;
}

export interface Moodboards {
  build(req: MoodboardRequest): Promise<MoodboardOutcome>;
  /** Create or refresh a board (and its Home card) from explicit images. */
  save(s: SaveMoodboard): { board: Moodboard; created: boolean };
  get(id: string): Moodboard | null;
  /** Boards, most recently updated first. */
  list(limit?: number): Moodboard[];
  /** Delete a board and its Home card. */
  remove(id: string): boolean;
  /** Stored image attachments (sha256) filed into a project. */
  projectImages(entityId: string): string[];
}

interface BoardRow {
  id: string;
  board_key: string;
  title: string;
  query: string | null;
  attachment_ids: string;
  layout: MoodboardLayout;
  project_entity_id: string | null;
  card_id: string | null;
  created_at: number;
  updated_at: number;
}

/** Same normalisation as memory's canonical aliases (lowercase, diacritics folded, trimmed). */
export function normalizeAlias(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[‘’`´]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .replace(/^[\s"'([{<]+/, '')
    .replace(/[\s"')\]}>.,;:!?]+$/, '')
    .trim();
}

/** A project entity by (normalised) name, or also by id. */
export function findProjectEntity(
  db: SqlDb,
  nameOrId: string,
  o: { byId?: boolean } = {},
): { id: string; name: string } | null {
  if (o.byId !== false) {
    const byId = db
      .prepare<{ id: string; name: string }>("SELECT id, name FROM entities WHERE id = ? AND kind = 'project'")
      .get(nameOrId);
    if (byId) return byId;
  }
  const norm = normalizeAlias(nameOrId);
  if (!norm) return null;
  if (hasTable(db, 'entity_aliases')) {
    const r = db
      .prepare<{ id: string; name: string }>(
        `SELECT e.id, e.name FROM entity_aliases a JOIN entities e ON e.id = a.entity_id
         WHERE a.alias_norm = ? AND e.kind = 'project' ORDER BY e.created_at LIMIT 1`,
      )
      .get(norm);
    if (r) return r;
  }
  const rows = db
    .prepare<{ id: string; name: string }>("SELECT id, name FROM entities WHERE kind = 'project' ORDER BY created_at")
    .all();
  return rows.find((r) => normalizeAlias(r.name) === norm) ?? null;
}

export function hasTable(db: SqlDb, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

const parseIds = (s: string): string[] => {
  try {
    const v: unknown = JSON.parse(s);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && isSha256(x)) : [];
  } catch {
    return [];
  }
};

const toBoard = (r: BoardRow): Moodboard => ({
  id: r.id,
  item_id: moodboardItemId(r.id),
  title: r.title,
  query: r.query,
  attachment_ids: parseIds(r.attachment_ids),
  layout: r.layout,
  project_entity_id: r.project_entity_id,
  card_id: r.card_id,
  created_at: r.created_at,
  updated_at: r.updated_at,
});

/** "autumn shoot" → "Autumn shoot mood board". */
export function moodboardTitle(subject: string): string {
  const t = truncate(subject.replace(/\bmood ?board\b/gi, '').trim() || subject.trim(), 100);
  return `${t.charAt(0).toUpperCase()}${t.slice(1)} mood board`;
}

export function createMoodboards(ctx: MapContext, repo: Repo, tuning: MapTuning): Moodboards {
  const { db } = ctx;

  /** Which of these ids are stored, displayable images (thumbnails of other files excluded). */
  function storedImages(ids: readonly string[]): string[] {
    const want = [...new Set(ids.filter(isSha256))];
    if (want.length === 0) return [];
    const ok = new Set<string>();
    const stmt = db.prepare<{ id: string }>(
      `SELECT id FROM attachments WHERE id = ? AND mime LIKE 'image/%'
       AND NOT EXISTS (SELECT 1 FROM attachments o WHERE o.thumb_id = attachments.id AND o.id <> attachments.id)`,
    );
    for (const id of want) if (stmt.get(id)) ok.add(id);
    return want.filter((id) => ok.has(id));
  }

  function projectImages(entityId: string): string[] {
    return db
      .prepare<{ id: string }>(
        `SELECT a.id FROM entity_links l JOIN attachments a ON a.id = l.target_id
         WHERE l.entity_id = ? AND l.rel = 'project_item' AND l.valid_to IS NULL AND a.mime LIKE 'image/%'
           AND NOT EXISTS (SELECT 1 FROM attachments o WHERE o.thumb_id = a.id AND o.id <> a.id)
         GROUP BY a.id ORDER BY MIN(l.valid_from), a.id`,
      )
      .all(entityId)
      .map((r) => r.id);
  }

  /** Pictures that belong to an item that is not itself an image. */
  function imagesOf(item: MapItem): string[] {
    const out: string[] = [];
    if (item.thumb_id && isSha256(item.thumb_id)) out.push(item.thumb_id);
    const nodeImages = db.prepare<{ attachment_id: string }>(
      'SELECT attachment_id FROM node_attachments WHERE node_id = ? ORDER BY attachment_id',
    );
    const ctxUris = db.prepare<{ uris: string }>('SELECT uris FROM context_items WHERE id = ?');
    for (const o of repo.ownersOf(item.id)) {
      if (o.type === 'node' && /^\d+$/.test(o.id)) {
        for (const r of nodeImages.all(Number(o.id))) out.push(r.attachment_id);
      } else if (o.type === 'context_item') {
        const raw = ctxUris.get(o.id)?.uris;
        if (!raw) continue;
        try {
          const uris: unknown = JSON.parse(raw);
          if (Array.isArray(uris)) out.push(...attachmentRefs(uris.filter((u): u is string => typeof u === 'string')));
        } catch {
          // malformed uris: no pictures
        }
      } else if (o.type === 'entity' && item.item_type === 'project') {
        out.push(...projectImages(o.id));
      }
    }
    return out;
  }

  const isImageItem = (i: MapItem) => i.item_type === 'image' && isSha256(i.item_id);

  async function gather(query: string): Promise<string[]> {
    let v: Float32Array | null = null;
    try {
      const [raw] = await ctx.embed.embed([query], 'query');
      v = normalizeQueryVec(raw, MAP_DIM);
    } catch (err) {
      ctx.log.warn('map: mood board query embedding failed', { err: errorMessage(err) });
    }
    let ranked: { item: MapItem; sim: number }[];
    if (v) {
      const rows = repo.nearest(v, 'all', 400);
      const byId = new Map(
        repo
          .items(
            rows.map((r) => r.id),
            'all',
          )
          .map((i) => [i.id, i]),
      );
      ranked = rows.flatMap((r) => {
        const item = byId.get(r.id);
        return item ? [{ item, sim: r.sim }] : [];
      });
    } else {
      const ids = repo.lexical(queryTerms(query), 'all', 200);
      const byId = new Map(repo.items(ids, 'all').map((i) => [i.id, i]));
      ranked = ids.flatMap((id, k) => {
        const item = byId.get(id);
        return item ? [{ item, sim: 1 - k / (ids.length + 1) }] : [];
      });
    }
    const images = ranked.filter((r) => isImageItem(r.item));
    const imageFloor = Math.max(tuning.queryMinCosine, (images[0]?.sim ?? 0) * tuning.projectRelative);
    const direct = images.filter((r) => r.sim >= imageFloor).map((r) => r.item.item_id);
    const others = ranked.filter((r) => !isImageItem(r.item) && !isMoodboardItemId(r.item.id));
    const otherFloor = Math.max(tuning.queryMinCosine, (others[0]?.sim ?? 0) * tuning.queryRelative);
    const related = others
      .filter((r) => r.sim >= otherFloor)
      .slice(0, RELATED_ITEMS)
      .flatMap((r) => imagesOf(r.item));
    return [...direct, ...related];
  }

  function upsertCard(cards: CardStore, board: Moodboard, body: string): string | null {
    try {
      const card = cards.upsert({
        kind: 'moodboard',
        title: truncate(board.title, 120),
        body,
        data: {
          attachment_ids: board.attachment_ids,
          layout: board.layout,
          ...(board.project_entity_id ? { project_entity_id: board.project_entity_id } : {}),
        },
        actions: [
          {
            type: 'navigate',
            id: 'map',
            label: 'Show on Map',
            style: 'secondary',
            icon: 'MapTrifold',
            href: `/map?item=${encodeURIComponent(board.item_id)}`,
          },
        ],
        priority: 40,
        dedupe_key: board.project_entity_id ? `moodboard:${board.project_entity_id}` : `moodboard:${board.id}`,
      });
      return card.id;
    } catch (err) {
      ctx.log.warn('map: mood board card failed', { id: board.id, err: errorMessage(err) });
      return null;
    }
  }

  const get = (id: string): Moodboard | null => {
    const r = db.prepare<BoardRow>('SELECT * FROM map_moodboards WHERE id = ?').get(id);
    return r ? toBoard(r) : null;
  };

  const api: Moodboards = {
    get,
    projectImages,

    list(limit = 100) {
      return db
        .prepare<BoardRow>('SELECT * FROM map_moodboards ORDER BY updated_at DESC, id LIMIT ?')
        .all(Math.max(1, Math.min(limit, 500)))
        .map(toBoard);
    },

    save(s) {
      const ids = storedImages(s.attachment_ids).slice(0, MOODBOARD_MAX_IMAGES);
      if (ids.length < MOODBOARD_MIN_IMAGES) {
        throw new Error(`a mood board needs at least ${MOODBOARD_MIN_IMAGES} saved images`);
      }
      const projectId = s.project_entity_id ?? null;
      const key = projectId ? `project:${projectId}` : `title:${normalizeAlias(s.title) || s.title}`;
      const now = ctx.clock.now();
      const { row, created } = db
        .transaction(() => {
          const prev = db.prepare<BoardRow>('SELECT * FROM map_moodboards WHERE board_key = ?').get(key);
          const id = prev?.id ?? ctx.newId();
          const layout = s.layout ?? prev?.layout ?? 'collage';
          const upserted = db
            .prepare<BoardRow>(
              `INSERT INTO map_moodboards(id, board_key, title, query, attachment_ids, layout, project_entity_id, card_id,
                                          created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
               ON CONFLICT(board_key) DO UPDATE SET title = excluded.title, query = excluded.query,
                 attachment_ids = excluded.attachment_ids, layout = excluded.layout, updated_at = excluded.updated_at
               RETURNING *`,
            )
            .get(id, key, truncate(s.title, 200), s.query, JSON.stringify(ids), layout, projectId, now, now);
          const resolved =
            upserted ?? db.prepare<BoardRow>('SELECT * FROM map_moodboards WHERE board_key = ?').get(key);
          if (!resolved) throw new Error('mood board upsert returned no row');
          return { row: resolved, created: !prev };
        })
        .immediate();
      let board = toBoard(row);
      const cards = ctx.cards?.();
      if (cards) {
        const body =
          s.body ??
          `${ids.length} saved image${ids.length === 1 ? '' : 's'}${s.query ? ` for “${truncate(s.query, 120)}”` : ''}.`;
        const cardId = upsertCard(cards, board, body);
        if (cardId !== board.card_id) {
          db.prepare('UPDATE map_moodboards SET card_id = ? WHERE id = ?').run(cardId, board.id);
          board = { ...board, card_id: cardId };
        }
      }
      enqueueRebuild(ctx, false);
      return { board, created };
    },

    async build(req) {
      const query = req.query?.trim() || null;
      let project: { id: string; name: string } | null = null;
      if (req.project?.trim()) {
        project = findProjectEntity(db, req.project.trim());
        if (!project) {
          return {
            ok: false,
            reason: 'project_not_found',
            message: `There is no project called “${req.project.trim()}”.`,
            attachment_ids: [],
          };
        }
      }
      if (!query && !project && !req.attachment_ids?.length) {
        throw new Error('a mood board needs a query, a project or attachment_ids');
      }
      const candidates = [
        ...(req.attachment_ids ?? []),
        ...(project ? projectImages(project.id) : []),
        ...(query ? await gather(query) : []),
      ];
      const images = storedImages(candidates).slice(0, MOODBOARD_MAX_IMAGES);
      if (images.length < MOODBOARD_MIN_IMAGES) {
        const what = query ? `“${truncate(query, 120)}”` : project ? `the ${project.name} project` : 'those ids';
        return {
          ok: false,
          reason: 'not_enough_images',
          message:
            images.length === 0
              ? `No saved images match ${what} yet.`
              : `Only one saved image matches ${what}; a mood board needs at least ${MOODBOARD_MIN_IMAGES}.`,
          attachment_ids: images,
        };
      }
      const title = req.title?.trim() || moodboardTitle(project ? project.name : (query ?? 'Saved images'));
      const body = project
        ? `${images.length} saved images for ${project.name}.`
        : `${images.length} saved images${query ? ` for “${truncate(query, 120)}”` : ''}.`;
      const r = api.save({
        title,
        query,
        attachment_ids: images,
        project_entity_id: project?.id ?? null,
        ...(req.layout ? { layout: req.layout } : {}),
        body,
      });
      return { ok: true, board: r.board, created: r.created };
    },

    remove(id) {
      const b = get(id);
      if (!b) return false;
      db.prepare('DELETE FROM map_moodboards WHERE id = ?').run(id);
      const cards = ctx.cards?.();
      if (cards && b.card_id) {
        try {
          cards.remove(b.card_id);
        } catch (err) {
          ctx.log.warn('map: removing the mood board card failed', { id, err: errorMessage(err) });
        }
      }
      enqueueRebuild(ctx, false);
      return true;
    },
  };
  return api;
}
