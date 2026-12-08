import type { Clock, SqlDb } from '@opentruffle/shared';

/** Core's own key/value state (`server_state`, migration 0700). Values are JSON. */
export interface ServerState {
  get<T>(key: string): T | undefined;
  set(key: string, value: unknown): void;
  delete(key: string): void;
}

export function createServerState(db: SqlDb, clock: Clock): ServerState {
  const get = db.prepare<{ value: string }>('SELECT value FROM server_state WHERE key = ?');
  const put = db.prepare(
    'INSERT INTO server_state(key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  );
  const del = db.prepare('DELETE FROM server_state WHERE key = ?');
  return {
    get<T>(key: string): T | undefined {
      const row = get.get(key);
      if (!row) return undefined;
      try {
        return JSON.parse(row.value) as T;
      } catch {
        return undefined;
      }
    },
    set(key, value) {
      put.run(key, JSON.stringify(value), clock.now());
    },
    delete(key) {
      del.run(key);
    },
  };
}

/** Append a row to `audit_log` (best effort). */
export function audit(
  db: SqlDb,
  clock: Pick<Clock, 'now'>,
  actor: string,
  action: string,
  target?: string | null,
  details?: unknown,
) {
  try {
    db.prepare('INSERT INTO audit_log(ts, actor, action, target, details) VALUES (?, ?, ?, ?, ?)').run(
      clock.now(),
      actor,
      action,
      target ?? null,
      details === undefined ? null : JSON.stringify(details),
    );
  } catch {
    // audit is best effort
  }
}
