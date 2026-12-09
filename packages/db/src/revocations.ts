import { rmSync } from 'node:fs';
import type { SqlDb } from '@opentruffle/shared';
import { openDb } from './open.js';

/**
 * A backup is the database as it was, sign-in state included: restored as is, it would let a
 * device back in that was signed out or removed since, bring a revoked API key or passkey back to
 * life and push notifications to a browser the owner has since cut off. This applies today's
 * revocations to a decompressed copy of the backup at `path`: a session, API key, passkey or push
 * subscription from the backup survives only if `live`, the database being replaced, still has
 * it. The passphrase and the recovery codes are left as the backup has them (dropping those could
 * lock the owner out).
 *
 * `live` is null when a database is being replaced that cannot be read: nothing in the backup can
 * then be shown to be still valid, so all four kinds are revoked and the owner signs in again with
 * the passphrase (`all`). A `live` nobody has set up (no credential of any kind yet: a fresh install
 * the backup is being moved onto) has revoked nothing, so the copy is left as it is (`as_is`).
 *
 * Every restore path applies this rule: core's `POST /system/restore`, `ot restore` on the box,
 * and the installer's update rollback (`ot_restore_keep_revocations` in deploy/lib/backup.sh, the
 * same statements over an attached database; deploy/test/restore-revocations.test.ts holds the
 * two to the same result).
 */
export function keepRevocations(path: string, live: SqlDb | null, now: number): 'since_backup' | 'all' | 'as_is' {
  if (live && !isSetUp(live)) return 'as_is';
  const ids = (sql: string, ...args: unknown[]) =>
    live
      ? live
          .prepare<{ id: string }>(sql)
          .all(...args)
          .map((r) => r.id)
      : [];
  const sessions = ids('SELECT id FROM sessions WHERE expires_at > ?', now);
  const credentials = ids("SELECT id FROM credentials WHERE kind IN ('api_key', 'passkey') AND revoked_at IS NULL");
  const push = live
    ? live
        .prepare<{ id: string; push_endpoint: string }>(
          'SELECT id, push_endpoint FROM devices WHERE push_endpoint IS NOT NULL',
        )
        .all()
    : [];
  const db = openDb(path, { vec: false });
  try {
    db.transaction(() => {
      db.exec(
        'CREATE TEMP TABLE keep_session(id TEXT PRIMARY KEY); CREATE TEMP TABLE keep_credential(id TEXT PRIMARY KEY); CREATE TEMP TABLE keep_push(id TEXT, endpoint TEXT)',
      );
      const session = db.prepare('INSERT OR IGNORE INTO keep_session(id) VALUES (?)');
      for (const id of sessions) session.run(id);
      const credential = db.prepare('INSERT OR IGNORE INTO keep_credential(id) VALUES (?)');
      for (const id of credentials) credential.run(id);
      const subscription = db.prepare('INSERT INTO keep_push(id, endpoint) VALUES (?, ?)');
      for (const d of push) subscription.run(d.id, d.push_endpoint);
      // A file that is not an opentruffle database (no such tables) has nothing to revoke.
      const has = (table: string) =>
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
      if (has('sessions')) db.exec('DELETE FROM sessions WHERE id NOT IN (SELECT id FROM keep_session)');
      if (has('credentials')) {
        db.prepare(
          `UPDATE credentials SET revoked_at = ? WHERE kind IN ('api_key', 'passkey') AND revoked_at IS NULL
             AND id NOT IN (SELECT id FROM keep_credential)`,
        ).run(now);
      }
      if (has('devices')) {
        db.exec(
          `UPDATE devices SET push_endpoint = NULL, push_p256dh = NULL, push_auth = NULL
           WHERE push_endpoint IS NOT NULL AND NOT EXISTS (
             SELECT 1 FROM keep_push k WHERE k.id = devices.id AND k.endpoint = devices.push_endpoint)`,
        );
      }
    })();
    // Back to a single self-contained file, as it was decompressed.
    db.pragma('journal_mode = DELETE');
  } finally {
    db.close();
    for (const suffix of ['-wal', '-shm']) rmSync(path + suffix, { force: true });
  }
  return live ? 'since_backup' : 'all';
}

/**
 * Setup (`POST /auth/setup`) writes the first credentials, the passphrase and the recovery codes,
 * and every later one needs a signed-in owner: a database without a single credential row has
 * never let anyone in, so it has nothing revoked either.
 */
function isSetUp(live: SqlDb): boolean {
  if (!live.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'credentials'").get()) return false;
  return live.prepare('SELECT 1 FROM credentials LIMIT 1').get() !== undefined;
}
