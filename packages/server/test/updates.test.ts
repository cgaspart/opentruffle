import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate, openDb } from '@opentruffle/db';
import { createFakeClock, createMemoryLogger, createSettings } from '@opentruffle/kernel';
import { type CardStore, type Notifier, OtConfig, type SettingsRepo } from '@opentruffle/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrationSources } from '../src/core.js';
import { createServerState } from '../src/state.js';
import { compareVersions, releaseAssetName, UpdateError, Updates, updateCheckSeed } from '../src/updates.js';
import { type FakeRunner, fakeRunner } from './helpers.js';

type CardInput = Parameters<CardStore['upsert']>[0];
type Notification = Parameters<Notifier['notify']>[0];

describe('compareVersions', () => {
  it('orders semver with prereleases before releases', () => {
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0);
    expect(compareVersions('v1.10.0', '1.9.9')).toBe(1);
    expect(compareVersions('1.0.0', '1.0.1')).toBe(-1);
    expect(compareVersions('2.0.0-rc.1', '2.0.0')).toBe(-1);
    expect(compareVersions('2.0.0-rc.10', '2.0.0-rc.9')).toBe(1);
    expect(compareVersions('0.0.0', 'garbage')).toBe(0);
  });
});

describe('Updates', () => {
  let dataDir: string;
  let settings: SettingsRepo;
  let run: FakeRunner;
  let fetched: string[];
  let release: Record<string, unknown> | null;
  let cards: CardInput[];
  let notes: Notification[];
  let failDownloads: number;

  const fakeFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    fetched.push(url);
    if (url.includes('/releases/latest')) {
      return release ? Response.json(release) : new Response('{}', { status: 404 });
    }
    if (url.includes('/releases?')) return Response.json(release ? [{ draft: true }, release] : []);
    if (url.startsWith('https://dl.example/')) {
      if (failDownloads > 0) {
        failDownloads--;
        return new Response('gateway timeout', { status: 504 });
      }
      return new Response(`bytes of ${url.slice(19)}`);
    }
    return new Response('nope', { status: 500 });
  }) as typeof fetch;

  const updates = (o: { channel?: 'stable' | 'beta'; check?: boolean; download?: boolean } = {}) => {
    const clock = createFakeClock();
    const db = openDb();
    migrate(db, { sources: migrationSources(), now: () => clock.now() });
    const config = OtConfig.parse({
      data_dir: dataDir,
      updates: { check: o.check ?? true, channel: o.channel ?? 'stable' },
    });
    // As core does: the toml seeds the setting at first boot.
    settings = createSettings({ db, clock, seed: updateCheckSeed(config) });
    return new Updates({
      dataDir,
      version: '1.0.0',
      config,
      settings,
      state: createServerState(db, clock),
      clock,
      log: createMemoryLogger('error').log,
      run,
      fetch: fakeFetch,
      download: o.download ?? true,
      apiBase: 'https://api.example',
      cards: () => ({ upsert: (c: CardInput) => cards.push(c) }) as unknown as CardStore,
      notifier: {
        notify: async (n: Notification) => {
          notes.push(n);
          return { delivered: [] };
        },
      } as never,
    });
  };

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'ot-updates-'));
    run = fakeRunner();
    fetched = [];
    cards = [];
    notes = [];
    failDownloads = 0;
    const asset = releaseAssetName('1.1.0');
    release = {
      tag_name: 'v1.1.0',
      body: 'Faster Dream.',
      assets: [
        { name: asset, browser_download_url: `https://dl.example/${asset}` },
        { name: `${asset}.minisig`, browser_download_url: `https://dl.example/${asset}.minisig` },
      ],
    };
  });

  afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

  it('downloads, stages and announces a newer release once', async () => {
    const u = updates();
    const info = await u.check();
    expect(info).toMatchObject({ current: '1.0.0', latest: '1.1.0', available: true, downloaded: true });
    const vdir = join(dataDir, 'updates', '1.1.0');
    expect(readFileSync(join(vdir, releaseAssetName('1.1.0')), 'utf8')).toBe(`bytes of ${releaseAssetName('1.1.0')}`);
    expect(existsSync(join(vdir, `${releaseAssetName('1.1.0')}.minisig`))).toBe(true);
    expect(readFileSync(join(dataDir, 'updates', 'staged'), 'utf8')).toBe('1.1.0\n');
    await new Promise((r) => setTimeout(r, 0));
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ dedupe_key: 'system-update', title: 'opentruffle 1.1.0 is ready' });
    expect(notes).toHaveLength(1);

    fetched = [];
    await u.check();
    expect(fetched.filter((f) => f.startsWith('https://dl.example/'))).toEqual([]);
    expect(cards).toHaveLength(1);
  });

  it('announces once when the first download fails and a later check stages it', async () => {
    const u = updates();
    failDownloads = 1;
    await expect(u.check()).rejects.toThrow(/HTTP 504/);
    await new Promise((r) => setTimeout(r, 0));
    expect(notes).toEqual([]);
    expect(u.info()).toMatchObject({ latest: '1.1.0', available: true, downloaded: false });

    const info = await u.check();
    expect(info).toMatchObject({ latest: '1.1.0', downloaded: true });
    await new Promise((r) => setTimeout(r, 0));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ title: 'opentruffle 1.1.0 is ready', body: 'Apply it from Settings → System.' });
    await u.check();
    await new Promise((r) => setTimeout(r, 0));
    expect(notes).toHaveLength(1);
  });

  it('lets the owner turn the check off even when the toml turned it on', async () => {
    const u = updates({ check: true });
    expect(u.info().enabled).toBe(true);
    settings.set('update_check', false);
    expect(u.info().enabled).toBe(false);
    expect((await u.check()).enabled).toBe(false);
    expect(fetched).toEqual([]);
  });

  it('applies through the polkit-allowed update unit', async () => {
    const u = updates();
    await expect(u.apply()).rejects.toBeInstanceOf(UpdateError);
    await u.check();
    run.on((cmd) => cmd === 'systemctl', {});
    await u.apply();
    expect(run.calls.at(-1)).toEqual({
      cmd: 'systemctl',
      args: ['start', '--no-block', 'opentruffle-update.service'],
    });
  });

  it('stays quiet when disabled or air-gapped, unless forced (and never in air-gap)', async () => {
    const u = updates({ check: false });
    expect((await u.check()).enabled).toBe(false);
    expect(fetched).toEqual([]);
    expect((await u.check({ force: true })).latest).toBe('1.1.0');
    settings.set('airgap', true);
    fetched = [];
    await u.check({ force: true });
    expect(fetched).toEqual([]);
  });

  it('follows prereleases on non-stable channels and records "up to date"', async () => {
    const u = updates({ channel: 'beta', download: false });
    const info = await u.check();
    expect(fetched[0]).toBe('https://api.example/repos/opentruffle/opentruffle/releases?per_page=10');
    expect(info).toMatchObject({ latest: '1.1.0', available: true, downloaded: false });
    release = { tag_name: 'v0.9.0' };
    expect(await u.check()).toMatchObject({ latest: '0.9.0', available: false });
  });
});
