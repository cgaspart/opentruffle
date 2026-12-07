import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MIGRATION_RANGES, type MigrationOwner, type SqlDb } from '@opentruffle/shared';

/** This package's migrations directory (works from both src/ and dist/). */
export const DB_MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url));

export interface MigrationSource {
  /** Owning package; determines the reserved number range (§8.1). */
  owner: MigrationOwner | (string & {});
  dir: string;
  /** Override the range (required for owners not in MIGRATION_RANGES). */
  range?: readonly [number, number];
}

export interface MigrationFile {
  version: number;
  name: string;
  owner: string;
  file: string;
  sql: string;
  checksum: string;
}

export interface AppliedMigration {
  version: number;
  name: string;
  owner: string;
  checksum: string;
  applied_at: number;
}

export interface MigrateOptions {
  /** Migration sources; default: this package's own directory only. */
  sources?: MigrationSource[];
  now?: () => number;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
  /** Throw when an applied migration's file changed (default true). */
  verifyChecksums?: boolean;
}

export interface MigrateResult {
  applied: MigrationFile[];
  alreadyApplied: number;
}

export class MigrationError extends Error {
  override name = 'MigrationError';
}

const FILE_RE = /^(\d{4})_([a-z0-9][a-z0-9_]*)\.sql$/;

/** The default source list for `@opentruffle/db` alone. */
export const dbMigrationSource = (): MigrationSource => ({ owner: 'db', dir: DB_MIGRATIONS_DIR });

/** Read, validate and globally order migrations from every source. */
export function discoverMigrations(sources: MigrationSource[]): MigrationFile[] {
  const byVersion = new Map<number, MigrationFile>();
  for (const src of sources) {
    const range = src.range ?? (MIGRATION_RANGES as Record<string, readonly [number, number]>)[src.owner];
    if (!range) throw new MigrationError(`no migration range reserved for owner "${src.owner}"`);
    if (!existsSync(src.dir)) continue;
    for (const entry of readdirSync(src.dir).sort()) {
      if (!entry.endsWith('.sql')) continue;
      const m = FILE_RE.exec(entry);
      if (!m) throw new MigrationError(`bad migration file name ${join(src.dir, entry)} (expected NNNN_name.sql)`);
      const version = Number(m[1]);
      if (version < range[0] || version > range[1]) {
        throw new MigrationError(
          `migration ${entry} (owner ${src.owner}) is outside the reserved range ${range[0]}–${range[1]}`,
        );
      }
      const file = join(src.dir, entry);
      const dup = byVersion.get(version);
      if (dup) throw new MigrationError(`duplicate migration number ${version}: ${dup.file} and ${file}`);
      const sql = readFileSync(file, 'utf8');
      byVersion.set(version, {
        version,
        name: m[2]!,
        owner: src.owner,
        file,
        sql,
        checksum: createHash('sha256').update(sql).digest('hex'),
      });
    }
  }
  return [...byVersion.values()].sort((a, b) => a.version - b.version);
}

/**
 * Split leading `PRAGMA ...;` statements (after comments/blank lines) from the body.
 * They run outside the migration transaction because e.g. journal_mode cannot change inside one.
 */
export function splitLeadingPragmas(sql: string): { pragmas: string[]; body: string } {
  const pragmas: string[] = [];
  let rest = sql;
  for (;;) {
    const trimmed = rest.replace(/^(\s+|--[^\n]*\n?|\/\*[\s\S]*?\*\/)+/, '');
    const m = /^PRAGMA\s+[^;]+;/i.exec(trimmed);
    if (!m) return { pragmas, body: trimmed };
    pragmas.push(m[0]);
    rest = trimmed.slice(m[0].length);
  }
}

/**
 * Connection-scoped pragmas a migration's leading PRAGMAs may change (e.g. `foreign_keys=OFF` for
 * the standard table-rebuild procedure). Their previous values are restored after the migration,
 * so they never leak to the rest of the process. Persistent pragmas such as journal_mode are not
 * restored: changing them is the migration's intent.
 */
const RESTORED_PRAGMAS = new Set([
  'foreign_keys',
  'legacy_alter_table',
  'ignore_check_constraints',
  'recursive_triggers',
  'defer_foreign_keys',
  'writable_schema',
]);

const pragmaName = (stmt: string): string | undefined => /^PRAGMA\s+(?:\w+\.)?(\w+)/i.exec(stmt)?.[1]?.toLowerCase();

const BOOKKEEPING = `CREATE TABLE IF NOT EXISTS schema_migrations(
  version INTEGER PRIMARY KEY, name TEXT NOT NULL, owner TEXT NOT NULL,
  checksum TEXT NOT NULL, applied_at INTEGER NOT NULL)`;

export function appliedMigrations(db: SqlDb): AppliedMigration[] {
  db.exec(BOOKKEEPING);
  return db.prepare<AppliedMigration>('SELECT * FROM schema_migrations ORDER BY version').all();
}

/**
 * Apply pending migrations in ascending number order across all sources.
 * Each migration runs in its own `BEGIN IMMEDIATE` transaction and is recorded in
 * `schema_migrations`. Idempotent: re-running applies nothing. A pending number lower than an
 * already-applied one (another chunk's range) is still applied — ranges are independent.
 *
 * - **Concurrent processes** (install script or `ot` while the core service starts): the write
 *   lock is taken first (waiting busy_timeout) and the migration is re-checked inside the
 *   transaction, so a migration applied meanwhile by another process is skipped.
 * - **Leading PRAGMAs** run before the transaction (they are no-ops inside one); connection
 *   pragmas in RESTORED_PRAGMAS are restored afterwards, success or failure.
 * - **Foreign keys:** when the connection had foreign keys on, `PRAGMA foreign_key_check` runs
 *   before commit and any violation fails (and rolls back) the migration, even if the migration
 *   turned enforcement off for a table rebuild.
 */
export function migrate(db: SqlDb, o: MigrateOptions = {}): MigrateResult {
  const sources = o.sources ?? [dbMigrationSource()];
  const now = o.now ?? Date.now;
  const files = discoverMigrations(sources);
  const applied = new Map(appliedMigrations(db).map((m) => [m.version, m]));

  if (o.verifyChecksums !== false) {
    for (const f of files) {
      const a = applied.get(f.version);
      if (a && a.checksum !== f.checksum) {
        throw new MigrationError(
          `migration ${f.version}_${f.name} was modified after being applied (checksum mismatch)`,
        );
      }
    }
  }

  const record = db.prepare(
    'INSERT INTO schema_migrations(version, name, owner, checksum, applied_at) VALUES (?, ?, ?, ?, ?)',
  );
  const isApplied = db.prepare('SELECT 1 FROM schema_migrations WHERE version = ?');
  const done: MigrationFile[] = [];
  for (const f of files) {
    if (applied.has(f.version)) continue;
    const { pragmas, body } = splitLeadingPragmas(f.sql);
    const saved = new Map<string, unknown>();
    for (const p of pragmas) {
      const name = pragmaName(p);
      if (name && RESTORED_PRAGMAS.has(name) && !saved.has(name)) saved.set(name, db.pragma(name, { simple: true }));
    }
    const checkForeignKeys = Number(db.pragma('foreign_keys', { simple: true })) === 1;
    let ran = false;
    try {
      for (const p of pragmas) db.exec(p);
      ran = db
        .transaction((): boolean => {
          if (isApplied.get(f.version)) return false; // applied meanwhile by another process
          db.exec(body);
          if (checkForeignKeys) {
            const violations = db.prepare('PRAGMA foreign_key_check').all();
            if (violations.length) {
              throw new MigrationError(
                `foreign key violations (${violations.length}): ${JSON.stringify(violations.slice(0, 5))}`,
              );
            }
          }
          record.run(f.version, f.name, f.owner, f.checksum, now());
          return true;
        })
        .immediate();
    } catch (err) {
      throw new MigrationError(`migration ${f.version}_${f.name} failed: ${(err as Error).message}`, { cause: err });
    } finally {
      for (const [name, value] of saved) db.exec(`PRAGMA ${name} = ${Number(value)}`);
    }
    if (!ran) continue;
    o.log?.('migration applied', { version: f.version, name: f.name, owner: f.owner });
    done.push(f);
  }
  return { applied: done, alreadyApplied: applied.size };
}
