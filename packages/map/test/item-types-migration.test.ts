import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dbMigrationSource, migrate, openDb } from '@opentruffle/db';
import { afterEach, describe, expect, it } from 'vitest';
import { MAP_MIGRATIONS_DIR, mapMigrationSource } from '../src/index.js';

/**
 * Migration 0502: rows a box stored before `MapItemType` gained moodboard, table and video are
 * retyped on upgrade, so clients can rely on the types before the next rebuild.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A database migrated up to 0501 (the map migrations before this change). */
function before0502() {
  const dir = mkdtempSync(join(tmpdir(), 'ot-map-mig-'));
  dirs.push(dir);
  for (const f of ['0500_map.sql', '0501_moodboards.sql']) copyFileSync(join(MAP_MIGRATIONS_DIR, f), join(dir, f));
  const db = openDb();
  migrate(db, { sources: [dbMigrationSource(), { owner: 'map', dir }] });
  return db;
}

const TABLE = ['| Shot | Look |', '| --- | --- |', '| Pier | Rust |'].join('\n');
const sha = (c: string) => c.repeat(64);

describe('map migration 0502 (item types)', () => {
  it('retypes mood boards, video attachments and table-shaped documents', () => {
    const db = before0502();
    const att = db.prepare('INSERT INTO attachments(id, mime, bytes, filename, created_at) VALUES (?, ?, 1, ?, 1)');
    att.run(sha('a'), 'video/mp4', 'walk.mp4');
    att.run(sha('b'), 'application/pdf', 'lease.pdf');
    att.run(sha('c'), 'image/jpeg', 'coat.jpg');
    const item = db.prepare(
      'INSERT INTO map_items(id, item_type, item_id, title, preview, epoch) VALUES (?, ?, ?, ?, ?, 1)',
    );
    item.run('mb:b1', 'image', 'b1', 'Fall board', 'Mood board · 4 images');
    item.run('att:video', 'attachment', sha('a'), 'walk.mp4', 'Video (0:42): a walk');
    item.run('att:pdf', 'attachment', sha('b'), 'lease.pdf', 'Lease renewal');
    item.run('att:img', 'image', sha('c'), 'coat.jpg', null);
    item.run('doc:table', 'document', sha('d'), 'Shot list', TABLE);
    item.run('doc:pipes', 'document', sha('e'), 'Notes', '| not a table');
    item.run('mem:1', 'memory', 'm1', 'Likes rust tones', '| quoted');

    const r = migrate(db, { sources: [dbMigrationSource(), mapMigrationSource()] });
    expect(r.applied.map((m) => m.version)).toContain(502);

    const types = Object.fromEntries(
      db
        .prepare('SELECT id, item_type FROM map_items ORDER BY id')
        .all()
        .map((row) => [(row as { id: string }).id, (row as { item_type: string }).item_type]),
    );
    expect(types).toEqual({
      'mb:b1': 'moodboard',
      'att:video': 'video',
      'att:pdf': 'attachment',
      'att:img': 'image',
      'doc:table': 'table',
      'doc:pipes': 'document',
      'mem:1': 'memory',
    });
  });
});
