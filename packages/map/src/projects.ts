/**
 * `project_create` (M8): one sentence starts a project and files the related items into it.
 *
 * 1. Look up an existing `project` entity by name.
 * 2. Gather candidates semantically from the Map.
 * 3. Confirmation: with a card store, an action card proposes the candidates and its "File" action
 *    calls `project_create` again with the exact `item_ids`; without one, items are filed at once.
 *    Nothing is written while only proposing: a new project's entity id is reserved and carried in
 *    the card action's args, and the entity is created on confirmation (with its canonical alias,
 *    indexed for recall). When nothing matches yet, the project is created straight away.
 * 4. Filing links the project entity to every chunk owner behind each item (`entity_links`,
 *    rel `project_item`), so recall's entity-graph leg reaches them; filing two or more saved
 *    images also builds the project's mood board (`moodboards.ts`: a Map item and a Home card).
 *    Filing removes the confirmation card. "Review on Map" opens the Map with the query searched
 *    and the project panel ready to file (`/map?q=…&project=…`).
 */
import type { CardStore, MapItem, MapProjectResult } from '@opentruffle/shared';
import { errorMessage, type MapContext, type MapTuning, truncate } from './context.js';
import { isMoodboardItemId } from './items.js';
import { enqueueRebuild } from './job.js';
import { findProjectEntity, hasTable, MOODBOARD_MIN_IMAGES, type Moodboards, normalizeAlias } from './moodboards.js';
import { queryTerms } from './query.js';
import type { Repo } from './repo.js';
import { MAP_DIM, normalizeQueryVec } from './vec.js';

export const PROJECT_LINK_REL = 'project_item';

export interface ProjectRequest {
  name: string;
  query: string;
  /** File exactly these map item ids (the confirmation step); otherwise candidates are proposed. */
  item_ids?: readonly string[];
  /** Entity id reserved by the proposal (card action args); used when the project is created now. */
  entity_id?: string;
  /** The confirmation card the call came from (ToolCtx.cardId); removed once the items are filed. */
  card_id?: string;
}

export type ProjectOutcome = MapProjectResult & {
  candidates: MapItem[];
  /** The project entity was created by this call. */
  created: boolean;
  /** Only proposed: `entity_id` is reserved and the entity is created on confirmation. */
  pending: boolean;
};

/** Dedupe key of a project's confirmation card. */
export const projectCardKey = (name: string): string => `project:${normalizeAlias(name)}`;

export interface Projects {
  create(req: ProjectRequest): Promise<ProjectOutcome>;
}

export function createProjects(ctx: MapContext, repo: Repo, tuning: MapTuning, boards: Moodboards): Projects {
  const { db } = ctx;

  const findProject = (name: string): string | null => findProjectEntity(db, name, { byId: false })?.id ?? null;

  function createProject(name: string, query: string, reserved?: string): string {
    const taken = reserved ? !!db.prepare('SELECT 1 FROM entities WHERE id = ?').get(reserved) : true;
    const id = reserved && !taken ? reserved : ctx.newId();
    const now = ctx.clock.now();
    db.transaction(() => {
      db.prepare(
        "INSERT INTO entities(id, kind, name, aliases, summary, created_at, updated_at) VALUES (?, 'project', ?, '[]', NULL, ?, ?)",
      ).run(id, name, now, now);
      if (hasTable(db, 'entity_aliases')) {
        db.prepare('INSERT OR IGNORE INTO entity_aliases(alias_norm, entity_id) VALUES (?, ?)').run(
          normalizeAlias(name),
          id,
        );
      }
    })();
    try {
      ctx.retriever.index({ type: 'entity', id }, `${name}\nProject: ${query}`, now);
    } catch (err) {
      ctx.log.warn('map: indexing the project entity failed', { id, err: errorMessage(err) });
    }
    ctx.bus.emit('memory.changed', { entity: 'entity', op: 'create', id, cause: 'project_create' });
    return id;
  }

  async function gather(query: string, entityId: string | null): Promise<MapItem[]> {
    let v: Float32Array | null = null;
    try {
      const [raw] = await ctx.embed.embed([query], 'query');
      v = normalizeQueryVec(raw, MAP_DIM);
    } catch (err) {
      ctx.log.warn('map: project query embedding failed', { err: errorMessage(err) });
    }
    const self = entityId ? `ent:${entityId}` : null;
    const linked = new Set(
      entityId
        ? db
            .prepare<{ target_type: string; target_id: string }>(
              'SELECT target_type, target_id FROM entity_links WHERE entity_id = ? AND rel = ? AND valid_to IS NULL',
            )
            .all(entityId, PROJECT_LINK_REL)
            .map((r) => `${r.target_type}:${r.target_id}`)
        : [],
    );
    let ids: string[];
    if (v) {
      const rows = repo.nearest(v, 'all', 120);
      const top = rows.find((r) => r.id !== self)?.sim ?? 0;
      const floor = Math.max(tuning.queryMinCosine, top * tuning.projectRelative);
      ids = rows.filter((r) => r.id !== self && r.sim >= floor).map((r) => r.id);
    } else {
      ids = repo.lexical(queryTerms(query), 'all', 120).filter((id) => id !== self);
    }
    // Mood boards are collages of other items (their images are candidates on their own): filing
    // one would file every image on it without the user seeing them.
    const fresh = ids.filter((id) => {
      if (isMoodboardItemId(id)) return false;
      const owners = repo.ownersOf(id);
      return owners.length > 0 && !owners.every((o) => linked.has(`${o.type}:${o.id}`));
    });
    return repo.items(fresh.slice(0, tuning.projectCandidates), 'all');
  }

  function file(entityId: string, items: readonly MapItem[]): number {
    const now = ctx.clock.now();
    const link = db.prepare(
      `INSERT INTO entity_links(entity_id, target_type, target_id, rel, weight, valid_from, valid_to)
       VALUES (?, ?, ?, ?, 1, ?, NULL)
       ON CONFLICT(entity_id, target_type, target_id, rel) DO UPDATE SET valid_to = NULL`,
    );
    let filed = 0;
    db.transaction(() => {
      for (const it of items) {
        // Never a whole mood board as one item (an explicit `item_ids` list may name one).
        if (isMoodboardItemId(it.id)) continue;
        let linked = false;
        for (const o of repo.ownersOf(it.id)) {
          if (o.type === 'entity' && o.id === entityId) continue;
          link.run(entityId, o.type, o.id, PROJECT_LINK_REL, now);
          linked = true;
        }
        if (linked) filed++;
      }
      db.prepare('UPDATE entities SET updated_at = ? WHERE id = ?').run(now, entityId);
    })();
    ctx.bus.emit('memory.changed', { entity: 'entity', op: 'update', id: entityId, cause: 'project_create' });
    return filed;
  }

  /** The project's mood board, once two or more of its filed items are saved images (handles 1+1 filings). */
  function moodboard(entityId: string, name: string): void {
    const all = boards.projectImages(entityId);
    if (all.length < MOODBOARD_MIN_IMAGES) return;
    boards.save({
      title: `${name} mood board`,
      query: null,
      attachment_ids: all,
      project_entity_id: entityId,
      body: `${all.length} saved images filed into ${name}.`,
    });
  }

  /** Remove the confirmation card(s) once their items are filed. */
  function dismissConfirmation(cards: CardStore, name: string, cardId: string | undefined): void {
    const key = projectCardKey(name);
    const ids = new Set<string>(cardId ? [cardId] : []);
    try {
      for (const c of cards.active()) if (c.dedupe_key === key) ids.add(c.id);
    } catch (err) {
      ctx.log.warn('map: listing active cards failed', { err: errorMessage(err) });
    }
    for (const id of ids) {
      try {
        cards.remove(id);
      } catch (err) {
        ctx.log.warn('map: removing the project confirmation card failed', { id, err: errorMessage(err) });
      }
    }
  }

  return {
    async create(req) {
      const name = req.name.trim();
      const query = req.query.trim();
      if (!name) throw new Error('project name is required');
      if (!query) throw new Error('project query is required');
      const existing = findProject(name);
      const cards = ctx.cards?.();

      const outcome = (
        entityId: string,
        items: MapItem[],
        filed: number,
        cardId: string | null,
        created: boolean,
        pending = false,
      ): ProjectOutcome => {
        if (filed > 0 || created) enqueueRebuild(ctx, false);
        return {
          entity_id: entityId,
          candidate_item_ids: items.map((i) => i.id),
          card_id: cardId,
          filed,
          candidates: items,
          created,
          pending,
        };
      };
      const ensure = (): { id: string; created: boolean } =>
        existing ? { id: existing, created: false } : { id: createProject(name, query, req.entity_id), created: true };

      // Confirmation step (or an explicit list): create the project if needed and file exactly these items.
      if (req.item_ids) {
        const items = repo.items(
          req.item_ids.filter((id) => !isMoodboardItemId(id)),
          'all',
        );
        const p = ensure();
        const filed = file(p.id, items);
        if (filed > 0) {
          try {
            moodboard(p.id, name);
          } catch (err) {
            ctx.log.warn('map: project mood board failed', { err: errorMessage(err) });
          }
        }
        if (cards) dismissConfirmation(cards, name, req.card_id);
        return outcome(p.id, items, filed, null, p.created);
      }

      const candidates = await gather(query, existing);
      if (candidates.length === 0 || !cards) {
        // Nothing to confirm (no matches yet, or no confirmation surface): start the project and file at once.
        const p = ensure();
        const filed = candidates.length ? file(p.id, candidates) : 0;
        if (filed > 0) {
          try {
            moodboard(p.id, name);
          } catch (err) {
            ctx.log.warn('map: project mood board failed', { err: errorMessage(err) });
          }
        }
        return outcome(p.id, candidates, filed, null, p.created);
      }
      const entityId = existing ?? ctx.newId();
      const card = cards.upsert({
        kind: 'action',
        title: truncate(`File ${candidates.length} item${candidates.length === 1 ? '' : 's'} into “${name}”?`, 120),
        body: [
          `Matches for “${truncate(query, 120)}”:`,
          ...candidates.slice(0, 6).map((c) => `• ${truncate(c.title, 90)}`),
          ...(candidates.length > 6 ? [`…and ${candidates.length - 6} more`] : []),
        ].join('\n'),
        data: { prompt: query },
        actions: [
          {
            type: 'tool',
            id: 'file',
            label: `File ${candidates.length}`,
            style: 'primary',
            icon: 'FolderSimplePlus',
            tool: 'project_create',
            args: {
              name,
              query,
              item_ids: candidates.map((c) => c.id),
              ...(existing ? {} : { entity_id: entityId }),
            },
          },
          {
            type: 'navigate',
            id: 'review',
            label: 'Review on Map',
            style: 'secondary',
            href: `/map?${new URLSearchParams({ q: query, project: name }).toString()}`,
          },
        ],
        priority: 60,
        dedupe_key: projectCardKey(name),
      });
      return outcome(entityId, candidates, 0, card.id, false, !existing);
    },
  };
}
