import {
  type Clock,
  defaultSettings,
  type Logger,
  type Settings,
  type SettingsKey,
  type SettingsRepo,
  SettingsSchema,
  type SqlDb,
} from '@opentruffle/shared';
import { systemClock } from './clock.js';
import { nullLogger } from './log.js';

export interface SettingsOptions {
  db: SqlDb;
  clock?: Clock;
  log?: Logger;
}

/**
 * Typed settings repository over the `settings(key, value, updated_at)` table.
 * Values are JSON; every key is validated against SettingsSchema (shared/config.ts).
 * Unknown or invalid stored values fall back to defaults (and are logged).
 */
export function createSettings(o: SettingsOptions): SettingsRepo {
  const { db } = o;
  const clock = o.clock ?? systemClock;
  const log = o.log ?? nullLogger;
  const shape = SettingsSchema.shape;
  const listeners = new Set<(key: SettingsKey, value: unknown) => void>();
  const cache: Settings = defaultSettings();

  for (const row of db.prepare<{ key: string; value: string }>('SELECT key, value FROM settings').all()) {
    if (!(row.key in shape)) {
      log.warn('ignoring unknown setting', { key: row.key });
      continue;
    }
    const key = row.key as SettingsKey;
    try {
      const r = shape[key].safeParse(JSON.parse(row.value));
      if (r.success) (cache as Record<string, unknown>)[key] = r.data;
      else log.warn('invalid stored setting; using default', { key });
    } catch {
      log.warn('unparseable stored setting; using default', { key });
    }
  }

  const upsert = db.prepare(
    'INSERT INTO settings(key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  );

  const parseValue = <K extends SettingsKey>(key: K, value: unknown): Settings[K] => {
    if (!(key in shape)) throw new Error(`unknown setting: ${String(key)}`);
    return shape[key].parse(value) as Settings[K];
  };

  const notify = (key: SettingsKey, value: unknown) => {
    for (const fn of [...listeners]) {
      try {
        fn(key, value);
      } catch (err) {
        log.error('settings listener threw', { key, err });
      }
    }
  };

  const repo: SettingsRepo = {
    get: (key) => structuredClone(cache[key]),
    set(key, value) {
      const v = parseValue(key, value);
      upsert.run(key, JSON.stringify(v), clock.now());
      cache[key] = v;
      notify(key, v);
    },
    patch(values) {
      const parsed = Object.entries(values)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k as SettingsKey, parseValue(k as SettingsKey, v)] as const);
      const now = clock.now();
      db.transaction(() => {
        for (const [k, v] of parsed) upsert.run(k, JSON.stringify(v), now);
      })();
      for (const [k, v] of parsed) {
        (cache as Record<string, unknown>)[k] = v;
        notify(k, v);
      }
      return repo.all();
    },
    all: () => structuredClone(cache),
    onChange(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
  return repo;
}
