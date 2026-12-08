import { NonRetryableError } from '@opentruffle/kernel';
import { type ChunkOwner, EMBED_ENGINE_DEFAULTS, JOB_TYPES, type JobCtx } from '@opentruffle/shared';
import { chunkText } from './chunker.js';
import type { MemoryContext } from './context.js';
import { vecBlob } from './util.js';

/** Dimension of `chunks_vec` (0001_init.sql: `embedding float[1024]`). */
export const VEC_DIM = 1024;
/** Priority of `memory.embed` jobs: below interactive work, above housekeeping. */
export const EMBED_JOB_PRIORITY = 30;
const EMBED_DEDUPE_KEY = JOB_TYPES.memoryEmbed;
/** Batches per embed job before it yields and re-enqueues itself. */
const MAX_BATCHES_PER_JOB = 32;

export interface ChunkRow {
  id: number;
  owner_type: string;
  owner_id: string;
  seq: number;
  text: string;
  occurred_at: number | null;
  embedded: number;
}

export interface Indexer {
  /**
   * (Re)index an owner: chunk `text` (512/64 tokens), replace its chunks (FTS follows through the
   * triggers) and schedule embedding. Unchanged text only refreshes `occurred_at`. Returns the
   * chunk ids.
   */
  index(owner: ChunkOwner, text: string, occurredAt?: number | null): number[];
  /** Remove an owner's chunks and vectors. */
  unindex(owner: ChunkOwner): void;
  isIndexed(owner: ChunkOwner): boolean;
  /** Embed up to `limit` pending chunks now; returns how many were embedded. */
  embedPending(o?: { limit?: number; signal?: AbortSignal }): Promise<number>;
  /** Embed these owners' pending chunks now (used before write-time dedupe). Errors are logged. */
  embedOwners(owners: ChunkOwner[]): Promise<void>;
  pendingCount(): number;
  /** `memory.embed` job handler. */
  embedJob(payload: unknown, ctx: JobCtx): Promise<{ embedded: number; more: boolean }>;
}

export function createIndexer(ctx: MemoryContext): Indexer {
  const { db } = ctx;
  const batchSize = EMBED_ENGINE_DEFAULTS.batchSize;
  const stmt = {
    byOwner: db.prepare<ChunkRow>('SELECT * FROM chunks WHERE owner_type = ? AND owner_id = ? ORDER BY seq'),
    insert: db.prepare(
      'INSERT INTO chunks(owner_type, owner_id, seq, text, occurred_at, embedded) VALUES (?, ?, ?, ?, ?, 0)',
    ),
    del: db.prepare('DELETE FROM chunks WHERE id = ?'),
    delVec: db.prepare('DELETE FROM chunks_vec WHERE rowid = ?'),
    insVec: db.prepare('INSERT INTO chunks_vec(rowid, embedding) VALUES (?, ?)'),
    setOccurred: db.prepare('UPDATE chunks SET occurred_at = ? WHERE owner_type = ? AND owner_id = ?'),
    pending: db.prepare<{ id: number; text: string }>(
      'SELECT id, text FROM chunks WHERE embedded = 0 ORDER BY id LIMIT ?',
    ),
    pendingFor: db.prepare<{ id: number; text: string }>(
      'SELECT id, text FROM chunks WHERE embedded = 0 AND owner_type = ? AND owner_id = ? ORDER BY id',
    ),
    markEmbedded: db.prepare('UPDATE chunks SET embedded = 1 WHERE id = ? AND text = ? AND embedded = 0'),
    countPending: db.prepare<{ n: number }>('SELECT COUNT(*) AS n FROM chunks WHERE embedded = 0'),
    exists: db.prepare('SELECT 1 FROM chunks WHERE owner_type = ? AND owner_id = ? LIMIT 1'),
  };

  const scheduleEmbed = (): void => {
    ctx.jobs.enqueue(JOB_TYPES.memoryEmbed, {}, { dedupeKey: EMBED_DEDUPE_KEY, priority: EMBED_JOB_PRIORITY });
  };

  const removeChunks = (rows: ChunkRow[]): void => {
    for (const r of rows) {
      stmt.delVec.run(BigInt(r.id));
      stmt.del.run(r.id);
    }
  };

  const index = db.transaction((owner: ChunkOwner, text: string, occurredAt: number | null): number[] => {
    const existing = stmt.byOwner.all(owner.type, owner.id);
    const chunks = chunkText(text);
    if (existing.length === chunks.length && existing.every((r, i) => r.text === chunks[i])) {
      if (existing.some((r) => r.occurred_at !== occurredAt)) stmt.setOccurred.run(occurredAt, owner.type, owner.id);
      return existing.map((r) => r.id);
    }
    removeChunks(existing);
    const ids = chunks.map((c, seq) =>
      Number(stmt.insert.run(owner.type, owner.id, seq, c, occurredAt).lastInsertRowid),
    );
    return ids;
  });

  async function embedRows(rows: { id: number; text: string }[], signal?: AbortSignal): Promise<number> {
    let done = 0;
    for (let i = 0; i < rows.length; i += batchSize) {
      if (signal?.aborted) break;
      const batch = rows.slice(i, i + batchSize);
      const vectors = await ctx.embed.embed(
        batch.map((r) => r.text),
        'doc',
      );
      if (vectors.length !== batch.length) throw new Error(`embed returned ${vectors.length} for ${batch.length}`);
      for (const v of vectors) {
        if (v.length !== VEC_DIM) {
          throw new NonRetryableError(`embedding dimension ${v.length} does not match chunks_vec (${VEC_DIM})`);
        }
      }
      db.transaction(() => {
        batch.forEach((r, j) => {
          // The chunk may have been replaced or deleted while we were embedding.
          if (stmt.markEmbedded.run(r.id, r.text).changes !== 1) return;
          stmt.delVec.run(BigInt(r.id));
          stmt.insVec.run(BigInt(r.id), vecBlob(vectors[j]!));
          done++;
        });
      })();
    }
    return done;
  }

  return {
    index(owner, text, occurredAt) {
      const ids = index(owner, text, occurredAt ?? null);
      if (stmt.countPending.get()!.n > 0) scheduleEmbed();
      return ids;
    },
    unindex(owner) {
      db.transaction(() => removeChunks(stmt.byOwner.all(owner.type, owner.id)))();
    },
    isIndexed: (owner) => stmt.exists.get(owner.type, owner.id) !== undefined,
    async embedPending(o = {}) {
      return embedRows(stmt.pending.all(o.limit ?? batchSize), o.signal);
    },
    async embedOwners(owners) {
      const rows = owners.flatMap((o) => stmt.pendingFor.all(o.type, o.id));
      if (rows.length === 0) return;
      try {
        await embedRows(rows);
      } catch (err) {
        ctx.log.warn('immediate embedding failed; left to memory.embed', { err: String(err) });
      }
    },
    pendingCount: () => stmt.countPending.get()!.n,
    async embedJob(_payload, jctx) {
      let embedded = 0;
      for (let b = 0; b < MAX_BATCHES_PER_JOB; b++) {
        if (jctx.signal.aborted) break;
        const rows = stmt.pending.all(batchSize);
        if (rows.length === 0) break;
        embedded += await embedRows(rows, jctx.signal);
        jctx.extendLease();
      }
      const more = stmt.countPending.get()!.n > 0;
      if (more && !jctx.signal.aborted) scheduleEmbed();
      return { embedded, more };
    },
  };
}
