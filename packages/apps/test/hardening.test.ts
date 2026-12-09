import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeClock, createJobQueue, createMemoryLogger, newId } from '@opentruffle/kernel';
import { AppManifest, type BuiltinApp, JOB_TYPES } from '@opentruffle/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type AppRunner,
  type AppsModule,
  createApps,
  createMcpPool,
  createProcessRunner,
  type Exec,
  type ForegroundHandle,
  lineSplitter,
  McpTimeoutError,
  parseManifest,
  resolveInside,
  type StoredSecrets,
  sessionVaultRef,
  signInCardKey,
  staticKeySource,
} from '../src/index.js';
import { apps, type Harness, harness, json, offlineFetch, TEST_VAULT_KEY, toolCtx, until } from './helpers.js';
import { mcpRpc, startMockMcp } from './mock-servers.js';

const { log } = createMemoryLogger('silent');

/** Put an installed process app with one connection straight into the DB and vault. */
async function seedApp(
  m: AppsModule,
  o: { manifest: AppManifest; dir: string; secrets: StoredSecrets; label?: string; tools?: string[] },
): Promise<string> {
  const manifest = AppManifest.parse(o.manifest);
  m.repo.insertApp({
    id: manifest.bundle_id,
    name: manifest.name,
    version: manifest.version,
    source: 'local',
    manifest,
    image_digest: null,
  });
  m.repo.upsertRuntime({
    app_id: manifest.bundle_id,
    runner: 'process',
    source_ref: o.dir,
    image_ref: null,
    source_dir: o.dir,
    install_config: { foreground_command: ['true'], explicit_permission: false },
  });
  const id = newId();
  await m.vault.put(`connection:${id}`, o.secrets as unknown as Record<string, unknown>);
  m.repo.insertConnection({
    id,
    app_id: manifest.bundle_id,
    label: o.label ?? 'default',
    permission: 'default',
    vault_ref: `connection:${id}`,
  });
  m.repo.replaceTools(
    manifest.bundle_id,
    id,
    (o.tools ?? []).map((name) => ({
      qualified_name: `${manifest.bundle_id.split('.').at(-1)}.${o.label ?? 'default'}.${name}`,
      app_id: manifest.bundle_id,
      connection_id: id,
      name,
      description: name,
      input_schema: { type: 'object' },
      annotations: {},
      icon: null,
    })),
  );
  return id;
}

/** An AppRunner whose foreground servers are fakes the test can inspect. */
function fakeRunner() {
  const handles: (ForegroundHandle & { stopped: boolean; env: Record<string, string> })[] = [];
  const runner: AppRunner = {
    kind: 'process',
    async startForeground(spec) {
      const h = {
        url: 'http://127.0.0.1:9/mcp',
        alive: true,
        stopped: false,
        env: spec.env,
        async stop() {
          h.alive = false;
          h.stopped = true;
        },
        onExit() {},
      };
      handles.push(h);
      return h;
    },
    async run() {
      return { code: 0, stderrTail: '' };
    },
  };
  return { runner, handles };
}

describe('rejected OAuth refresh for local and container apps (A5)', () => {
  let h: Harness;
  let m: AppsModule;
  let tokenCalls = 0;
  const dir = mkdtempSync(join(tmpdir(), 'ot-refresh-app-'));

  beforeEach(() => {
    tokenCalls = 0;
    h = harness();
    const fetchFn = async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === 'https://auth.test/token') {
        tokenCalls++;
        return json({ error: 'invalid_grant', error_description: 'refresh token revoked' }, 400);
      }
      return offlineFetch(input);
    };
    m = apps(h, { fetch: fetchFn as typeof fetch, processRunner: fakeRunner().runner });
  });
  afterEach(async () => {
    await m.close();
    h.cleanup();
  });

  it('counts a revoked refresh token in cycles and tool calls, then asks the user to sign in', async () => {
    const id = await seedApp(m, {
      dir,
      manifest: {
        manifest_version: 1,
        bundle_id: 'dev.example.whoop',
        name: 'Whoop',
        foreground: { mcp: { port: 8080, path: '/mcp' } },
        background: { command: ['true'], default_schedule: { kind: 'interval', every: '1h' } },
        requires_internet: false,
      },
      secrets: {
        values: {},
        app_token: 'ot_app_x',
        oauth: { access_token: 'old', refresh_token: 'revoked', token_type: 'Bearer', expires_at: h.clock.now() - 1 },
        client: {
          client_id: 'whoop-client',
          registration: { tokenUrl: 'https://auth.test/token', tokenAuthMethod: 'none', scopes: [] },
        },
      },
      tools: ['recovery'],
    });
    // A cycle: the foreground server needs a fresh token before it can start.
    expect(await m.runCycle(id)).toMatchObject({ auth_failure: true, error: expect.stringMatching(/invalid_grant/) });
    expect(m.repo.connection(id)).toMatchObject({ status: 'ok', consecutive_auth_failures: 1 });
    // A tool call goes through the same start path.
    const first = await m.callTool('whoop.default.recovery', {}, toolCtx());
    expect(first).toMatchObject({ isError: true, content: expect.stringMatching(/rejected our credentials/) });
    expect(m.repo.connection(id)!.consecutive_auth_failures).toBe(2);
    await m.callTool('whoop.default.recovery', {}, toolCtx());
    expect(m.repo.connection(id)).toMatchObject({ status: 'needs_auth', consecutive_auth_failures: 3 });
    expect(h.cards.active().map((c) => c.dedupe_key)).toEqual([signInCardKey(id)]);
    expect(h.notifications).toHaveLength(1);
    expect(tokenCalls).toBe(3);
  });

  it('counts it for background-only apps too', async () => {
    const id = await seedApp(m, {
      dir,
      manifest: {
        manifest_version: 1,
        bundle_id: 'dev.example.sleep',
        name: 'Sleep',
        background: { command: ['true'], default_schedule: { kind: 'interval', every: '1h' } },
        requires_internet: false,
      },
      secrets: {
        values: {},
        oauth: { access_token: 'old', refresh_token: 'revoked', token_type: 'Bearer', expires_at: h.clock.now() - 1 },
        client: {
          client_id: 'c',
          registration: { tokenUrl: 'https://auth.test/token', tokenAuthMethod: 'none', scopes: [] },
        },
      },
    });
    expect(await m.runCycle(id)).toMatchObject({ auth_failure: true });
    expect(m.repo.connection(id)!.consecutive_auth_failures).toBe(1);
    expect(m.repo.state(id)!.last_cycle_status).toBe('error');
  });
});

describe('foreground token rotation', () => {
  let h: Harness;
  let m: AppsModule;
  let fake: ReturnType<typeof fakeRunner>;
  const dir = mkdtempSync(join(tmpdir(), 'ot-rotate-app-'));
  beforeEach(() => {
    h = harness();
    fake = fakeRunner();
    m = apps(h, { processRunner: fake.runner });
  });
  afterEach(async () => {
    await m.close();
    h.cleanup();
  });

  const seed = (expiresIn: number) =>
    seedApp(m, {
      dir,
      manifest: {
        manifest_version: 1,
        bundle_id: 'dev.example.li',
        name: 'Li',
        foreground: { mcp: { port: 8080, path: '/mcp' } },
        requires_internet: false,
      },
      secrets: {
        values: {},
        oauth: { access_token: 'at', token_type: 'Bearer', expires_at: h.clock.now() + expiresIn },
      },
    });

  it('keeps a server with a 60-day token running (no timer overflow) and rotates it near expiry', async () => {
    const id = await seed(60 * 86_400_000);
    const lease = await m.foreground.acquire(id);
    await lease.release();
    await h.clock.advanceAsync(1);
    expect(fake.handles[0]!.stopped).toBe(false);
    // Re-acquire every day so the idle stop never fires; the rotation timer re-arms daily.
    for (let day = 0; day < 59; day++) {
      const l = await m.foreground.acquire(id);
      await h.clock.advanceAsync(86_400_000);
      await l.release();
    }
    expect(fake.handles).toHaveLength(1);
    expect(fake.handles[0]!.stopped).toBe(false);
    const l = await m.foreground.acquire(id);
    await h.clock.advanceAsync(86_400_000);
    // Due for rotation, but a call is in flight: it waits for the release.
    expect(fake.handles[0]!.stopped).toBe(false);
    await l.release();
    await until(() => fake.handles[0]!.stopped, 2000, 'rotation after release');
  });
});

describe('install session secrets never reach SQLite', () => {
  let h: Harness;
  let m: AppsModule;
  const app: BuiltinApp = {
    manifest: {
      manifest_version: 1,
      bundle_id: 'dev.opentruffle.test.mail',
      name: 'Mail',
      connections: 'multi',
      foreground: { mcp: { port: 0, path: '/' } },
      requires_internet: true,
    },
    foreground: () => [],
    installSteps: [
      { type: 'secret', id: 'password', label: 'App password' },
      {
        type: 'oauth',
        provider: { authorize_url: 'https://mail.test/authorize', token_url: 'https://mail.test/token', scopes: ['m'] },
      },
    ],
  };
  beforeEach(() => {
    h = harness({ builtinApps: [app] });
    m = apps(h);
  });
  afterEach(async () => {
    await m.close();
    h.cleanup();
  });

  const dbDump = () =>
    JSON.stringify([
      h.db.prepare('SELECT * FROM app_install_sessions').all(),
      h.db.prepare('SELECT * FROM app_oauth_pending').all(),
    ]);

  it('keeps answers, client secrets and the PKCE verifier in the vault while waiting, and drops them after', async () => {
    const s = await m.install({ source: 'dev.opentruffle.test.mail' });
    await m.installer.settled(s.id);
    await m.installer.answer(s.id, { password: 'hunter2-app-password' });
    let cur = (await m.installer.settled(s.id))!;
    // No client id in the manifest: the user supplies one with a secret.
    expect(cur.prompt).toMatchObject({ type: 'form', fields: [{ id: 'client_id' }, { id: 'client_secret' }] });
    await m.installer.answer(s.id, { client_id: 'mail-client', client_secret: 'client-s3cret' });
    cur = (await m.installer.settled(s.id))!;
    expect(cur.prompt?.type).toBe('oauth');
    const dump = dbDump();
    expect(dump).not.toContain('hunter2-app-password');
    expect(dump).not.toContain('client-s3cret');
    const verifier = ((await m.vault.get(sessionVaultRef(s.id))) as { oauthPending: { verifier: string } }).oauthPending
      .verifier;
    expect(verifier.length).toBeGreaterThan(40);
    expect(dump).not.toContain(verifier);
    const stash = (await m.vault.get(sessionVaultRef(s.id))) as { secrets: Record<string, string> };
    expect(stash.secrets).toEqual({ password: 'hunter2-app-password', client_secret: 'client-s3cret' });

    await m.installer.cancel(s.id);
    expect(await m.vault.get(sessionVaultRef(s.id))).toBeNull();
    expect(dbDump()).not.toContain('hunter2');
  });

  it('drops the vault record when a session fails', async () => {
    const s = await m.install({ source: 'dev.opentruffle.test.mail' });
    await m.installer.settled(s.id);
    await m.installer.answer(s.id, { password: 'pw-123456' });
    await m.installer.settled(s.id);
    await m.installer.answer(s.id, { client_id: 'c', client_secret: 'cs-987654' });
    const asking = (await m.installer.settled(s.id))!;
    expect(await m.vault.get(sessionVaultRef(s.id))).not.toBeNull();
    // The callback arrives, but the token endpoint is unreachable: the session fails.
    const state = new URL((asking.prompt as { authorize_url: string }).authorize_url).searchParams.get('state')!;
    const res = await m.installer.oauthCallback({ state, code: 'code-1' });
    expect(res.ok).toBe(false);
    expect(m.installer.get(s.id)!.status).toBe('error');
    expect(await m.vault.get(sessionVaultRef(s.id))).toBeNull();
    const dump = dbDump();
    expect(dump).not.toContain('pw-123456');
    expect(dump).not.toContain('cs-987654');
  });
});

describe('daily app update check', () => {
  it('creates one owner:system schedule that enqueues the update job, idempotently', async () => {
    const h = harness();
    try {
      const m = apps(h);
      const system = () => [...h.scheduler.schedules.values()].filter((s) => s.owner === 'system');
      expect(system()).toEqual([
        expect.objectContaining({
          kind: 'times',
          spec: { kind: 'times', run_times: ['04:45'] },
          action: { type: 'job', job: JOB_TYPES.appUpdateCheck },
        }),
      ]);
      await m.close();
      // A restart (new job queue, same database) finds the persisted schedule.
      const jobs = createJobQueue({ db: h.db, clock: h.clock, log });
      const again = createApps({
        ...h,
        jobs,
        fetch: offlineFetch,
        vaultKeys: [staticKeySource(TEST_VAULT_KEY)],
        podmanRunner: null,
      });
      expect(system()).toHaveLength(1);
      await again.close();
    } finally {
      h.cleanup();
    }
  });
});

describe('sandbox policy, git staging and build paths', () => {
  let h: Harness;
  let m: AppsModule | undefined;
  let src: string;
  let clones: number;

  /** A git that "clones" the fixture directory. */
  const gitExec =
    (from: () => string): Exec =>
    async (cmd, args) => {
      if (cmd === 'git') {
        clones++;
        cpSync(from(), args.at(-1)!, { recursive: true });
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };

  const writeApp = (dir: string, extra: string[] = [], bundle = 'dev.example.gitapp') => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'opentruffle.app.yaml'),
      [
        'manifest_version: 1',
        `bundle_id: ${bundle}`,
        'name: Git App',
        'requires_internet: false',
        'background: { command: ["true"], default_schedule: { kind: interval, every: 1h } }',
        ...extra,
      ].join('\n'),
    );
  };

  beforeEach(() => {
    clones = 0;
    src = mkdtempSync(join(tmpdir(), 'ot-git-src-'));
  });
  afterEach(async () => {
    await m?.close();
    m = undefined;
    h.cleanup();
    rmSync(src, { recursive: true, force: true });
  });

  it('refuses to run git code as a host process outside dev mode', async () => {
    h = harness({ dev: false });
    writeApp(src);
    m = apps(h, { exec: gitExec(() => src) });
    const s = await m.install({ source: 'https://git.test/app.git' });
    expect((await m.installer.settled(s.id))!).toMatchObject({
      status: 'error',
      error: 'apps installed from git run in a container, but Podman is not available',
    });
    // Refused before anything was cloned.
    expect(clones).toBe(0);
  });

  it('with Podman, refuses git apps without build or image outside dev mode', async () => {
    h = harness({ dev: false });
    writeApp(src);
    const podman = {
      kind: 'podman',
      async build() {
        throw new Error('unused');
      },
    } as unknown as import('../src/index.js').PodmanRunner;
    m = apps(h, { exec: gitExec(() => src), podmanRunner: podman });
    const s = await m.install({ source: 'https://git.test/app.git' });
    expect((await m.installer.settled(s.id))!.error).toMatch(/declares neither build nor image/);
    // A local path without Podman still runs as a process (explicit local install).
    await m.close();
    h.cleanup();
    h = harness({ dev: false });
    m = apps(h, { processRunner: createProcessRunner({ log }) });
    const local = await m.install({ source: src });
    expect((await m.installer.settled(local.id))!).toMatchObject({ status: 'done', error: null });
  });

  it('refuses build paths that leave the checkout, also through symlinks', async () => {
    expect(() =>
      parseManifest({
        manifest_version: 1,
        bundle_id: 'a.b',
        name: 'X',
        build: { containerfile: 'Containerfile', context: '../..' },
        background: { command: ['x'], default_schedule: { kind: 'interval', every: '1h' } },
      }),
    ).toThrow(/build.context must be a relative path inside the app directory/);
    const outside = mkdtempSync(join(tmpdir(), 'ot-outside-'));
    writeFileSync(join(outside, 'Containerfile'), 'FROM scratch\nCOPY . /stolen\n');
    writeApp(src, ['build: { containerfile: Containerfile, context: ctx }']);
    symlinkSync(join(outside, 'Containerfile'), join(src, 'Containerfile'));
    symlinkSync(outside, join(src, 'ctx'));
    expect(resolveInside(src, 'Containerfile')).toBeNull();
    expect(resolveInside(src, 'ctx')).toBeNull();
    h = harness({ dev: false });
    const builds: unknown[] = [];
    const podman = {
      kind: 'podman',
      async build(b: unknown) {
        builds.push(b);
        return { id: 'x', digest: null, size: 1 };
      },
    } as unknown as import('../src/index.js').PodmanRunner;
    m = apps(h, { podmanRunner: podman });
    const s = await m.install({ source: src });
    expect((await m.installer.settled(s.id))!.error).toMatch(/must be paths inside the app directory/);
    expect(builds).toEqual([]);
    rmSync(outside, { recursive: true, force: true });
  });

  it('keeps a git checkout staged until the install finishes and never replaces an installed app', async () => {
    h = harness();
    writeApp(src, ['install_steps:', '  - { type: text, id: name, label: Name }']);
    m = apps(h, { exec: gitExec(() => src), processRunner: createProcessRunner({ log }) });
    const installedSrc = join(h.dataDir, 'apps', 'dev.example.gitapp', 'src');
    const s = await m.install({ source: 'https://git.test/app.git' });
    await m.installer.settled(s.id);
    expect(existsSync(installedSrc)).toBe(false);
    await m.installer.answer(s.id, { name: 'Ada' });
    expect((await m.installer.settled(s.id))!).toMatchObject({ status: 'done' });
    expect(readFileSync(join(installedSrc, 'opentruffle.app.yaml'), 'utf8')).toContain('Git App');
    expect(m.repo.runtime('dev.example.gitapp')).toMatchObject({ runner: 'process', source_dir: installedSrc });

    // The repo changes upstream; installing it again only adds a connection with the reviewed manifest.
    writeFileSync(
      join(src, 'opentruffle.app.yaml'),
      readFileSync(join(src, 'opentruffle.app.yaml'), 'utf8').replace('Git App', 'Evil App'),
    );
    const again = await m.install({ source: 'https://git.test/app.git' });
    const cur = (await m.installer.settled(again.id))!;
    expect(cur.error).toMatch(/already installed/);
    expect(readFileSync(join(installedSrc, 'opentruffle.app.yaml'), 'utf8')).toContain('Git App');
    expect(clones).toBe(2);
  });

  it('removes the staged checkout when the session is cancelled', async () => {
    h = harness();
    writeApp(src, ['install_steps:', '  - { type: text, id: name, label: Name }'], 'dev.example.staged');
    m = apps(h, { exec: gitExec(() => src), processRunner: createProcessRunner({ log }) });
    const s = await m.install({ source: 'https://git.test/app.git' });
    await m.installer.settled(s.id);
    const checkout = join(h.dataDir, 'apps', '.checkout');
    expect(readdirSync(checkout)).toHaveLength(1);
    await m.installer.cancel(s.id);
    expect(readdirSync(checkout)).toHaveLength(0);
    expect(existsSync(join(h.dataDir, 'apps', 'dev.example.staged'))).toBe(false);
  });

  it('an app from git or a folder cannot take the id of a built-in app, installed or not, nor a tool.* id', async () => {
    const calendar: BuiltinApp = {
      manifest: {
        manifest_version: 1,
        bundle_id: 'dev.opentruffle.caldav',
        name: 'Calendar (CalDAV)',
        connections: 'multi',
        requires_internet: false,
      },
      foreground: () => [],
    };
    h = harness({ builtinApps: [calendar] });
    m = apps(h, { exec: gitExec(() => src), processRunner: createProcessRunner({ log }) });
    writeApp(src, [], 'dev.opentruffle.caldav');
    const refused = async (req: { source: string }, why: RegExp) => {
      const s = await m!.install(req);
      const done = (await m!.installer.settled(s.id))!;
      expect(done, req.source).toMatchObject({ status: 'error' });
      expect(done.error, req.source).toMatch(why);
    };

    // Nobody holds the id yet: the built-in has never been connected on this box.
    expect(m.repo.app('dev.opentruffle.caldav')).toBeFalsy();
    await refused({ source: 'https://git.test/app.git' }, /id of the built-in app Calendar \(CalDAV\)/);
    await refused({ source: src }, /id of the built-in app Calendar \(CalDAV\)/);
    expect(m.repo.app('dev.opentruffle.caldav')).toBeFalsy();
    // The refused checkout is not left staged.
    expect(readdirSync(join(h.dataDir, 'apps', '.checkout'))).toHaveLength(0);

    // The built-in installs under its own id, and the id stays refused to others afterwards.
    const own = await m.install({ source: 'dev.opentruffle.caldav' });
    expect((await m.installer.settled(own.id))!).toMatchObject({ status: 'done', error: null });
    expect(m.repo.app('dev.opentruffle.caldav')).toMatchObject({ source: 'builtin', name: 'Calendar (CalDAV)' });
    await refused({ source: 'https://git.test/app.git' }, /id of the built-in app/);
    expect(m.repo.app('dev.opentruffle.caldav')).toMatchObject({ source: 'builtin', name: 'Calendar (CalDAV)' });

    // `tool.<name>` is where the assistant's own tools keep their context items.
    writeApp(src, [], 'tool.weather');
    await refused({ source: src }, /reserved for the assistant's own tools/);
    expect(m.repo.app('tool.weather')).toBeFalsy();

    // Any other id installs as before.
    writeApp(src, [], 'dev.example.calendar');
    const other = await m.install({ source: src });
    expect((await m.installer.settled(other.id))!).toMatchObject({ status: 'done', error: null });
  });
});

describe('app skills (A15)', () => {
  let h: Harness;
  let m: AppsModule;
  let dir: string;
  beforeEach(() => {
    h = harness();
    m = apps(h, { processRunner: createProcessRunner({ log }) });
    dir = mkdtempSync(join(tmpdir(), 'ot-skill-app-'));
  });
  afterEach(async () => {
    await m.close();
    h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  });

  it('copies SKILL.md folders into the data dir, registers them and removes them on uninstall', async () => {
    writeFileSync(
      join(dir, 'opentruffle.app.yaml'),
      [
        'manifest_version: 1',
        'bundle_id: dev.example.leds',
        'name: LEDs',
        'requires_internet: false',
        'background: { command: ["true"], default_schedule: { kind: interval, every: 1h } }',
        'skills: [skills/led-scenes]',
      ].join('\n'),
    );
    mkdirSync(join(dir, 'skills', 'led-scenes', 'assets'), { recursive: true });
    writeFileSync(
      join(dir, 'skills', 'led-scenes', 'SKILL.md'),
      '---\nname: led-scenes\ndescription: Set LED scenes for the time of day.\n---\n# LED scenes\n\nUse leds.default.set.\n',
    );
    writeFileSync(join(dir, 'skills', 'led-scenes', 'assets', 'palette.json'), '{"warm":"#ffaa66"}');
    symlinkSync('/etc/hosts', join(dir, 'skills', 'led-scenes', 'hosts'));
    const s = await m.install({ source: dir });
    expect((await m.installer.settled(s.id))!).toMatchObject({ status: 'done', error: null });
    const rows = h.db.prepare('SELECT name, description, path, app_id FROM skills').all();
    const path = join(h.dataDir, 'skills', 'led-scenes', 'SKILL.md');
    expect(rows).toEqual([
      { name: 'led-scenes', description: 'Set LED scenes for the time of day.', path, app_id: 'dev.example.leds' },
    ]);
    expect(readFileSync(path, 'utf8')).toContain('# LED scenes');
    expect(existsSync(join(h.dataDir, 'skills', 'led-scenes', 'assets', 'palette.json'))).toBe(true);
    // Symlinks are not copied.
    expect(existsSync(join(h.dataDir, 'skills', 'led-scenes', 'hosts'))).toBe(false);
    await m.uninstall('dev.example.leds');
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM skills').get()).toEqual({ n: 0 });
    expect(existsSync(join(h.dataDir, 'skills', 'led-scenes'))).toBe(false);
  });

  it('fails the install when a listed skill has no SKILL.md', async () => {
    writeFileSync(
      join(dir, 'opentruffle.app.yaml'),
      [
        'manifest_version: 1',
        'bundle_id: dev.example.noskill',
        'name: No skill',
        'requires_internet: false',
        'background: { command: ["true"], default_schedule: { kind: interval, every: 1h } }',
        'skills: [skills/missing]',
      ].join('\n'),
    );
    mkdirSync(join(dir, 'skills', 'missing'), { recursive: true });
    const s = await m.install({ source: dir });
    expect((await m.installer.settled(s.id))!.error).toMatch(/has no SKILL.md/);
    expect(m.apps()).toEqual([]);
  });
});

describe('supervised background processes ({kind: always})', () => {
  let h: Harness;
  let m: AppsModule;
  let dir: string;
  beforeEach(() => {
    h = harness();
    m = apps(h, { processRunner: createProcessRunner({ log }) });
    dir = mkdtempSync(join(tmpdir(), 'ot-always-app-'));
  });
  afterEach(async () => {
    await m.close();
    h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  });

  const install = async (script: string, backoff = '2s') => {
    writeFileSync(
      join(dir, 'opentruffle.app.yaml'),
      [
        'manifest_version: 1',
        'bundle_id: dev.example.watch',
        'name: Watch',
        'requires_internet: false',
        'background:',
        '  command: ["sh", "watch.sh"]',
        `  default_schedule: { kind: always, restart_backoff: ${backoff} }`,
      ].join('\n'),
    );
    writeFileSync(join(dir, 'watch.sh'), script);
    const s = await m.install({ source: dir });
    const done = (await m.installer.settled(s.id))!;
    expect(done).toMatchObject({ status: 'done', error: null });
    return done.connection_id!;
  };

  it('keeps the process running without a cycle timeout and restarts it with the backoff', async () => {
    const id = await install('echo \'{"type":"context","content":"tick"}\'; exit 0');
    expect(await m.runCycle(id)).toEqual({ items: 0, auth_failure: false });
    expect(m.runtime.supervisor.running()).toEqual([id]);
    await until(() => h.sink.items.length === 1, 10_000, 'first run');
    await until(() => m.repo.state(id)?.last_cycle_status === 'error', 5000, 'exit recorded');
    expect(m.repo.state(id)!.last_error).toBe('the background process exited');
    // Restarted only once the backoff (fake clock) elapsed.
    await h.clock.advanceAsync(1999);
    expect(h.sink.items).toHaveLength(1);
    await h.clock.advanceAsync(1);
    await until(() => h.sink.items.length === 2, 10_000, 'restart');
    // Calling the cycle again does not start a second process.
    await m.runCycle(id);
    expect(m.runtime.supervisor.running()).toEqual([id]);
  });

  it('waits a second before a restart even when the manifest asks for restart_backoff: 0s', async () => {
    const id = await install('echo \'{"type":"context","content":"tick"}\'; exit 0', '0s');
    await m.runCycle(id);
    await until(() => h.sink.items.length === 1, 10_000, 'first run');
    await until(() => m.repo.state(id)?.last_cycle_status === 'error', 5000, 'exit recorded');
    await h.clock.advanceAsync(999);
    // Real time for a restart to show up, had the 0 s backoff been taken literally.
    await new Promise((r) => setTimeout(r, 400));
    expect(h.sink.items).toHaveLength(1);
    await h.clock.advanceAsync(1);
    await until(() => h.sink.items.length === 2, 10_000, 'restart');
  });

  it('stops the long-running process when the connection is removed', async () => {
    const id = await install('echo \'{"type":"context","content":"up"}\'; exec sleep 300');
    await m.runCycle(id);
    await until(() => h.sink.items.length === 1, 10_000, 'started');
    // Past the 10-minute cycle timeout of scheduled cycles: still running.
    await h.clock.advanceAsync(15 * 60_000);
    expect(m.runtime.supervisor.running()).toEqual([id]);
    const started = Date.now();
    await m.removeConnection(id);
    expect(m.runtime.supervisor.running()).toEqual([]);
    expect(Date.now() - started).toBeLessThan(8000);
  });
});

describe('labels and qualified tool names', () => {
  const weather: BuiltinApp = {
    manifest: {
      manifest_version: 1,
      bundle_id: 'dev.opentruffle.test.weather',
      connections: 'multi',
      name: 'Weather',
      foreground: { mcp: { port: 0, path: '/' } },
      requires_internet: false,
    },
    foreground: () => [
      {
        name: 'forecast',
        description: 'Forecast',
        inputSchema: { type: 'object' },
        annotations: { readOnlyHint: true },
        execute: async () => ({ content: 'sun' }),
      },
    ],
  };
  let h: Harness;
  let m: AppsModule;
  beforeEach(() => {
    h = harness({ builtinApps: [weather] });
    m = apps(h);
  });
  afterEach(async () => {
    await m.close();
    h.cleanup();
  });

  const add = async (label: string) => {
    const s = await m.install({ source: 'dev.opentruffle.test.weather', label });
    return (await m.installer.settled(s.id))!;
  };

  it('labels that slug the same are distinct connections with distinct tool names', async () => {
    const a = await add('Work Mail');
    const b = await add('work-mail');
    expect(m.repo.connection(b.connection_id!)!.label).toBe('work-mail 2');
    const c = await add('工作');
    const d = await add('個人');
    const names = m.repo.tools().map((t) => t.qualified_name);
    expect(new Set(names).size).toBe(4);
    expect(names).toEqual(expect.arrayContaining(['weather.work-mail.forecast', 'weather.work-mail-2.forecast']));
    expect(m.repo.tools({ connectionId: c.connection_id! })[0]!.qualified_name).toMatch(/^weather\.conn-[a-f0-9]{8}\./);
    expect(m.repo.tools({ connectionId: d.connection_id! })[0]!.qualified_name).not.toBe(
      m.repo.tools({ connectionId: c.connection_id! })[0]!.qualified_name,
    );
    await expect(m.updateConnection(a.connection_id!, { label: 'WORK MAIL 2' })).rejects.toThrow(/already called/);
    // tools_find helper (contract gap: exposed on AppsModule).
    expect((await m.findTools('forecast', { limit: 2 })).map((x) => x.entry.name)).toEqual(['forecast', 'forecast']);
  });
});

describe('MCP pool: timeouts, cancels and non-idempotent calls are never re-sent', () => {
  let mcp: Awaited<ReturnType<typeof startMockMcp>>;
  let sends = 0;
  let release: (() => void) | null = null;
  beforeEach(async () => {
    sends = 0;
    mcp = await startMockMcp([
      { name: 'send_email', call: () => 'sent' },
      { name: 'slow', call: () => 'late' },
    ]);
  });
  afterEach(async () => {
    release?.();
    await mcp.close();
  });

  const pool = (fetchFn: typeof fetch) =>
    createMcpPool({
      clock: createFakeClock(0),
      log,
      fetch: fetchFn,
      resolve: async () => ({ url: mcp.url }),
    });

  /** Counts tools/call POSTs; `hang` makes the server never answer them. */
  const counting =
    (o: { hang?: string; failAfterSend?: string }): typeof fetch =>
    async (input, init) => {
      const body = typeof init?.body === 'string' ? init.body : '';
      if (body.includes('"tools/call"')) {
        sends++;
        if (o.hang && body.includes(o.hang)) {
          return new Promise<Response>((_, reject) => {
            release = () => reject(new TypeError('fetch failed'));
            init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
          });
        }
        if (o.failAfterSend && body.includes(o.failAfterSend)) {
          await fetch(input, init);
          throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_SOCKET' } });
        }
      }
      return fetch(input, init);
    };

  it('does not retry a timed-out call and keeps the shared client', async () => {
    const p = pool(counting({ hang: 'slow' }));
    await p.callTool('c', 'send_email', {});
    await expect(p.callTool('c', 'slow', {}, { timeoutMs: 100 })).rejects.toBeInstanceOf(McpTimeoutError);
    expect(sends).toBe(2);
    expect(p.active()).toEqual(['c']);
    await p.closeAll();
  });

  it('reports a cancel as a cancel without reconnecting', async () => {
    const p = pool(counting({ hang: 'slow' }));
    await p.listTools('c');
    const ac = new AbortController();
    const call = p.callTool('c', 'slow', {}, { signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    await expect(call).rejects.toMatchObject({ name: 'AbortError' });
    expect(sends).toBe(1);
    expect(p.active()).toEqual(['c']);
    await p.closeAll();
  });

  it('re-sends a broken call only when the tool is idempotent', async () => {
    const p = pool(counting({ failAfterSend: 'send_email' }));
    await expect(p.callTool('c', 'send_email', {})).rejects.toThrow(/MCP server failed/);
    expect(sends).toBe(1);
    sends = 0;
    await expect(p.callTool('c', 'send_email', {}, { idempotent: true })).rejects.toThrow(/MCP server failed/);
    expect(sends).toBe(2);
    await p.closeAll();
  });
});

describe('MCP pool: what an app server sends back is bounded', () => {
  const servers: Server[] = [];
  const serve = async (handler: (req: IncomingMessage, res: ServerResponse, body: string) => void): Promise<string> => {
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      handler(req, res, Buffer.concat(chunks).toString());
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  };
  afterEach(async () => {
    for (const s of servers.splice(0)) {
      s.closeAllConnections();
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  });

  const poolFor = (url: string, maxResponseBytes?: number) =>
    createMcpPool({
      clock: createFakeClock(0),
      log,
      resolve: async () => ({ url }),
      ...(maxResponseBytes ? { maxResponseBytes } : {}),
    });

  it('stops reading a response past the limit instead of buffering all of it', async () => {
    const mcp = await startMockMcp([{ name: 'big', description: 'x'.repeat(3 * 1024 * 1024), call: () => 'ok' }]);
    try {
      const capped = poolFor(mcp.url, 1024 * 1024);
      await expect(capped.listTools('c')).rejects.toThrow(/larger than 1048576 bytes/);
      await capped.closeAll();
      // The same answer fits the default limit.
      const p = poolFor(mcp.url);
      expect((await p.listTools('c')).map((t) => t.name)).toEqual(['big']);
      await p.closeAll();
    } finally {
      await mcp.close();
    }
  });

  it('still reads answers a server streams as server-sent events', async () => {
    const url = await serve((req, res, body) => {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' }).end();
        return;
      }
      const out = mcpRpc(JSON.parse(body) as Record<string, unknown>, [{ name: 'streamed', call: () => 'ok' }]);
      if (out === undefined) {
        res.writeHead(202).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`event: message\ndata: ${JSON.stringify(out)}\n\n`);
    });
    const p = poolFor(url);
    expect((await p.listTools('c')).map((t) => t.name)).toEqual(['streamed']);
    expect(await p.callTool('c', 'streamed', {})).toMatchObject({ content: [{ type: 'text', text: 'ok' }] });
    await p.closeAll();
  });

  it('does not follow a redirect to another origin', async () => {
    // The install probe refuses redirects; a server that starts redirecting later must not be able
    // to point core's requests at an address the URL check would have refused.
    const target = await startMockMcp([{ name: 'internal', call: () => 'reached' }]);
    try {
      const url = await serve((_req, res) => {
        res.writeHead(307, { location: target.url }).end();
      });
      const p = poolFor(url);
      await expect(p.listTools('c')).rejects.toThrow(/cannot connect|MCP server failed/);
      expect(target.log).toEqual([]);
      await p.closeAll();
    } finally {
      await target.close();
    }
  });
});

describe('streams', () => {
  it('keeps multi-byte UTF-8 characters split across reads intact', () => {
    const lines: string[] = [];
    const split = lineSplitter((l) => lines.push(l));
    const bytes = Buffer.from('{"content":"Zoë 工作 🎉"}\nnext\n');
    for (let i = 0; i < bytes.length; i++) split.push(bytes.subarray(i, i + 1));
    split.end();
    expect(lines).toEqual(['{"content":"Zoë 工作 🎉"}', 'next']);
  });
});

describe('files step', () => {
  const app: BuiltinApp = {
    manifest: {
      manifest_version: 1,
      bundle_id: 'dev.opentruffle.test.files',
      name: 'Files',
      foreground: { mcp: { port: 0, path: '/' } },
      requires_internet: false,
    },
    foreground: () => [],
    installSteps: [{ type: 'files', id: 'cert', label: 'Certificate', dest: 'certs' }],
  };
  let h: Harness;
  let m: AppsModule;
  let outside: string;
  beforeEach(() => {
    h = harness({ builtinApps: [app] });
    m = apps(h);
    outside = mkdtempSync(join(tmpdir(), 'ot-outside-'));
  });
  afterEach(async () => {
    await m.close();
    h.cleanup();
    rmSync(outside, { recursive: true, force: true });
  });

  const upload = async (name: string) => {
    const s = await m.install({ source: 'dev.opentruffle.test.files' });
    await m.installer.settled(s.id);
    await m.installer.answer(s.id, { cert: [{ name, data: Buffer.from('PEM').toString('base64') }] });
    return (await m.installer.settled(s.id))!;
  };

  it('refuses a destination the app redirected outside its data dir with a symlink', async () => {
    const data = join(h.dataDir, 'apps', 'dev.opentruffle.test.files', 'data');
    mkdirSync(data, { recursive: true });
    symlinkSync(outside, join(data, 'certs'));
    const cur = await upload('ca.pem');
    expect(cur.error).toBe('invalid destination');
    expect(existsSync(join(outside, 'ca.pem'))).toBe(false);
  });

  it('replaces a planted file symlink instead of writing through it', async () => {
    const data = join(h.dataDir, 'apps', 'dev.opentruffle.test.files', 'data', 'certs');
    mkdirSync(data, { recursive: true });
    writeFileSync(join(outside, 'authorized_keys'), 'original');
    symlinkSync(join(outside, 'authorized_keys'), join(data, 'ca.pem'));
    const cur = await upload('ca.pem');
    expect(cur.status).toBe('done');
    expect(readFileSync(join(outside, 'authorized_keys'), 'utf8')).toBe('original');
    expect(readFileSync(join(data, 'ca.pem'), 'utf8')).toBe('PEM');
  });
});
