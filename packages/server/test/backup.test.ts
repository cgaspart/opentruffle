import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { migrate, openDb } from '@opentruffle/db';
import { createFakeClock, createMemoryLogger, type FakeClock } from '@opentruffle/kernel';
import type { SqlDb } from '@opentruffle/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BACKUP_KEEP, EXPORT_DOWNLOAD_PREFIX, ExportDownloads, runBackup, runExport } from '../src/backup.js';
import { migrationSources, singleFlight } from '../src/core.js';
import { writeTarZst } from '../src/tar.js';

/** Read a ustar archive back into {name → contents}. */
function untar(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let off = 0;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const str = (a: number, n: number) =>
      h
        .subarray(a, a + n)
        .toString('utf8')
        .replace(/\0.*$/s, '');
    expect(str(257, 6)).toBe('ustar');
    const sum = h.reduce((acc, b, i) => acc + (i >= 148 && i < 156 ? 32 : b), 0);
    expect(Number.parseInt(str(148, 8), 8)).toBe(sum);
    const prefix = str(345, 155);
    const name = prefix ? `${prefix}/${str(0, 100)}` : str(0, 100);
    const size = Number.parseInt(str(124, 12), 8);
    out.set(name, Buffer.from(buf.subarray(off + 512, off + 512 + size)));
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

const readTarZst = (path: string) => untar(zstdDecompressSync(readFileSync(path)));

describe('tar writer', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ot-tar-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('writes files and buffers, long names included, atomically', async () => {
    const f = join(dir, 'a.bin');
    writeFileSync(f, Buffer.alloc(1500, 7));
    const long = `${'deep/'.repeat(30)}file.txt`;
    const out = join(dir, 'out.tar.zst');
    await writeTarZst(out, [
      { name: 'x/a.bin', path: f, size: 1500, mtime: 0 },
      { name: long, data: Buffer.from('hello'), mtime: 0 },
    ]);
    expect(existsSync(`${out}.partial`)).toBe(false);
    const t = readTarZst(out);
    expect(t.get('x/a.bin')?.equals(Buffer.alloc(1500, 7))).toBe(true);
    expect(t.get(long)?.toString()).toBe('hello');
  });
});

describe('backup and export', () => {
  let dataDir: string;
  let clock: FakeClock;
  let db: SqlDb;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'ot-backup-'));
    clock = createFakeClock(Date.UTC(2026, 11, 1, 3, 30));
    db = openDb(join(dataDir, 'live.sqlite'));
    migrate(db, { sources: migrationSources(), now: () => clock.now() });
    db.prepare("INSERT INTO server_state(key, value, updated_at) VALUES ('probe', '\"kept\"', 1)").run();
    mkdirSync(join(dataDir, 'adapters', 'a1'), { recursive: true });
    writeFileSync(join(dataDir, 'adapters', 'a1', 'adapter.gguf'), 'lora');
    mkdirSync(join(dataDir, 'vault'), { recursive: true });
    writeFileSync(join(dataDir, 'vault', 'vault.age'), 'sealed');
    mkdirSync(join(dataDir, 'blobs', 'sha256', 'ab'), { recursive: true });
    writeFileSync(join(dataDir, 'blobs', 'sha256', 'ab', 'abcdef'), 'photo');
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const deps = () => ({ db, dataDir, clock, log: createMemoryLogger('error').log });

  it('writes a restorable snapshot plus adapters and the vault, keeping seven days', async () => {
    const r = await runBackup(deps());
    expect(r.path).toBe(join(dataDir, 'backups', 'opentruffle-2026-12-01.sqlite.zst'));
    const sqlite = zstdDecompressSync(readFileSync(r.path));
    expect(sqlite.subarray(0, 15).toString()).toBe('SQLite format 3');
    const restored = join(dataDir, 'restored.sqlite');
    writeFileSync(restored, sqlite);
    const back = openDb(restored);
    const row = back.prepare('SELECT value FROM server_state WHERE key = ?').get('probe') as { value: string };
    expect(row.value).toBe('"kept"');
    back.close?.();

    const extras = readTarZst(join(dataDir, 'backups', 'opentruffle-2026-12-01.extras.tar.zst'));
    expect([...extras.keys()].sort()).toEqual(['adapters/a1/adapter.gguf', 'vault/vault.age']);
    expect(extras.get('vault/vault.age')?.toString()).toBe('sealed');

    for (let i = 0; i < BACKUP_KEEP + 2; i++) {
      clock.advance(24 * 3600_000);
      await runBackup(deps());
    }
    const files = readdirSync(join(dataDir, 'backups'));
    expect(files.filter((f) => f.endsWith('.sqlite.zst'))).toHaveLength(BACKUP_KEEP);
    expect(files.filter((f) => f.endsWith('.extras.tar.zst'))).toHaveLength(BACKUP_KEEP);
    expect(files).not.toContain('opentruffle-2026-12-01.sqlite.zst');
    expect(files.some((f) => f.startsWith('.'))).toBe(false);
  });

  it('exports user data without secrets behind a one-time download link', async () => {
    const pass = '$argon2id$v=19$m=65536,t=3,p=4$c2FsdA$aGFzaA';
    db.prepare("INSERT INTO credentials(id, kind, secret_hash, created_at) VALUES ('c1', 'passphrase', ?, 1)").run(
      pass,
    );
    db.prepare(
      "INSERT INTO credentials(id, kind, secret_hash, created_at) VALUES ('c2', 'api_key', 'keyhash', 1)",
    ).run();
    db.prepare(
      "INSERT INTO devices(id, name, push_endpoint, push_p256dh, push_auth, created_at) VALUES ('d1', 'Phone', 'https://push.example/abc', 'p256dh-key', 'auth-secret', 1)",
    ).run();
    db.prepare("INSERT INTO sessions(id, device_id, created_at, expires_at) VALUES ('s1', 'd1', 1, 9e12)").run();
    db.prepare("INSERT INTO server_state(key, value, updated_at) VALUES ('webauthn.user_id', '\"dXNlcg\"', 1)").run();
    db.prepare("INSERT INTO notify_keys(name, value, created_at) VALUES ('vapid', 'private-key', 1)").run();

    const downloads = new ExportDownloads(clock);
    const r = await runExport({ ...deps(), downloads });
    const url = r.download_url ?? '';
    expect(url.startsWith(EXPORT_DOWNLOAD_PREFIX)).toBe(true);
    const t = readTarZst(r.path);
    expect(t.get('opentruffle-export/db/opentruffle.sqlite')?.subarray(0, 15).toString()).toBe('SQLite format 3');
    expect(t.get('opentruffle-export/blobs/sha256/ab/abcdef')?.toString()).toBe('photo');
    expect(t.get('opentruffle-export/adapters/a1/adapter.gguf')?.toString()).toBe('lora');
    expect(t.has('opentruffle-export/README.txt')).toBe(true);
    expect([...t.keys()].some((k) => k.includes('vault'))).toBe(false);

    // The database copy carries no sign-in material, not even in free pages.
    const sqlite = t.get('opentruffle-export/db/opentruffle.sqlite')!;
    for (const secret of [pass, 'keyhash', 'auth-secret', 'p256dh-key', 'push.example', 'private-key', 'dXNlcg']) {
      expect(sqlite.includes(secret), secret).toBe(false);
    }
    const exported = join(dataDir, 'exported.sqlite');
    writeFileSync(exported, sqlite);
    const x = openDb(exported, { readonly: true });
    const count = (sql: string) => (x.prepare(sql).get() as { n: number }).n;
    expect(count('SELECT COUNT(*) AS n FROM credentials')).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM sessions')).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM notify_keys')).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM server_state WHERE key LIKE 'webauthn.%'")).toBe(0);
    expect(x.prepare('SELECT name, push_endpoint, push_p256dh, push_auth FROM devices').all()).toEqual([
      { name: 'Phone', push_endpoint: null, push_p256dh: null, push_auth: null },
    ]);
    expect(x.prepare("SELECT value FROM server_state WHERE key = 'probe'").get()).toEqual({ value: '"kept"' });
    x.close();
    // The live database is untouched.
    expect((db.prepare('SELECT COUNT(*) AS n FROM credentials').get() as { n: number }).n).toBe(2);
    expect(readdirSync(join(dataDir, 'exports')).filter((f) => f.startsWith('.'))).toEqual([]);

    const token = url.slice(EXPORT_DOWNLOAD_PREFIX.length);
    expect(downloads.take(token)).toBe(r.path);
    expect(downloads.take(token)).toBeNull();
    const again = downloads.issue(r.path);
    clock.advance(3600_000 + 1);
    expect(downloads.take(again)).toBeNull();
  });

  it('overlapping backups never share temp files', async () => {
    const [a, b] = await Promise.all([runBackup(deps()), runBackup(deps())]);
    expect(a.path).toBe(b.path);
    const sqlite = zstdDecompressSync(readFileSync(a.path));
    expect(sqlite.subarray(0, 15).toString()).toBe('SQLite format 3');
    const restored = join(dataDir, 'overlap.sqlite');
    writeFileSync(restored, sqlite);
    const back = openDb(restored, { readonly: true });
    expect(back.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    back.close();
    expect(readdirSync(join(dataDir, 'backups')).filter((f) => f.startsWith('.'))).toEqual([]);
  });
});

describe('singleFlight', () => {
  it('shares the run in flight and starts a new one after it settles', async () => {
    let runs = 0;
    let release!: () => void;
    const once = singleFlight(async () => {
      runs++;
      await new Promise<void>((r) => {
        release = r;
      });
      return runs;
    });
    const a = once();
    const b = once();
    expect(a).toBe(b);
    release();
    expect(await a).toBe(1);
    const c = once();
    expect(c).not.toBe(a);
    release();
    expect(await c).toBe(2);
    expect(runs).toBe(2);

    const failing = singleFlight(async () => {
      runs++;
      throw new Error('disk full');
    });
    await expect(failing()).rejects.toThrow('disk full');
    await expect(failing()).rejects.toThrow('disk full');
    expect(runs).toBe(4);
  });
});
