import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate, openDb } from '@opentruffle/db';
import { createFakeClock, createMemoryLogger, createSettings, parseConfig } from '@opentruffle/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrationSources } from '../src/core.js';
import { createServerState } from '../src/state.js';
import { DEFAULT_GITHUB_REPO, isGithubRepo, resolveUpdateRepo, Updates } from '../src/updates.js';
import { fakeRunner } from './helpers.js';

/** The repository of the in-app update check follows the installer (deploy/lib/config.sh ot_github_repo). */
describe('update repository', () => {
  let dir: string;
  const toml = (body: string) => {
    const f = join(dir, 'opentruffle.toml');
    writeFileSync(f, body);
    return f;
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ot-update-repo-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('validates owner/name like the installer', () => {
    for (const ok of ['opentruffle/opentruffle', 'Some-Owner/repo.name_2', 'a/.github'])
      expect(isGithubRepo(ok)).toBe(true);
    for (const bad of ['owner', 'a/b/c', 'owner/..', 'owner/.', 'own_er/x', 'o/x y', '', 'o/x\n']) {
      expect(isGithubRepo(bad), bad).toBe(false);
    }
  });

  it('reads [updates] repo from opentruffle.toml, as install.sh writes it', () => {
    // The installer's rendering (ot_render_toml), which the kernel loader accepts and strips the key from.
    const file = toml(
      '[updates]\n# Daily signed-release check.\ncheck = false\nchannel = "stable"\n# GitHub repository.\nrepo = "me/opentruffle-fork"\n',
    );
    expect(() => parseConfig('[updates]\nrepo = "me/opentruffle-fork"\n')).not.toThrow();
    expect(resolveUpdateRepo({ env: {}, configFile: file })).toBe('me/opentruffle-fork');
    // $OT_CONFIG is where core's unit points it.
    expect(resolveUpdateRepo({ env: { OT_CONFIG: file } })).toBe('me/opentruffle-fork');
  });

  it('prefers OT_GITHUB_REPO, and falls back to upstream', () => {
    const file = toml('[updates]\nrepo = "me/fork"\n');
    expect(resolveUpdateRepo({ env: { OT_GITHUB_REPO: 'other/repo' }, configFile: file })).toBe('other/repo');
    expect(resolveUpdateRepo({ env: {}, configFile: toml('[updates]\ncheck = true\n') })).toBe(DEFAULT_GITHUB_REPO);
    expect(resolveUpdateRepo({ env: {}, configFile: null })).toBe(DEFAULT_GITHUB_REPO);
    expect(resolveUpdateRepo({ env: {}, configFile: join(dir, 'missing.toml') })).toBe(DEFAULT_GITHUB_REPO);
  });

  it('skips malformed values with a warning instead of querying a bogus URL', () => {
    const { log, records } = createMemoryLogger('debug');
    const file = toml('[updates]\nrepo = "../../evil"\n');
    expect(resolveUpdateRepo({ env: { OT_GITHUB_REPO: 'not a repo' }, configFile: file, log })).toBe(
      DEFAULT_GITHUB_REPO,
    );
    const warned = records.filter((r) => r.level === 'warn').map((r) => r.msg);
    expect(warned).toEqual(['ignoring a malformed OT_GITHUB_REPO', 'ignoring a malformed [updates] repo']);
    expect(resolveUpdateRepo({ env: {}, configFile: toml('[updates\nrepo = '), log })).toBe(DEFAULT_GITHUB_REPO);
    expect(records.at(-1)?.msg).toBe('cannot read [updates] repo');
  });

  it('checks the configured repository', async () => {
    const fetched: string[] = [];
    const clock = createFakeClock();
    const db = openDb();
    migrate(db, { sources: migrationSources(), now: () => clock.now() });
    const settings = createSettings({ db, clock, seed: { update_check: true } });
    const u = new Updates({
      dataDir: dir,
      version: '1.0.0',
      config: parseConfig(`data_dir = "${dir}"\n[updates]\ncheck = true\nrepo = "me/fork"\n`),
      settings,
      state: createServerState(db, clock),
      clock,
      log: createMemoryLogger('error').log,
      run: fakeRunner(),
      fetch: (async (input: string | URL | Request) => {
        fetched.push(String(input));
        return Response.json({ tag_name: 'v1.0.0' });
      }) as typeof fetch,
      download: false,
      repoSource: { env: {}, configFile: toml('[updates]\ncheck = true\nrepo = "me/fork"\n') },
    });
    expect(u.repo).toBe('me/fork');
    expect(await u.check()).toMatchObject({ latest: '1.0.0', available: false });
    expect(fetched).toEqual(['https://api.github.com/repos/me/fork/releases/latest']);
  });
});
