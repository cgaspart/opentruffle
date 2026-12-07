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

const BOOKKEEPING = `CREATE TABLE IF NOT EXISTS schema_migrations(
  version INTEGER PRIMARY KEY, name TEXT NOT NULL, owner TEXT NOT NULL,
  checksum TEXT NOT NULL, applied_at INTEGER NOT NULL)`;

export function appliedMigrations(db: SqlDb): AppliedMigration[] {
  db.exec(BOOKKEEPING);
  return db.prepare<AppliedMigration>('SELECT * FROM schema_migrations ORDER BY version').all();
}

/**
 * Apply pending migrations in ascending number order across all sources.
 * Each migration runs in its own transaction and is recorded in `schema_migrations`.
 * Idempotent: re-running applies nothing. A pending number lower than an already-applied
 * one (another chunk's range) is still applied — ranges are independent.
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
  const done: MigrationFile[] = [];
  for (const f of files) {
    if (applied.has(f.version)) continue;
    const { pragmas, body } = splitLeadingPragmas(f.sql);
    for (const p of pragmas) db.exec(p);
    try {
      db.transaction(() => {
        db.exec(body);
        record.run(f.version, f.name, f.owner, f.checksum, now());
      })();
    } catch (err) {
      throw new MigrationError(`migration ${f.version}_${f.name} failed: ${(err as Error).message}`, { cause: err });
    }
    o.log?.('migration applied', { version: f.version, name: f.name, owner: f.owner });
    done.push(f);
  }
  return { applied: done, alreadyApplied: applied.size };
}
