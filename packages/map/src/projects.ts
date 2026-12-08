/**
 * `project_create` (M8): one sentence starts a project and files the related items into it.
 *
 * 1. Find or create the `project` entity (with its canonical alias, and indexed for recall).
 * 2. Gather candidates semantically from the Map.
 * 3. Confirmation: with a card store, an action card proposes the candidates and its "File" action
 *    calls `project_create` again with the exact `item_ids`; without one, items are filed at once.
 * 4. Filing links the project entity to every chunk owner behind each item (`entity_links`,
 *    rel `project_item`), so recall's entity-graph leg reaches them; filing two or more saved
 *    images also builds the project's mood board card.
 */
import type { CardStore, MapItem, MapProjectResult, SqlDb } from '@opentruffle/shared';
import { errorMessage, type MapContext, type MapTuning, truncate } from './context.js';
import { enqueueRebuild } from './job.js';
import type { Repo } from './repo.js';

export const PROJECT_LINK_REL = 'project_item';

const SHA256 = /^[a-f0-9]{64}$/;

export interface ProjectRequest {
  name: string;
  query: string;
  /** File exactly these map item ids (the confirmation step); otherwise candidates are proposed. */
  item_ids?: readonly string[];
}

export type ProjectOutcome = MapProjectResult & { candidates: MapItem[]; created: boolean };

export interface Projects {
  create(req: ProjectRequest): Promise<ProjectOutcome>;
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

function hasTable(db: SqlDb, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

export function createProjects(ctx: MapContext, repo: Repo, tuning: MapTuning): Projects {
  const { db } = ctx;

  function findProject(name: string): string | null {
    const norm = normalizeAlias(name);
    if (hasTable(db, 'entity_aliases')) {
      const r = db
        .prepare<{ id: string }>(
          `SELECT e.id FROM entity_aliases a JOIN entities e ON e.id = a.entity_id
           WHERE a.alias_norm = ? AND e.kind = 'project' ORDER BY e.created_at LIMIT 1`,
        )
        .get(norm);
      if (r) return r.id;
    }
    const rows = db
      .prepare<{ id: string; name: string }>("SELECT id, name FROM entities WHERE kind = 'project' ORDER BY created_at")
      .all();
    return rows.find((r) => normalizeAlias(r.name) === norm)?.id ?? null;
  }

  function createProject(name: string, query: string): string {
    const id = ctx.newId();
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

  async function gather(query: string, entityId: string): Promise<MapItem[]> {
    let v: Float32Array | undefined;
    try {
      [v] = await ctx.embed.embed([query], 'query');
    } catch (err) {
      ctx.log.warn('map: project query embedding failed', { err: errorMessage(err) });
    }
    const self = `ent:${entityId}`;
    const linked = new Set(
      db
        .prepare<{ target_type: string; target_id: string }>(
          'SELECT target_type, target_id FROM entity_links WHERE entity_id = ? AND rel = ? AND valid_to IS NULL',
        )
        .all(entityId, PROJECT_LINK_REL)
        .map((r) => `${r.target_type}:${r.target_id}`),
    );
    let ids: string[];
    if (v && v.length > 0) {
      const rows = repo.nearest(v, 'all', 120);
      const top = rows.find((r) => r.id !== self)?.sim ?? 0;
      const floor = Math.max(tuning.queryMinCosine, top * tuning.projectRelative);
      ids = rows.filter((r) => r.id !== self && r.sim >= floor).map((r) => r.id);
    } else {
      ids = repo.lexical(query.split(/\s+/), 'all', 120).filter((id) => id !== self);
    }
    const fresh = ids.filter((id) => {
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

  function moodboard(cards: CardStore, entityId: string, name: string, items: readonly MapItem[]): void {
    const images = items.filter((i) => i.item_type === 'image' && SHA256.test(i.item_id)).map((i) => i.item_id);
    if (images.length < 2) return;
    const existing = db
      .prepare<{ target_id: string }>(
        `SELECT DISTINCT a.id AS target_id FROM entity_links l JOIN attachments a ON a.id = l.target_id
         WHERE l.entity_id = ? AND l.rel = ? AND l.valid_to IS NULL AND a.mime LIKE 'image/%'`,
      )
      .all(entityId, PROJECT_LINK_REL)
      .map((r) => r.target_id);
    const all = [...new Set([...existing, ...images])].filter((id) => SHA256.test(id)).slice(0, 48);
    cards.upsert({
      kind: 'moodboard',
      title: truncate(`${name} mood board`, 120),
      body: `${all.length} saved images filed into ${name}.`,
      data: { attachment_ids: all, project_entity_id: entityId, layout: 'collage' },
      priority: 40,
      dedupe_key: `moodboard:${entityId}`,
    });
  }

  return {
    async create(req) {
      const name = req.name.trim();
      const query = req.query.trim();
      if (!name) throw new Error('project name is required');
      if (!query) throw new Error('project query is required');
      let entityId = findProject(name);
      const created = !entityId;
      if (!entityId) entityId = createProject(name, query);
      const cards = ctx.cards?.();

      const finish = (items: MapItem[], filed: number, cardId: string | null): ProjectOutcome => {
        if (filed > 0 || created) enqueueRebuild(ctx, false);
        return {
          entity_id: entityId!,
          candidate_item_ids: items.map((i) => i.id),
          card_id: cardId,
          filed,
          candidates: items,
          created,
        };
      };

      // Confirmation step (or an explicit list): file exactly these items.
      if (req.item_ids) {
        const items = repo.items(req.item_ids, 'all');
        const filed = file(entityId, items);
        if (cards) {
          try {
            moodboard(cards, entityId, name, items);
          } catch (err) {
            ctx.log.warn('map: mood board card failed', { err: errorMessage(err) });
          }
        }
        return finish(items, filed, null);
      }

      const candidates = await gather(query, entityId);
      if (candidates.length === 0) return finish([], 0, null);
      if (!cards) {
        // No confirmation surface: file at once.
        return finish(candidates, file(entityId, candidates), null);
      }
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
            args: { name, query, item_ids: candidates.map((c) => c.id) },
          },
          {
            type: 'navigate',
            id: 'review',
            label: 'Review on Map',
            style: 'secondary',
            href: `/map?q=${encodeURIComponent(query)}`,
          },
        ],
        priority: 60,
        dedupe_key: `project:${entityId}`,
      });
      return finish(candidates, 0, card.id);
    },
  };
}
