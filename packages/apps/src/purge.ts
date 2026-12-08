import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { SqlDb } from '@opentruffle/shared';
import { parse as parseYaml } from 'yaml';

/**
 * "Delete data from this connection" (O10): what a source brought in, and the copies of it the
 * box made. Context items are triaged into Bulletin `context_item` nodes (full content, searchable),
 * cited by Home cards (`source_context_ids`), grouped into context-map items and linked to
 * entities; memories reflected from a Bulletin node cite it in `source_node_ids`. All of that goes
 * with the items. Memories reflected straight from items triaged as `memory` cite no node, so they
 * cannot be traced back and stay (the PWA and CLI say so).
 */

/** Where to purge: the items of an app, of one of its connections, or of a connection alone. */
export interface PurgeScope {
  appId: string | null;
  connectionId?: string;
  /**
   * The connection (or, without one, the app) is gone: its own cards (sign-in, update) go too.
   * A live source keeps them.
   */
  sourceGone: boolean;
}

export interface PurgePlan {
  where: string;
  args: string[];
  itemIds: string[];
  /** Cards to delete; `active` ones are removed through the CardStore first (`card.removed`). */
  cards: { id: string; active: boolean }[];
}

export interface PurgeResult {
  items: number;
  nodes: number;
  /** Memories retired because every node they cite was deleted. */
  retiredMemories: string[];
  mapItems: number;
  cards: number;
}

const IN_CHUNK = 400;

function chunked<T>(xs: readonly T[], f: (part: T[], marks: string) => void) {
  for (let i = 0; i < xs.length; i += IN_CHUNK) {
    const part = xs.slice(i, i + IN_CHUNK);
    f(part, part.map(() => '?').join(','));
  }
}

export const hasTable = (db: SqlDb, name: string) =>
  db.prepare<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
    ?.n === 1;

const hasColumn = (db: SqlDb, table: string, column: string) =>
  db
    .prepare<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`)
    .all()
    .some((c) => c.name === column);

const parseIds = (raw: string | null): unknown[] => {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};

/** What a purge of `scope` will delete (read before the transaction, so cards go through the store). */
export function planPurge(db: SqlDb, scope: PurgeScope): PurgePlan | null {
  const conds: string[] = [];
  const args: string[] = [];
  if (scope.appId !== null) {
    conds.push('app_id = ?');
    args.push(scope.appId);
  }
  if (scope.connectionId) {
    conds.push('connection_id = ?');
    args.push(scope.connectionId);
  }
  if (!conds.length) return null;
  const where = conds.join(' AND ');
  const itemIds = db
    .prepare<{ id: string }>(`SELECT id FROM context_items WHERE ${where}`)
    .all(...args)
    .map((r) => r.id);
  const purged = new Set(itemIds);
  const cards: PurgePlan['cards'] = [];
  const rows = db
    .prepare<{
      id: string;
      state: string;
      app_id: string | null;
      connection_id: string | null;
      source_context_ids: string | null;
    }>(
      "SELECT id, state, app_id, connection_id, source_context_ids FROM cards WHERE source_context_ids <> '[]' OR app_id IS NOT NULL OR connection_id IS NOT NULL",
    )
    .all();
  for (const c of rows) {
    const cites = parseIds(c.source_context_ids).some((x) => typeof x === 'string' && purged.has(x));
    const owned =
      scope.sourceGone &&
      (scope.connectionId ? c.connection_id === scope.connectionId : scope.appId !== null && c.app_id === scope.appId);
    if (cites || owned) cards.push({ id: c.id, active: c.state === 'active' });
  }
  return { where, args, itemIds, cards };
}

/**
 * Delete a plan's items and every copy of them (run inside a transaction): search chunks and
 * vectors, the Bulletin nodes triage made, entity links, context-map items, card rows; retire
 * memories whose every cited node is gone.
 */
export function executePurge(db: SqlDb, plan: PurgePlan, now: number): PurgeResult {
  const { itemIds } = plan;
  const nodeIds = db
    .prepare<{ node_id: number }>(`SELECT node_id FROM context_items WHERE ${plan.where} AND node_id IS NOT NULL`)
    .all(...plan.args)
    .map((r) => r.node_id);
  const nodeKeys = nodeIds.map(String);

  const dropChunks = (ownerType: string, owners: string[]) =>
    chunked(owners, (part, marks) => {
      const chunkIds = db
        .prepare<{ id: number }>(`SELECT id FROM chunks WHERE owner_type = ? AND owner_id IN (${marks})`)
        .all(ownerType, ...part)
        .map((r) => r.id);
      chunked(chunkIds, (ids, cm) => {
        try {
          db.prepare(`DELETE FROM chunks_vec WHERE rowid IN (${cm})`).run(...ids);
        } catch {
          // sqlite-vec not loaded: nothing was embedded
        }
        db.prepare(`DELETE FROM chunks WHERE id IN (${cm})`).run(...ids);
      });
    });
  dropChunks('context_item', itemIds);
  dropChunks('node', nodeKeys);

  // The Bulletin copies triage made (only `context_item` nodes: nothing else is ever pointed at).
  let nodes = 0;
  chunked(nodeIds, (part, marks) => {
    db.prepare(`DELETE FROM node_attachments WHERE node_id IN (${marks})`).run(...part);
    nodes += db.prepare(`DELETE FROM nodes WHERE kind = 'context_item' AND id IN (${marks})`).run(...part).changes;
  });

  // Memories that cite only deleted nodes: retired, as the memory writer retires (ADD-only).
  const retiredMemories: string[] = [];
  if (nodeIds.length) {
    const gone = new Set(nodeIds);
    const rows = db
      .prepare<{ id: string; source_node_ids: string | null }>(
        "SELECT id, source_node_ids FROM memories WHERE retired_at IS NULL AND source_node_ids IS NOT NULL AND source_node_ids <> '[]'",
      )
      .all();
    const validTo = hasColumn(db, 'memories', 'valid_to');
    const retire = db.prepare(
      validTo
        ? "UPDATE memories SET retired_at = ?, retire_reason = 'source deleted', valid_to = COALESCE(valid_to, ?), updated_at = ? WHERE id = ?"
        : "UPDATE memories SET retired_at = ?, retire_reason = 'source deleted', updated_at = ? WHERE id = ?",
    );
    for (const m of rows) {
      const cited = parseIds(m.source_node_ids).map(Number);
      if (!cited.length || !cited.every((n) => gone.has(n))) continue;
      if (validTo) retire.run(now, now, now, m.id);
      else retire.run(now, now, m.id);
      retiredMemories.push(m.id);
    }
  }

  // Entity links to the deleted items and nodes.
  chunked(itemIds, (part, marks) => {
    db.prepare(`DELETE FROM entity_links WHERE target_type = 'context_item' AND target_id IN (${marks})`).run(...part);
  });
  chunked(nodeKeys, (part, marks) => {
    db.prepare(`DELETE FROM entity_links WHERE target_type = 'node' AND target_id IN (${marks})`).run(...part);
  });

  // Context-map items built from them (the map rebuild regroups what is left).
  const mapIds = new Set<string>();
  chunked(itemIds, (part, marks) => {
    for (const r of db
      .prepare<{ id: string }>(`SELECT id FROM map_items WHERE item_type = 'context_item' AND item_id IN (${marks})`)
      .all(...part))
      mapIds.add(r.id);
  });
  if (hasTable(db, 'map_item_owners')) {
    const owned = (ownerType: string, owners: string[]) =>
      chunked(owners, (part, marks) => {
        for (const r of db
          .prepare<{ item_id: string }>(
            `SELECT DISTINCT item_id FROM map_item_owners WHERE owner_type = ? AND owner_id IN (${marks})`,
          )
          .all(ownerType, ...part))
          mapIds.add(r.item_id);
      });
    owned('context_item', itemIds);
    owned('node', nodeKeys);
  }
  let mapItems = 0;
  chunked([...mapIds], (part, marks) => {
    mapItems += db.prepare(`DELETE FROM map_items WHERE id IN (${marks})`).run(...part).changes;
    if (hasTable(db, 'map_item_owners'))
      db.prepare(`DELETE FROM map_item_owners WHERE item_id IN (${marks})`).run(...part);
  });

  let cards = 0;
  chunked(
    plan.cards.map((c) => c.id),
    (part, marks) => {
      cards += db.prepare(`DELETE FROM cards WHERE id IN (${marks})`).run(...part).changes;
    },
  );

  const items = db.prepare(`DELETE FROM context_items WHERE ${plan.where}`).run(...plan.args).changes;
  return { items, nodes, retiredMemories, mapItems, cards };
}

const BUNDLE_ID = /^[a-z0-9]+(\.[a-z0-9-]+)+$/;

/**
 * App directories an uninstall left behind (removed without deleting its data: `manifest.yaml`
 * and `data/` stay, `src/` goes) for apps no longer installed: id and manifest name.
 */
export function leftoverAppDirs(
  appsDir: string,
  installed: (id: string) => boolean,
): { id: string; name: string | null }[] {
  let names: string[];
  try {
    names = readdirSync(appsDir);
  } catch {
    return [];
  }
  const out: { id: string; name: string | null }[] = [];
  for (const id of names.sort()) {
    if (!BUNDLE_ID.test(id) || installed(id)) continue;
    const dir = join(appsDir, id);
    try {
      if (!statSync(dir).isDirectory() || existsSync(join(dir, 'src'))) continue;
    } catch {
      continue;
    }
    const manifest = join(dir, 'manifest.yaml');
    let data = false;
    try {
      data = readdirSync(join(dir, 'data')).length > 0;
    } catch {
      // no data dir
    }
    if (!existsSync(manifest) && !data) continue;
    let name: string | null = null;
    try {
      const m = parseYaml(readFileSync(manifest, 'utf8')) as { name?: unknown } | null;
      if (typeof m?.name === 'string' && m.name.trim()) name = m.name.trim();
    } catch {
      // unreadable manifest: shown by id
    }
    out.push({ id, name });
  }
  return out;
}
