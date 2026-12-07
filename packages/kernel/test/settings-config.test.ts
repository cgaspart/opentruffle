import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultSettings } from '@opentruffle/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  ConfigError,
  createFakeClock,
  createLogger,
  createMemoryLogger,
  createSettings,
  loadConfig,
  parseConfig,
} from '../src/index.js';
import { testDb } from './helpers.js';

describe('Settings repo', () => {
  it('returns defaults, persists typed values and reloads them', () => {
    const db = testDb();
    const s = createSettings({ db, clock: createFakeClock(7) });
    expect(s.all()).toEqual(defaultSettings());
    s.set('assistant_name', 'Juniper');
    s.set('quiet_hours', { enabled: true, start: '22:00', end: '06:00' });
    expect(db.prepare("SELECT value, updated_at FROM settings WHERE key = 'assistant_name'").get()).toEqual({
      value: '"Juniper"',
      updated_at: 7,
    });
    const reloaded = createSettings({ db });
    expect(reloaded.get('assistant_name')).toBe('Juniper');
    expect(reloaded.get('quiet_hours').start).toBe('22:00');
  });

  it('seeds keys that have no stored row (first boot) and never overrides stored ones', () => {
    const db = testDb();
    const seed = { dream: { ...defaultSettings().dream, window: ['02:00', '06:00'] as [string, string] } };
    const first = createSettings({ db, seed });
    expect(first.get('dream').window).toEqual(['02:00', '06:00']);
    first.set('dream', { ...first.get('dream'), window: ['00:30', '05:30'] });
    const second = createSettings({ db, seed });
    expect(second.get('dream').window).toEqual(['00:30', '05:30']);
  });

  it('validates values and rejects unknown keys', () => {
    const s = createSettings({ db: testDb() });
    // @ts-expect-error — wrong type
    expect(() => s.set('airgap', 'yes')).toThrow();
    // @ts-expect-error — unknown key
    expect(() => s.set('nope', 1)).toThrow(/unknown setting/);
    expect(() => s.set('quiet_hours', { enabled: true, start: '25:00', end: '07:00' })).toThrow();
  });

  it('patches atomically and notifies listeners', () => {
    const s = createSettings({ db: testDb() });
    const fn = vi.fn();
    const off = s.onChange(fn);
    const after = s.patch({ timezone: 'Europe/Rome', global_permission: 'read_write' });
    expect(after.timezone).toBe('Europe/Rome');
    expect(fn).toHaveBeenCalledWith('timezone', 'Europe/Rome');
    expect(fn).toHaveBeenCalledWith('global_permission', 'read_write');
    expect(() => s.patch({ timezone: 'UTC', global_permission: 'bogus' as never })).toThrow();
    expect(s.get('timezone')).toBe('Europe/Rome');
    off();
  });

  it('returns copies, not live references', () => {
    const s = createSettings({ db: testDb() });
    const q = s.get('quiet_hours');
    q.start = '00:00';
    expect(s.get('quiet_hours').start).toBe('23:00');
  });

  it('falls back to defaults for corrupt stored values', () => {
    const db = testDb();
    db.prepare("INSERT INTO settings VALUES ('airgap', 'not json', 0), ('mystery', '1', 0)").run();
    const { log, records } = createMemoryLogger();
    const s = createSettings({ db, log });
    expect(s.get('airgap')).toBe(false);
    expect(records.map((r) => r.msg)).toEqual([
      'unparseable stored setting; using default',
      'ignoring unknown setting',
    ]);
  });
});

describe('Config loader', () => {
  it('uses defaults when no file exists', () => {
    const c = loadConfig({ env: {}, path: undefined });
    expect(c.profile).toBe('standard');
    expect(c.server.port).toBe(7300);
    expect(c.engines.core_url).toBe('http://127.0.0.1:7301');
  });

  it('reads TOML, then env, then overrides', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ot-cfg-'));
    try {
      const file = join(dir, 'opentruffle.toml');
      writeFileSync(
        file,
        'profile = "lean"\ndata_dir = "/srv/ot"\n[server]\nport = 8000\n[dream]\nwindow = ["02:00", "06:00"]\n',
      );
      const c = loadConfig({
        path: file,
        env: { OT_PORT: '9000', OT_ENGINE_URL: 'http://127.0.0.1:9999' },
        overrides: { log_level: 'debug' },
      });
      expect(c.profile).toBe('lean');
      expect(c.data_dir).toBe('/srv/ot');
      expect(c.server.port).toBe(9000);
      expect(c.server.host).toBe('127.0.0.1');
      expect(c.engines.core_url).toBe('http://127.0.0.1:9999');
      expect(c.dream.window).toEqual(['02:00', '06:00']);
      expect(c.log_level).toBe('debug');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports invalid configs and missing explicit files', () => {
    expect(() => parseConfig('profile = "huge"')).toThrow(ConfigError);
    expect(() => parseConfig('profile = ')).toThrow(/invalid TOML/);
    expect(() => loadConfig({ env: { OT_CONFIG: '/nonexistent/ot.toml' } })).toThrow(/not found/);
  });
});

describe('Logger', () => {
  it('filters by level, merges bindings and redacts secrets', () => {
    const recs: unknown[] = [];
    const log = createLogger({ level: 'info', sink: (r) => recs.push(r), now: () => 1 });
    log.debug('hidden');
    log.child({ mod: 'apps' }).info('connected', { token: 'abc', user: 'x' });
    expect(recs).toEqual([{ ts: 1, level: 'info', msg: 'connected', mod: 'apps', token: '[redacted]', user: 'x' }]);
  });
});
