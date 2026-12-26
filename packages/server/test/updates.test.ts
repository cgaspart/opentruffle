import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate, openDb } from '@opentruffle/db';
import { createFakeClock, createMemoryLogger, createSettings } from '@opentruffle/kernel';
import { type CardStore, type Notifier, OtConfig, type SettingsRepo } from '@opentruffle/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrationSources, parseGitDescribe, readVersion } from '../src/core.js';
import { createServerState } from '../src/state.js';
import {
  compareVersions,
  releaseAssetName,
  resolveUpdateTarget,
  UpdateError,
  Updates,
  type UpdateTarget,
  updateCheckSeed,
} from '../src/updates.js';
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
    expect(compareVersions('0.2.0', '0.2.0+3.gabcdef1')).toBe(0);
    expect(compareVersions('0.2.1', '0.2.0+3.gabcdef1')).toBe(1);
    expect(compareVersions('0.3.0', '0.3.0-rc.1+2.g1234567')).toBe(1);
    expect(compareVersions('0.3.0-rc.1', '0.3.0-rc.1+2.g1234567')).toBe(0);
    expect(compareVersions('0.0.0', 'garbage')).toBe(0);
  });
});

describe('parseGitDescribe and readVersion', () => {
  it('parses exact and ahead-of-tag git describe strings into SemVer', () => {
    expect(parseGitDescribe('v0.2.0\n')).toBe('0.2.0');
    expect(parseGitDescribe('v0.2.0-3-g1234abcd')).toBe('0.2.0+3.g1234abcd');
    expect(parseGitDescribe('v0.3.0-rc.1')).toBe('0.3.0-rc.1');
    expect(parseGitDescribe('v0.3.0-rc.1-4-gdeadbeef')).toBe('0.3.0-rc.1+4.gdeadbeef');
    expect(parseGitDescribe('not-a-version')).toBeNull();
  });

  it('prefers VERSION file over package.json and resolves workspace git tag instead of 0.0.0', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ot-ver-'));
    try {
      mkdirSync(join(tmp, 'server', 'dist'), { recursive: true });
      writeFileSync(join(tmp, 'VERSION'), '1.4.2\n');
      writeFileSync(join(tmp, 'server', 'package.json'), JSON.stringify({ version: '0.0.0' }));
      expect(readVersion(join(tmp, 'server', 'dist'))).toBe('1.4.2');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    // Self-contained git repo (works even in shallow/tagless CI checkouts).
    const gitTmp = mkdtempSync(join(tmpdir(), 'ot-ver-git-'));
    try {
      const distDir = join(gitTmp, 'packages', 'server', 'dist');
      mkdirSync(distDir, { recursive: true });
      writeFileSync(join(gitTmp, 'packages', 'server', 'package.json'), JSON.stringify({ version: '0.0.0' }));
      const git = (...args: string[]) => execFileSync('git', ['-C', gitTmp, ...args], { stdio: 'ignore' });
      git('init');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test');
      git('add', '.');
      git('commit', '-m', 'init');
      expect(readVersion(distDir)).toBe('0.0.0');
      git('tag', 'v0.2.0');
      expect(readVersion(distDir)).toBe('0.2.0');
      git('commit', '--allow-empty', '-m', 'next');
      expect(readVersion(distDir)).toMatch(/^0\.2\.0\+1\.g[0-9a-f]+$/);
    } finally {
      rmSync(gitTmp, { recursive: true, force: true });
    }
  });
});

describe('resolveUpdateTarget', () => {
  it('resolves user local desktop unit from OT_UPDATE_UNIT even when engines.supervisor is none', () => {
    const unitPath = '/home/alice/.config/systemd/user/opentruffle-local-update.service';
    expect(
      resolveUpdateTarget({
        platform: 'linux',
        supervisor: 'none',
        env: { OT_UPDATE_UNIT: 'user:opentruffle-local-update.service' },
        homeDir: '/home/alice',
        fileExists: (p) => p === unitPath,
      }),
    ).toEqual({ user: true, unit: 'opentruffle-local-update.service' });

    // Missing unit file returns null instead of advertising broken in-app updates.
    expect(
      resolveUpdateTarget({
        platform: 'linux',
        supervisor: 'none',
        env: { OT_UPDATE_UNIT: 'user:opentruffle-local-update.service' },
        homeDir: '/home/alice',
        fileExists: () => false,
      }),
    ).toBeNull();

    // Malformed / path-traversal values are rejected.
    expect(
      resolveUpdateTarget({
        platform: 'linux',
        supervisor: 'none',
        env: { OT_UPDATE_UNIT: 'user:../evil.service' },
        homeDir: '/home/alice',
        fileExists: () => true,
      }),
    ).toBeNull();
  });

  it('requires opentruffle-update.service on disk for appliance supervisor=systemd installs', () => {
    expect(
      resolveUpdateTarget({
        platform: 'linux',
        supervisor: 'systemd',
        env: {},
        fileExists: (p) => p === '/etc/systemd/system/opentruffle-update.service',
      }),
    ).toEqual({ user: false, unit: 'opentruffle-update.service' });

    // Desktop box with supervisor=systemd but no opentruffle-update.service and no OT_UPDATE_UNIT.
    expect(
      resolveUpdateTarget({
        platform: 'linux',
        supervisor: 'systemd',
        env: {},
        fileExists: () => false,
      }),
    ).toBeNull();

    expect(
      resolveUpdateTarget({
        platform: 'darwin',
        supervisor: 'systemd',
        env: { OT_UPDATE_UNIT: 'user:opentruffle-local-update.service' },
        fileExists: () => true,
      }),
    ).toBeNull();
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

  const updates = (
    o: {
      channel?: 'stable' | 'beta';
      check?: boolean;
      download?: boolean;
      updateTarget?: UpdateTarget | null;
      supervisor?: 'systemd' | 'none';
    } = {},
  ) => {
    const clock = createFakeClock();
    const db = openDb();
    migrate(db, { sources: migrationSources(), now: () => clock.now() });
    const config = OtConfig.parse({
      data_dir: dataDir,
      engines: { supervisor: o.supervisor ?? 'systemd' },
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
      ...(o.updateTarget !== undefined ? { updateTarget: o.updateTarget } : { download: o.download ?? true }),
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
    // Told when the download starts (one Home card, replaced in place), then when it is ready.
    expect(cards.map((c) => [c.dedupe_key, c.title])).toEqual([
      ['system-update', 'Downloading opentruffle 1.1.0'],
      ['system-update', 'opentruffle 1.1.0 is ready'],
    ]);
    expect(notes.map((n) => [n.tag, n.title])).toEqual([
      ['system-update-download', 'Downloading opentruffle 1.1.0'],
      ['system-update', 'opentruffle 1.1.0 is ready'],
    ]);

    fetched = [];
    await u.check();
    expect(fetched.filter((f) => f.startsWith('https://dl.example/'))).toEqual([]);
    expect(cards).toHaveLength(2);
  });

  it('replaces the downloading card when the download fails, and a later check stages it', async () => {
    const u = updates();
    failDownloads = 1;
    await expect(u.check()).rejects.toThrow(/HTTP 504/);
    await new Promise((r) => setTimeout(r, 0));
    // Only the "downloading" notice: nothing says it is ready.
    expect(notes.map((n) => n.title)).toEqual(['Downloading opentruffle 1.1.0']);
    expect(u.info()).toMatchObject({ latest: '1.1.0', available: true, downloaded: false });
    expect(u.status()).toMatchObject({ downloading: false, download_error: expect.stringMatching(/HTTP 504/) });

    // The "Downloading" card is replaced: the download failed and can be retried.
    expect(cards.map((c) => [c.dedupe_key, c.title])).toEqual([
      ['system-update', 'Downloading opentruffle 1.1.0'],
      ['system-update', 'Could not download opentruffle 1.1.0'],
    ]);
    expect(cards[1]?.actions).toEqual([
      expect.objectContaining({ type: 'navigate', href: '/settings/system#updates' }),
    ]);

    const info = await u.check();
    expect(info).toMatchObject({ latest: '1.1.0', downloaded: true });
    expect(u.status().download_error).toBeNull();
    await new Promise((r) => setTimeout(r, 0));
    // The retry announces the download again, then that it is ready.
    expect(notes.map((n) => n.title)).toEqual([
      'Downloading opentruffle 1.1.0',
      'Downloading opentruffle 1.1.0',
      'opentruffle 1.1.0 is ready',
    ]);
    expect(notes[2]).toMatchObject({ body: 'Apply it from Settings → System.' });
    expect(cards.at(-1)?.title).toBe('opentruffle 1.1.0 is ready');
    await u.check();
    await new Promise((r) => setTimeout(r, 0));
    expect(notes).toHaveLength(3);
  });

  it('"Check now" answers once the release is recorded and downloads in the background', async () => {
    const u = updates({ check: false });
    const r = await u.checkNow();
    expect(r).toMatchObject({ latest: '1.1.0', available: true, downloading: true, downloading_version: '1.1.0' });
    await u.settled();
    await new Promise((res) => setTimeout(res, 0));
    expect(u.status()).toMatchObject({ downloaded: true, downloading: false });
    expect(notes.map((n) => n.title)).toEqual(['Downloading opentruffle 1.1.0', 'opentruffle 1.1.0 is ready']);
    // Already staged: nothing to download.
    expect(await u.checkNow()).toMatchObject({ downloaded: true, downloading: false });

    // A release without assets is announced as available (applied with the installer).
    release = { tag_name: 'v1.2.0', body: 'Even faster.' };
    expect(await u.checkNow()).toMatchObject({ latest: '1.2.0', downloading: true });
    await u.settled();
    await new Promise((res) => setTimeout(res, 0));
    expect(u.status()).toMatchObject({ downloaded: false, download_error: expect.stringMatching(/no linux-x64/) });
    expect(notes.at(-1)?.title).toBe('opentruffle 1.2.0 is ready');
    expect(cards.at(-1)?.title).toBe('opentruffle 1.2.0 is ready');
    settings.set('airgap', true);
    await expect(u.checkNow()).rejects.toMatchObject({ code: 'airgap' });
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

  it('applies through systemctl --user for a local desktop update unit', async () => {
    const u = updates({
      supervisor: 'none',
      updateTarget: { user: true, unit: 'opentruffle-local-update.service' },
    });
    expect(u.status().can_download).toBe(true);
    await u.check();
    run.on((cmd) => cmd === 'systemctl', {});
    await u.apply();
    expect(run.calls.at(-1)).toEqual({
      cmd: 'systemctl',
      args: ['--user', 'start', '--no-block', 'opentruffle-local-update.service'],
    });
  });

  it('disables downloads when no update target is available even under supervisor=systemd', async () => {
    const u = updates({ supervisor: 'systemd', updateTarget: null });
    expect(u.status().can_download).toBe(false);
    await u.check();
    expect(u.status()).toMatchObject({ available: true, downloaded: false, can_download: false });
    await expect(u.startDownload()).rejects.toMatchObject({ code: 'download_unsupported' });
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
    expect(fetched[0]).toBe('https://api.example/repos/cgaspart/opentruffle/releases?per_page=10');
    expect(info).toMatchObject({ latest: '1.1.0', available: true, downloaded: false });
    release = { tag_name: 'v0.9.0' };
    expect(await u.check()).toMatchObject({ latest: '0.9.0', available: false });
  });

  it('downloads on demand when the daily download did not run, and shows the progress', async () => {
    const u = updates({ download: true });
    // Recorded by a check that could not download (e.g. no assets at the time).
    const bare = release;
    release = { tag_name: 'v1.1.0', body: 'Faster Dream.' };
    expect(await u.check()).toMatchObject({ available: true, downloaded: false });
    expect(u.status()).toMatchObject({
      downloading: false,
      can_download: true,
      download_error: 'release 1.1.0 has no linux-x64 tarball and signature',
    });
    await expect(u.apply()).rejects.toMatchObject({ code: 'not_staged' });

    release = bare;
    const started = await u.startDownload();
    expect(started).toMatchObject({ downloading: true, downloading_version: '1.1.0', apply_after_download: false });
    await u.settled();
    expect(u.status()).toMatchObject({ downloaded: true, downloading: false, download_error: null });
    await new Promise((r) => setTimeout(r, 0));
    expect(notes.map((n) => n.title)).toEqual([
      'opentruffle 1.1.0 is ready',
      'Downloading opentruffle 1.1.0',
      'opentruffle 1.1.0 is ready',
    ]);
    expect(notes.at(-1)?.body).toBe('Apply it from Settings → System.');
  });

  it('"Download and install" downloads first, then starts the update unit', async () => {
    const u = updates({ download: true, check: false });
    release = { ...release, tag_name: 'v1.1.0' };
    await u.check({ force: true }).catch(() => {});
    // Force a fresh state: nothing staged yet.
    rmSync(join(dataDir, 'updates'), { recursive: true, force: true });
    run.on((cmd) => cmd === 'systemctl', {});
    const r = await u.requestApply();
    expect(r).toMatchObject({ downloading: true, apply_after_download: true });
    expect(run.calls.filter((c) => c.cmd === 'systemctl')).toEqual([]);
    await u.settled();
    await new Promise((res) => setTimeout(res, 0));
    expect(run.calls.filter((c) => c.cmd === 'systemctl').map((c) => c.args)).toEqual([
      ['start', '--no-block', 'opentruffle-update.service'],
    ]);
    expect(u.status()).toMatchObject({ downloaded: true, downloading: false, apply_after_download: false });
  });

  it('records a failed on-demand download and a refused install', async () => {
    const u = updates({ download: true, check: false });
    await u.check({ force: true });
    rmSync(join(dataDir, 'updates'), { recursive: true, force: true });
    failDownloads = 1;
    await u.startDownload();
    await u.settled();
    expect(u.status()).toMatchObject({ downloaded: false, downloading: false });
    expect(u.status().download_error).toMatch(/HTTP 504/);

    run.on((cmd) => cmd === 'systemctl', { code: 1, stderr: 'Access denied' });
    await u.requestApply();
    await u.settled();
    await new Promise((res) => setTimeout(res, 0));
    expect(u.status()).toMatchObject({ downloaded: true });
    expect(u.status().download_error).toMatch(/downloaded but did not start: .*Access denied/);
  });

  it('refuses an on-demand download where core cannot download, and points at the installer', async () => {
    const u = updates({ download: false });
    await u.check();
    expect(u.status()).toMatchObject({ available: true, downloaded: false, can_download: false });
    await expect(u.startDownload()).rejects.toMatchObject({ code: 'download_unsupported' });
    await expect(u.requestApply()).rejects.toMatchObject({
      code: 'not_staged',
      message: expect.stringContaining('install.sh update'),
    });
    release = { tag_name: 'v0.9.0' };
    await u.check();
    const v = updates({ download: true });
    await expect(v.startDownload()).rejects.toMatchObject({ code: 'no_update' });
    settings.set('airgap', true);
    await expect(v.startDownload()).rejects.toMatchObject({ code: 'airgap' });
  });

  it('reports the last update outcome, including a rollback', async () => {
    const u = updates();
    expect(u.info().last_result).toBeNull();
    mkdirSync(join(dataDir, 'updates'), { recursive: true });
    writeFileSync(
      join(dataDir, 'updates', 'last-result.json'),
      JSON.stringify({
        ok: false,
        from: '1.0.0',
        to: '1.1.0',
        error: 'health check failed; rolled back',
        dream_doctor: null,
        finished_at: 1_700_000_000_000,
      }),
    );
    expect(u.info().last_result).toMatchObject({ ok: false, from: '1.0.0', to: '1.1.0' });
    writeFileSync(join(dataDir, 'updates', 'last-result.json'), '{"ok":"maybe"}');
    expect(u.info().last_result).toBeNull();
  });
});
