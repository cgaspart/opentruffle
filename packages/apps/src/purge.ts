import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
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
  /** Cards to delete; `active` ones emit `card.removed` AFTER the transaction commits. */
  cards: { id: string; active: boolean }[];
}

export interface PurgeResult {
  items: number;
  nodes: number;
  /** Memories retracted because every node they cite was deleted. */
  retiredMemories: string[];
  /** Orphaned attachment IDs pruned because they were only referenced by deleted nodes. */
  deletedAttachments: string[];
  /**
   * Entities whose summary was dropped: it was written from memories this purge retracted. Their
   * search chunk went with it; memory writes the name-only chunk again on `memory.changed`.
   */
  clearedSummaries: string[];
  mapItems: number;
  cards: number;
}

const IN_CHUNK = 400;
const MAX_MANIFEST_BYTES = 256 * 1024;
/** Same list as `RETRACTED_REASONS` in packages/memory/src/repo.ts (apps does not depend on memory). */
const RETRACTED_REASONS = new Set(['corrected', 'deleted', 'incorrect', 'source deleted']);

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

/** What a purge of `scope` will delete (called inside the same transaction as `executePurge`). */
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
 * vectors (`chunks`, `chunks_fts` via trigger, `chunks_vec`), Bulletin nodes, orphaned attachments
 * & moodboard references, entity links, context-map items & owners (bumping `map_state.epoch`),
 * card rows; retract memories (including already-superseded non-retracted versions) whose every
 * cited node is gone and drop their chunks, entity links, and map items, and the summary (store,
 * search chunk, map item) of every entity those memories were about.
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
        // `chunks_ad` trigger automatically deletes matching rows from `chunks_fts`.
        db.prepare(`DELETE FROM chunks WHERE id IN (${cm})`).run(...ids);
      });
    });
  dropChunks('context_item', itemIds);
  dropChunks('node', nodeKeys);

  // Collect attachments linked to the Bulletin nodes before removing `node_attachments`.
  const candidateAttachments = new Set<string>();
  chunked(nodeIds, (part, marks) => {
    for (const r of db
      .prepare<{ attachment_id: string }>(
        `SELECT DISTINCT attachment_id FROM node_attachments WHERE node_id IN (${marks})`,
      )
      .all(...part)) {
      candidateAttachments.add(r.attachment_id);
    }
  });

  // The Bulletin copies triage made (only `context_item` nodes: nothing else is ever pointed at).
  let nodes = 0;
  chunked(nodeIds, (part, marks) => {
    db.prepare(`DELETE FROM node_attachments WHERE node_id IN (${marks})`).run(...part);
    nodes += db.prepare(`DELETE FROM nodes WHERE kind = 'context_item' AND id IN (${marks})`).run(...part).changes;
  });

  // Prune unreferenced attachments (and remove them from moodboards, chunks, entity_links, map).
  const deletedAttachments: string[] = [];
  const deletedMoodboards: string[] = [];
  if (candidateAttachments.size > 0) {
    const checkNodeAtt = db.prepare<{ x: number }>(
      'SELECT 1 AS x FROM node_attachments WHERE attachment_id = ? LIMIT 1',
    );
    const checkEntityAvatar = db.prepare<{ x: number }>(
      'SELECT 1 AS x FROM entities WHERE avatar_attachment_id = ? LIMIT 1',
    );
    const checkThumb = db.prepare<{ x: number }>(
      'SELECT 1 AS x FROM attachments WHERE thumb_id = ? AND id <> ? LIMIT 1',
    );
    for (const attId of candidateAttachments) {
      if (checkNodeAtt.get(attId) || checkEntityAvatar.get(attId) || checkThumb.get(attId, attId)) continue;
      deletedAttachments.push(attId);
    }
  }
  if (deletedAttachments.length > 0) {
    dropChunks('attachment', deletedAttachments);
    dropChunks('document', deletedAttachments);
    dropChunks('caption', deletedAttachments);
    chunked(deletedAttachments, (part, marks) => {
      db.prepare(
        `DELETE FROM entity_links WHERE target_type IN ('attachment', 'document') AND target_id IN (${marks})`,
      ).run(...part);
      db.prepare(`DELETE FROM attachments WHERE id IN (${marks})`).run(...part);
    });
    if (hasTable(db, 'map_moodboards')) {
      const dead = new Set(deletedAttachments);
      const boards = db
        .prepare<{ id: string; attachment_ids: string }>('SELECT id, attachment_ids FROM map_moodboards')
        .all();
      const updBoard = db.prepare('UPDATE map_moodboards SET attachment_ids = ?, updated_at = ? WHERE id = ?');
      const delBoard = db.prepare('DELETE FROM map_moodboards WHERE id = ?');
      for (const b of boards) {
        const ids = parseIds(b.attachment_ids).filter((x): x is string => typeof x === 'string');
        const next = ids.filter((id) => !dead.has(id));
        if (next.length === ids.length) continue;
        if (next.length === 0) {
          delBoard.run(b.id);
          deletedMoodboards.push(b.id);
        } else {
          updBoard.run(JSON.stringify(next), now, b.id);
        }
      }
    }
  }

  // Retract memories that cite ONLY deleted nodes — including already-superseded non-retracted
  // versions so they can never resurface in `as_of` historical queries (`retire_reason = 'deleted'`,
  // `valid_to = NULL` matches `RETRACTED_REASONS`).
  const retiredMemories: string[] = [];
  if (nodeIds.length) {
    const gone = new Set(nodeIds);
    const rows = db
      .prepare<{ id: string; source_node_ids: string | null; retired_at: number | null; retire_reason: string | null }>(
        "SELECT id, source_node_ids, retired_at, retire_reason FROM memories WHERE source_node_ids IS NOT NULL AND source_node_ids <> '[]'",
      )
      .all();
    const validTo = hasColumn(db, 'memories', 'valid_to');
    const retract = db.prepare(
      validTo
        ? "UPDATE memories SET retired_at = COALESCE(retired_at, ?), retire_reason = 'deleted', valid_to = NULL, updated_at = ? WHERE id = ?"
        : "UPDATE memories SET retired_at = COALESCE(retired_at, ?), retire_reason = 'deleted', updated_at = ? WHERE id = ?",
    );
    for (const m of rows) {
      if (m.retired_at !== null && m.retire_reason !== null && RETRACTED_REASONS.has(m.retire_reason)) continue;
      const cited = parseIds(m.source_node_ids).map(Number);
      if (!cited.length || !cited.every((n) => gone.has(n))) continue;
      retract.run(now, now, m.id);
      retiredMemories.push(m.id);
    }
  }

  // An entity's summary is written from the memories linked to it, so it may restate one that was
  // just retracted (same rule as `dropSummaries` in packages/memory/src/repo.ts for "forget"):
  // drop it, with the search chunk that carries it. The weekly review writes it again from the
  // memories that are left. Read the links before they are deleted below.
  const clearedSummaries: string[] = [];
  if (retiredMemories.length) {
    const about = new Set<string>();
    const fromRow = hasColumn(db, 'memories', 'entity_ids');
    chunked(retiredMemories, (part, marks) => {
      for (const r of db
        .prepare<{ entity_id: string }>(
          `SELECT DISTINCT entity_id FROM entity_links WHERE target_type = 'memory' AND target_id IN (${marks})`,
        )
        .all(...part))
        about.add(r.entity_id);
      if (!fromRow) return;
      for (const r of db
        .prepare<{ entity_ids: string | null }>(`SELECT entity_ids FROM memories WHERE id IN (${marks})`)
        .all(...part))
        for (const x of parseIds(r.entity_ids)) if (typeof x === 'string') about.add(x);
    });
    const clearSummary = db.prepare(
      'UPDATE entities SET summary = NULL, updated_at = ? WHERE id = ? AND summary IS NOT NULL',
    );
    for (const eid of about) if (clearSummary.run(now, eid).changes > 0) clearedSummaries.push(eid);
    dropChunks('entity', clearedSummaries);
  }

  // Drop search chunks, vectors, and entity links of retracted memories too.
  if (retiredMemories.length) {
    dropChunks('memory', retiredMemories);
    chunked(retiredMemories, (part, marks) => {
      db.prepare(`DELETE FROM entity_links WHERE target_type = 'memory' AND target_id IN (${marks})`).run(...part);
    });
  }

  // Entity links to the deleted items and nodes.
  chunked(itemIds, (part, marks) => {
    db.prepare(`DELETE FROM entity_links WHERE target_type = 'context_item' AND target_id IN (${marks})`).run(...part);
  });
  chunked(nodeKeys, (part, marks) => {
    db.prepare(`DELETE FROM entity_links WHERE target_type = 'node' AND target_id IN (${marks})`).run(...part);
  });

  // Context-map items built from deleted items, nodes, memories, attachments, or emptied moodboards.
  const mapIds = new Set<string>();
  chunked(itemIds, (part, marks) => {
    for (const r of db
      .prepare<{ id: string }>(
        `SELECT id FROM map_items WHERE item_type IN ('context_item', 'context_thread', 'calendar_event') AND item_id IN (${marks})`,
      )
      .all(...part))
      mapIds.add(r.id);
  });
  chunked(retiredMemories, (part, marks) => {
    for (const r of db
      .prepare<{ id: string }>(`SELECT id FROM map_items WHERE item_type = 'memory' AND item_id IN (${marks})`)
      .all(...part))
      mapIds.add(r.id);
  });
  chunked(deletedAttachments, (part, marks) => {
    for (const r of db
      .prepare<{ id: string }>(`SELECT id FROM map_items WHERE item_type = 'attachment' AND item_id IN (${marks})`)
      .all(...part))
      mapIds.add(r.id);
    for (const attId of part) mapIds.add(`attachment:${attId}`);
  });
  for (const mbId of deletedMoodboards) mapIds.add(`mb:${mbId}`);
  // An entity's map item previews its summary: off the map until the next rebuild writes it again.
  chunked(clearedSummaries, (part, marks) => {
    for (const r of db
      .prepare<{ id: string }>(
        `SELECT id FROM map_items WHERE item_type IN ('person', 'project', 'entity') AND item_id IN (${marks})`,
      )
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
    owned('memory', retiredMemories);
    owned('attachment', deletedAttachments);
    owned('document', deletedAttachments);
    owned('caption', deletedAttachments);
  }
  let mapItems = 0;
  chunked([...mapIds], (part, marks) => {
    mapItems += db.prepare(`DELETE FROM map_items WHERE id IN (${marks})`).run(...part).changes;
    if (hasTable(db, 'map_item_owners'))
      db.prepare(`DELETE FROM map_item_owners WHERE item_id IN (${marks})`).run(...part);
  });

  // Bump map_state.epoch atomically when map_items changed so cached Map ETags invalidate.
  if (mapItems > 0 && hasTable(db, 'map_state')) {
    db.prepare('UPDATE map_state SET epoch = epoch + 1').run();
  }

  let cards = 0;
  chunked(
    plan.cards.map((c) => c.id),
    (part, marks) => {
      cards += db.prepare(`DELETE FROM cards WHERE id IN (${marks})`).run(...part).changes;
    },
  );

  const items = db.prepare(`DELETE FROM context_items WHERE ${plan.where}`).run(...plan.args).changes;
  return { items, nodes, retiredMemories, deletedAttachments, clearedSummaries, mapItems, cards };
}

export const BUNDLE_ID_RE = /^[a-z0-9]+(\.[a-z0-9-]+)+$/;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Safely remove a path inside `appsDir` after validating every segment (first segment must be a
 * valid bundle id) and verifying via `lstatSync` + `realpathSync` that no symlink escapes `appsDir`.
 */
export function safeRemoveAppPath(appsDir: string, appId: string, ...subSegments: string[]): boolean {
  if (!BUNDLE_ID_RE.test(appId)) return false;
  for (const seg of subSegments) {
    if (!SAFE_SEGMENT_RE.test(seg) || seg === '.' || seg === '..') return false;
  }
  if (!existsSync(appsDir)) return false;
  let rootReal: string;
  try {
    rootReal = realpathSync(appsDir);
  } catch {
    return false;
  }
  let cur = rootReal;
  for (const seg of [appId, ...subSegments]) {
    const next = resolve(cur, seg);
    if (!next.startsWith(rootReal + sep)) return false;
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(next);
    } catch {
      return false;
    }
    // Never follow symlinks inside appsDir during deletion.
    if (st.isSymbolicLink()) return false;
    cur = next;
  }
  try {
    const targetReal = realpathSync(cur);
    if (!targetReal.startsWith(rootReal + sep)) return false;
  } catch {
    return false;
  }
  rmSync(cur, { recursive: true, force: true });
  return true;
}

/**
 * App directories an uninstall left behind (removed without deleting its data: `manifest.yaml`
 * and `data/` stay, `src/` goes) for apps no longer installed: id and manifest name.
 */
export function leftoverAppDirs(
  appsDir: string,
  installed: (id: string) => boolean,
): { id: string; name: string | null }[] {
  let rootReal: string;
  let names: string[];
  try {
    rootReal = realpathSync(appsDir);
    names = readdirSync(rootReal);
  } catch {
    return [];
  }
  const out: { id: string; name: string | null }[] = [];
  for (const id of names.sort()) {
    if (!BUNDLE_ID_RE.test(id) || installed(id)) continue;
    const dir = resolve(rootReal, id);
    if (!dir.startsWith(rootReal + sep)) continue;
    try {
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      if (!realpathSync(dir).startsWith(rootReal + sep)) continue;
      if (existsSync(join(dir, 'src'))) continue;
    } catch {
      continue;
    }
    const manifest = join(dir, 'manifest.yaml');
    let data = false;
    try {
      const dataDir = join(dir, 'data');
      const dst = lstatSync(dataDir);
      if (!dst.isSymbolicLink() && dst.isDirectory()) {
        data = readdirSync(dataDir).length > 0;
      }
    } catch {
      // no data dir
    }
    let hasManifest = false;
    let name: string | null = null;
    try {
      const mst = lstatSync(manifest);
      if (!mst.isSymbolicLink() && mst.isFile()) {
        hasManifest = true;
        if (mst.size <= MAX_MANIFEST_BYTES && realpathSync(manifest).startsWith(dir + sep)) {
          const m = parseYaml(readFileSync(manifest, 'utf8')) as { name?: unknown } | null;
          if (typeof m?.name === 'string' && m.name.trim()) name = m.name.trim();
        }
      }
    } catch {
      // unreadable or absent manifest
    }
    if (!hasManifest && !data) continue;
    out.push({ id, name });
  }
  return out;
}
