import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SqlDb } from '@opentruffle/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appliedMigrations,
  DB_MIGRATIONS_DIR,
  type Db,
  dbMigrationSource,
  discoverMigrations,
  MigrationError,
  migrate,
  openDb,
  splitLeadingPragmas,
  vecBlob,
  vecVersion,
} from '../src/index.js';

const EXPECTED_TABLES = [
  'settings',
  'credentials',
  'devices',
  'sessions',
  'threads',
  'nodes',
  'runs',
  'run_steps',
  'prompt_versions',
  'attachments',
  'node_attachments',
  'chunks',
  'chunks_fts',
  'chunks_vec',
  'profile_entries',
  'memories',
  'insights',
  'insight_changes',
  'entities',
  'entity_links',
  'context_items',
  'cards',
  'approvals',
  'schedules',
  'jobs',
  'apps',
  'connections',
  'tool_index',
  'user_tools',
  'skills',
  'map_items',
  'map_clusters',
  'dreams',
  'lessons',
  'adapters',
  'meetings',
  'audit_log',
  'events',
  'schema_migrations',
];

describe('openDb', () => {
  it('loads sqlite-vec and enables foreign keys', () => {
    const db = openDb();
    expect(vecVersion(db)).toMatch(/^v0\.1\./);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.pragma('busy_timeout', { simple: true })).toBe(5000);
    db.close();
  });

  it('can open without sqlite-vec', () => {
    const db = openDb(':memory:', { vec: false });
    expect(vecVersion(db)).toBeNull();
    db.close();
  });

  it('uses WAL for file databases and creates parent directories', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ot-db-'));
    try {
      const db = openDb(join(dir, 'nested', 'db', 'opentruffle.sqlite'));
      expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
      migrate(db);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('satisfies the structural SqlDb interface from shared', () => {
    const db = openDb();
    const s: SqlDb = db;
    expect(s.prepare('SELECT 1 AS x').get()).toEqual({ x: 1 });
    db.close();
  });
});

describe('0001_init.sql', () => {
  let db: Db;
  beforeEach(() => {
    db = openDb();
    migrate(db);
  });
  afterEach(() => db.close());

  it('creates every table from §3.3', () => {
    const names = db
      .prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type IN ('table') ")
      .all()
      .map((r) => r.name);
    for (const t of EXPECTED_TABLES) expect(names, t).toContain(t);
  });

  it('seeds Main, Bulletin and System threads', () => {
    const rows = db.prepare('SELECT id, kind, title FROM threads ORDER BY id DESC').all();
    expect(rows).toEqual([
      { id: 0, kind: 'main', title: 'Main' },
      { id: -1, kind: 'bulletin', title: 'Bulletin' },
      { id: -2, kind: 'system', title: 'System' },
    ]);
  });

  it('keeps chunks_fts in sync via triggers', () => {
    const ins = db.prepare('INSERT INTO chunks(owner_type, owner_id, seq, text) VALUES (?, ?, ?, ?)');
    const id = Number(ins.run('node', '1', 0, 'Dinner at Café Lumière on Friday').lastInsertRowid);
    ins.run('node', '2', 0, 'Quarterly planning notes');
    const match = (q: string) =>
      db
        .prepare<[string], { rowid: number }>('SELECT rowid FROM chunks_fts WHERE chunks_fts MATCH ?')
        .all(q)
        .map((r) => r.rowid);
    expect(match('cafe')).toEqual([id]); // remove_diacritics
    db.prepare('UPDATE chunks SET text = ? WHERE id = ?').run('Lunch at the noodle bar', id);
    expect(match('cafe')).toEqual([]);
    expect(match('noodle')).toEqual([id]);
    db.prepare('DELETE FROM chunks WHERE id = ?').run(id);
    expect(match('noodle')).toEqual([]);
  });

  it('supports cosine KNN over chunks_vec (1024-d)', () => {
    const ins = db.prepare('INSERT INTO chunks_vec(rowid, embedding) VALUES (?, ?)');
    const vec = (hot: number) => {
      const v = new Float32Array(1024);
      v[hot] = 1;
      v[(hot + 1) % 1024] = 0.1;
      return v;
    };
    ins.run(BigInt(1), vecBlob(vec(0)));
    ins.run(BigInt(2), vecBlob(vec(500)));
    const rows = db
      .prepare('SELECT rowid, distance FROM chunks_vec WHERE embedding MATCH ? AND k = 2 ORDER BY distance')
      .all(vecBlob(vec(500))) as { rowid: number; distance: number }[];
    expect(rows[0]!.rowid).toBe(2);
    expect(rows[0]!.distance).toBeCloseTo(0, 5);
  });

  it('enforces CHECK constraints and foreign keys', () => {
    expect(() =>
      db.prepare("INSERT INTO threads(id, kind, created_at, updated_at) VALUES (5, 'bogus', 0, 0)").run(),
    ).toThrow(/CHECK/);
    expect(() =>
      db.prepare("INSERT INTO nodes(thread_id, role, kind, created_at) VALUES (999, 'user', 'message', 0)").run(),
    ).toThrow(/FOREIGN KEY/);
    expect(() =>
      db.prepare("INSERT INTO runs(id, thread_id, trigger, status) VALUES ('r', 0, 'user', 'nope')").run(),
    ).toThrow(/CHECK/);
  });

  it('is idempotent', () => {
    const again = migrate(db);
    expect(again.applied).toEqual([]);
    expect(again.alreadyApplied).toBe(1);
    expect(appliedMigrations(db).map((m) => m.version)).toEqual([1]);
  });
});

describe('migration runner across package directories', () => {
  let tmp: string;
  let db: Db;
  const dir = (name: string) => {
    const d = join(tmp, name);
    mkdirSync(d, { recursive: true });
    return d;
  };
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'ot-mig-'));
    db = openDb();
  });
  afterEach(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('orders migrations globally by number and records owners', () => {
    const agent = dir('agent');
    const memory = dir('memory');
    writeFileSync(join(memory, '0200_memory_extra.sql'), 'CREATE TABLE mem_x(id INTEGER);');
    writeFileSync(join(agent, '0101_agent_b.sql'), 'ALTER TABLE agent_a ADD COLUMN b TEXT;');
    writeFileSync(join(agent, '0100_agent_a.sql'), 'CREATE TABLE agent_a(id INTEGER);');
    const sources = [{ owner: 'memory', dir: memory }, { owner: 'agent', dir: agent }, dbMigrationSource()];
    const res = migrate(db, { sources });
    expect(res.applied.map((m) => m.version)).toEqual([1, 100, 101, 200]);
    expect(appliedMigrations(db).map((m) => [m.version, m.owner])).toEqual([
      [1, 'db'],
      [100, 'agent'],
      [101, 'agent'],
      [200, 'memory'],
    ]);
    expect(migrate(db, { sources }).applied).toEqual([]);
  });

  it('applies a later-added migration with a lower number than one already applied', () => {
    const agent = dir('agent');
    const memory = dir('memory');
    writeFileSync(join(memory, '0201_m.sql'), 'CREATE TABLE m(id INTEGER);');
    const sources = [dbMigrationSource(), { owner: 'agent', dir: agent }, { owner: 'memory', dir: memory }];
    migrate(db, { sources });
    writeFileSync(join(agent, '0105_late.sql'), 'CREATE TABLE late(id INTEGER);');
    expect(migrate(db, { sources }).applied.map((m) => m.version)).toEqual([105]);
  });

  it('rejects files outside the owner range', () => {
    const agent = dir('agent');
    writeFileSync(join(agent, '0200_wrong.sql'), 'SELECT 1;');
    expect(() => discoverMigrations([{ owner: 'agent', dir: agent }])).toThrow(/outside the reserved range 100–199/);
  });

  it('rejects duplicate numbers and malformed names', () => {
    const a = dir('a');
    const b = dir('b');
    writeFileSync(join(a, '0150_x.sql'), 'SELECT 1;');
    writeFileSync(join(b, '0150_y.sql'), 'SELECT 1;');
    expect(() =>
      discoverMigrations([
        { owner: 'agent', dir: a },
        { owner: 'agent', dir: b },
      ]),
    ).toThrow(/duplicate migration number 150/);
    const c = dir('c');
    writeFileSync(join(c, 'init.sql'), 'SELECT 1;');
    expect(() => discoverMigrations([{ owner: 'agent', dir: c }])).toThrow(/bad migration file name/);
  });

  it('requires a range for unknown owners', () => {
    expect(() => discoverMigrations([{ owner: 'mystery', dir: dir('x') }])).toThrow(/no migration range/);
    expect(discoverMigrations([{ owner: 'mystery', dir: dir('y'), range: [5000, 5099] }])).toEqual([]);
  });

  it('rolls back a failing migration and does not record it', () => {
    const agent = dir('agent');
    writeFileSync(join(agent, '0100_bad.sql'), 'CREATE TABLE half(id INTEGER); INSERT INTO nope VALUES (1);');
    const sources = [dbMigrationSource(), { owner: 'agent', dir: agent }];
    expect(() => migrate(db, { sources })).toThrow(MigrationError);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'half'").get()).toBeUndefined();
    expect(appliedMigrations(db).map((m) => m.version)).toEqual([1]);
  });

  it('restores foreign_keys after a table-rebuild migration that turns it off', () => {
    const agent = dir('agent');
    writeFileSync(
      join(agent, '0100_parent.sql'),
      'CREATE TABLE p(id INTEGER PRIMARY KEY); CREATE TABLE c(id INTEGER PRIMARY KEY, p INTEGER REFERENCES p(id)); INSERT INTO p VALUES (1); INSERT INTO c VALUES (1, 1);',
    );
    writeFileSync(
      join(agent, '0101_rebuild.sql'),
      'PRAGMA foreign_keys=OFF;\nCREATE TABLE p_new(id INTEGER PRIMARY KEY, name TEXT); INSERT INTO p_new(id) SELECT id FROM p; DROP TABLE p; ALTER TABLE p_new RENAME TO p;',
    );
    const sources = [dbMigrationSource(), { owner: 'agent', dir: agent }];
    expect(migrate(db, { sources }).applied.map((m) => m.version)).toEqual([1, 100, 101]);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(() => db.prepare('INSERT INTO c VALUES (2, 99)').run()).toThrow(/FOREIGN KEY/);
  });

  it('fails a migration that leaves foreign key violations, and still restores pragmas', () => {
    const agent = dir('agent');
    writeFileSync(
      join(agent, '0100_parent.sql'),
      'CREATE TABLE p(id INTEGER PRIMARY KEY); CREATE TABLE c(id INTEGER PRIMARY KEY, p INTEGER REFERENCES p(id)); INSERT INTO p VALUES (1); INSERT INTO c VALUES (1, 1);',
    );
    writeFileSync(
      join(agent, '0101_lossy.sql'),
      'PRAGMA foreign_keys=OFF;\nCREATE TABLE p_new(id INTEGER PRIMARY KEY); DROP TABLE p; ALTER TABLE p_new RENAME TO p;',
    );
    const sources = [dbMigrationSource(), { owner: 'agent', dir: agent }];
    expect(() => migrate(db, { sources })).toThrow(/101_lossy failed: foreign key violations/);
    expect(appliedMigrations(db).map((m) => m.version)).toEqual([1, 100]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM p').get()).toEqual({ n: 1 });
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
  });

  it('skips a migration another process applied after this one read the applied list', () => {
    const file = join(tmp, 'shared.db');
    const a = openDb(file);
    const b = openDb(file);
    try {
      const agent = dir('agent');
      writeFileSync(join(agent, '0100_a.sql'), 'CREATE TABLE a(id INTEGER);');
      writeFileSync(join(agent, '0101_b.sql'), 'CREATE TABLE b(id INTEGER);');
      const sources = [dbMigrationSource(), { owner: 'agent', dir: agent }];
      let raced = false;
      const res = migrate(b, {
        sources,
        log: (_msg, fields) => {
          // After b applies 0100, another process applies the rest.
          if (!raced && fields?.version === 100) {
            raced = true;
            expect(migrate(a, { sources }).applied.map((m) => m.version)).toEqual([101]);
          }
        },
      });
      expect(res.applied.map((m) => m.version)).toEqual([1, 100]);
      expect(appliedMigrations(b).map((m) => m.version)).toEqual([1, 100, 101]);
    } finally {
      a.close();
      b.close();
    }
  });

  it('detects edits to applied migrations', () => {
    const agent = dir('agent');
    const file = join(agent, '0100_a.sql');
    writeFileSync(file, 'CREATE TABLE a(id INTEGER);');
    const sources = [dbMigrationSource(), { owner: 'agent', dir: agent }];
    migrate(db, { sources });
    writeFileSync(file, 'CREATE TABLE a(id INTEGER, x TEXT);');
    expect(() => migrate(db, { sources })).toThrow(/checksum mismatch/);
  });

  it('ignores missing directories (packages without migrations yet)', () => {
    expect(
      migrate(db, { sources: [dbMigrationSource(), { owner: 'dream', dir: join(tmp, 'none') }] }).applied,
    ).toHaveLength(1);
  });
});

describe('splitLeadingPragmas', () => {
  it('hoists only leading PRAGMA statements', () => {
    const { pragmas, body } = splitLeadingPragmas(
      '-- header\nPRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;\n/* c */\nCREATE TABLE t(x); PRAGMA user_version=3;',
    );
    expect(pragmas).toEqual(['PRAGMA journal_mode=WAL;', 'PRAGMA foreign_keys=ON;']);
    expect(body).toBe('CREATE TABLE t(x); PRAGMA user_version=3;');
  });

  it('finds the packaged 0001 migration', () => {
    const files = discoverMigrations([{ owner: 'db', dir: DB_MIGRATIONS_DIR }]);
    expect(files.map((f) => `${f.version}_${f.name}`)).toEqual(['1_init']);
  });
});
