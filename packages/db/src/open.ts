import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';

/** A better-sqlite3 connection with opentruffle's pragmas applied and sqlite-vec loaded. */
export type Db = Database.Database;

export interface OpenDbOptions {
  /** Load the sqlite-vec extension (default true). Required by 0001_init.sql (chunks_vec). */
  vec?: boolean;
  readonly?: boolean;
  /** Busy timeout in ms (default 5000, §3.3). */
  busyTimeoutMs?: number;
  /** Log every statement (debugging). */
  verbose?: (sql: unknown) => void;
}

export const MEMORY_DB = ':memory:';

/**
 * Open (creating parent directories) the opentruffle SQLite database.
 * WAL, foreign keys and busy_timeout follow §3.3. In-memory databases are used by unit tests.
 */
export function openDb(path: string = MEMORY_DB, o: OpenDbOptions = {}): Db {
  const inMemory = path === MEMORY_DB || path === '';
  if (!inMemory && !o.readonly) mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, {
    readonly: o.readonly ?? false,
    ...(o.verbose ? { verbose: o.verbose } : {}),
  });
  try {
    if (o.vec !== false) sqliteVec.load(db);
    if (!inMemory && !o.readonly) db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.pragma(`busy_timeout = ${Math.max(0, Math.floor(o.busyTimeoutMs ?? 5000))}`);
    if (!o.readonly) db.pragma('synchronous = NORMAL');
    // Deleted rows are overwritten with zeros (an ended private chat must not stay in free pages).
    if (!o.readonly) db.pragma('secure_delete = ON');
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

/** sqlite-vec version string, or null when the extension is not loaded. */
export function vecVersion(db: Db): string | null {
  try {
    return (db.prepare('SELECT vec_version() AS v').get() as { v: string }).v;
  } catch {
    return null;
  }
}

/** Encode a Float32Array for a vec0 column. */
export function vecBlob(v: Float32Array): Buffer {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
}
