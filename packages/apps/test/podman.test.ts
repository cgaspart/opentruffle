import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type AppsModule,
  createPodmanRunner,
  type Exec,
  type ExecOptions,
  type ExecResult,
  encodeSingleFileTar,
  RunnerError,
} from '../src/index.js';
import { apps, type Harness, harness, toolCtx, until } from './helpers.js';
import { startMockMcp } from './mock-servers.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const DIGEST2 = `sha256:${'c'.repeat(64)}`;

interface Call {
  args: string[];
  o: ExecOptions;
}

/** A scripted podman CLI. `handler` returns null to fall back to the defaults below. */
function fakePodman(handler: (args: string[], o: ExecOptions) => Partial<ExecResult> | null = () => null) {
  const calls: Call[] = [];
  const containers = new Map<string, { running: boolean }>();
  const exec: Exec = async (cmd, all, o = {}) => {
    expect(cmd).toBe('podman');
    const args = [...all];
    calls.push({ args, o });
    const custom = handler(args, o);
    const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '', ...custom });
    if (custom) return ok();
    const rest = args[0] === '--url' ? args.slice(2) : args;
    const [verb] = rest;
    if (verb === 'run' && rest.includes('-d')) {
      containers.set(rest[rest.indexOf('--name') + 1]!, { running: true });
      return ok('c0ffee\n');
    }
    if (verb === 'port') return ok('127.0.0.1:40123\n');
    if (verb === 'inspect' && rest[2]?.includes('.State.Running')) {
      return ok(String(containers.get(rest[3]!)?.running ?? false));
    }
    if (verb === 'rm') {
      for (const n of rest.slice(1).filter((a) => !a.startsWith('-') && !/^\d+$/.test(a))) containers.delete(n);
      return ok();
    }
    return ok();
  };
  return { exec, calls, containers };
}

describe('PodmanRunner', () => {
  it('runs a foreground container with the sandbox flags and secrets only in the client environment', async () => {
    const p = fakePodman((args) => (args.includes('port') ? { stdout: '127.0.0.1:41234\n' } : null));
    const waited: string[] = [];
    const runner = createPodmanRunner({
      socket: '/run/user/1000/podman/podman.sock',
      exec: p.exec,
      waitReady: async (url) => {
        waited.push(url);
      },
    });
    const h = await runner.startForeground({
      appId: 'dev.example.notes',
      connectionId: '01JCONN',
      image: `ghcr.io/example/notes@${DIGEST}`,
      env: { OT_APP_TOKEN: 'ot_app_secret', OT_SECRET_API_KEY: 'k-123' },
      dataDir: '/tmp/ot-podman-test/data',
      port: 8080,
      path: '/mcp',
    });
    // Rootless Podman: the MCP port is published on loopback only and read back with `podman port`.
    expect(h.url).toBe('http://127.0.0.1:41234/mcp');
    expect(waited).toEqual(['http://127.0.0.1:41234/mcp']);
    expect(p.calls.find((c) => c.args.includes('port'))!.args.slice(-2)).toEqual([
      expect.stringMatching(/^ot-app-dev\.example\.notes-/),
      '8080/tcp',
    ]);
    const run = p.calls[0]!;
    expect(run.args.slice(0, 2)).toEqual(['--url', 'unix:///run/user/1000/podman/podman.sock']);
    expect(run.args).toEqual(
      expect.arrayContaining([
        'run',
        '-d',
        '--replace',
        '--read-only',
        '--cap-drop',
        'all',
        'no-new-privileges',
        'keep-id',
        '/tmp/ot-podman-test/data:/data:Z',
        'dev.opentruffle.app=dev.example.notes',
      ]),
    );
    const flag = (f: string) => run.args[run.args.indexOf(f) + 1];
    expect(flag('--network')).toBe('ot-apps');
    expect(flag('--publish')).toBe('127.0.0.1::8080');
    expect(flag('--memory')).toBe('512m');
    expect(flag('--pids-limit')).toBe('256');
    expect(run.args.at(-1)).toBe(`ghcr.io/example/notes@${DIGEST}`);
    // Values never appear in argv; podman reads them from its own environment.
    expect(run.args.join(' ')).not.toContain('ot_app_secret');
    expect(run.args.join(' ')).not.toContain('k-123');
    expect(run.args).toEqual(expect.arrayContaining(['-e', 'OT_APP_TOKEN', '-e', 'OT_SECRET_API_KEY']));
    expect(run.o.env).toMatchObject({
      OT_APP_TOKEN: 'ot_app_secret',
      OT_SECRET_API_KEY: 'k-123',
      OT_DATA_DIR: '/data',
      OT_MCP_PORT: '8080',
      OT_MCP_HOST: '0.0.0.0',
    });
    await h.stop();
    expect(p.calls.at(-1)!.args).toEqual(expect.arrayContaining(['rm', '--force']));
    expect(h.alive).toBe(false);
  });

  it('notices a container that exits on its own', async () => {
    const p = fakePodman((args) => {
      if (args.includes('{{.State.ExitCode}}')) return { stdout: '137' };
      if (args[0] === 'logs') return { stdout: 'Killed (OOM)' };
      return null;
    });
    const runner = createPodmanRunner({ exec: p.exec, waitReady: async () => undefined, monitorIntervalMs: 20 });
    const h = await runner.startForeground({
      appId: 'a.b',
      connectionId: 'c',
      image: 'x/y:1',
      env: {},
      dataDir: '/tmp/ot-podman-test/d2',
      port: 1,
      path: '/mcp',
    });
    const exits: unknown[] = [];
    h.onExit((i) => exits.push(i));
    p.containers.clear();
    await until(() => exits.length > 0, 5000, 'exit callback');
    expect(exits).toEqual([{ code: 137, stderrTail: 'Killed (OOM)' }]);
    expect(h.alive).toBe(false);
  });

  it('tears down a container that never becomes ready and includes its logs', async () => {
    const p = fakePodman((args) => {
      if (args[0] === 'logs') return { stdout: 'ModuleNotFoundError: no module named app' };
      return null;
    });
    const runner = createPodmanRunner({
      exec: p.exec,
      waitReady: async () => {
        throw new RunnerError('the app did not listen on 127.0.0.1:40123 in time');
      },
    });
    await expect(
      runner.startForeground({
        appId: 'a.b',
        connectionId: 'c',
        image: 'x/y:1',
        env: {},
        dataDir: '/tmp/ot-podman-test/d3',
        port: 8080,
        path: '/mcp',
      }),
    ).rejects.toThrow(/did not listen[\s\S]*ModuleNotFoundError/);
    expect(p.calls.some((c) => c.args[0] === 'rm')).toBe(true);
  });

  it('streams a background run and kills it on abort', async () => {
    const p = fakePodman((args, o) => {
      if (args[0] === 'run' && args.includes('--rm')) {
        o.onStdoutLine?.('{"type":"context","content":"hi"}');
        o.onStderrLine?.('warming up');
        return { code: 0 };
      }
      return null;
    });
    const runner = createPodmanRunner({ exec: p.exec });
    const lines: string[] = [];
    const out = await runner.run(
      {
        appId: 'a.b',
        connectionId: 'c',
        image: 'x/y:1',
        command: ['python3', '-m', 'app', 'cycle'],
        env: {},
        dataDir: '/tmp/ot-podman-test/d4',
      },
      { onStdoutLine: (l) => void lines.push(l) },
    );
    expect(out).toEqual({ code: 0, stderrTail: 'warming up\n' });
    expect(lines).toEqual(['{"type":"context","content":"hi"}']);
    expect(p.calls[0]!.args.slice(-5)).toEqual(['x/y:1', 'python3', '-m', 'app', 'cycle']);
    expect(p.calls[0]!.o.discardStdout).toBe(true);

    const killed = fakePodman((args) => (args[0] === 'run' ? { code: 143, killed: 'abort' } : null));
    const r = await createPodmanRunner({ exec: killed.exec }).run(
      {
        appId: 'a.b',
        connectionId: null,
        image: 'x/y:1',
        command: ['sleep', '9'],
        env: {},
        dataDir: '/tmp/ot-podman-test/d5',
      },
      { onStdoutLine: () => undefined },
    );
    expect(r.killed).toBe('abort');
    expect(killed.calls.at(-1)!.args).toEqual(expect.arrayContaining(['rm', '--force']));
  });

  it('pulls, reports the digest and refuses images over 200 MiB', async () => {
    let size = 50 * 1024 * 1024;
    const p = fakePodman((args) =>
      args[0] === 'image' ? { stdout: JSON.stringify([{ Id: 'img1', Digest: DIGEST, Size: size }]) } : null,
    );
    const runner = createPodmanRunner({ exec: p.exec });
    expect(await runner.pull('ghcr.io/example/notes:1')).toEqual({ id: 'img1', digest: DIGEST, size });
    size = 300 * 1024 * 1024;
    await expect(runner.pull('ghcr.io/example/huge:1')).rejects.toThrow(/300 MiB; apps are limited to 200 MiB/);
    expect(p.calls.at(-1)!.args).toEqual(['rmi', '--force', 'ghcr.io/example/huge:1']);
    const failing = fakePodman((args) => (args[0] === 'pull' ? { code: 125, stderr: 'manifest unknown' } : null));
    await expect(createPodmanRunner({ exec: failing.exec }).pull('x/y:404')).rejects.toThrow(
      'podman pull failed (125): manifest unknown',
    );
  });

  it('removes every container labelled for an app', async () => {
    const p = fakePodman((args) => (args[0] === 'ps' ? { stdout: 'ot-app-a-1\not-app-a-2\n' } : null));
    await createPodmanRunner({ exec: p.exec }).removeAppContainers('a.b');
    expect(p.calls.map((c) => c.args)).toEqual([
      ['ps', '-a', '--filter', 'label=dev.opentruffle.app=a.b', '--format', '{{.Names}}'],
      ['rm', '--force', '--time', '5', 'ot-app-a-1', 'ot-app-a-2'],
    ]);
  });
});

describe('installing an OCI image with Podman', () => {
  let h: Harness;
  let m: AppsModule;
  let mcp: Awaited<ReturnType<typeof startMockMcp>>;
  let p: ReturnType<typeof fakePodman>;
  let digest = DIGEST;

  beforeEach(async () => {
    digest = DIGEST;
    h = harness();
    mcp = await startMockMcp([
      { name: 'list', description: 'List notes', annotations: { readOnlyHint: true }, call: () => 'two notes' },
    ]);
    const port = new URL(mcp.url).port;
    const manifest = [
      'manifest_version: 1',
      'bundle_id: dev.example.notes',
      'name: Notes',
      'version: 1.2.0',
      `foreground: { mcp: { port: ${port}, path: /mcp } }`,
      'background: { command: ["notes", "cycle"], default_schedule: { kind: interval, every: 1h } }',
      'requires_internet: false',
    ].join('\n');
    p = fakePodman((args, o) => {
      if (args[0] === 'image') return { stdout: JSON.stringify([{ Id: 'img', Digest: digest, Size: 1000 }]) };
      if (args[0] === 'cp' && args[1]?.endsWith(':/opentruffle.app.yaml') && args[2] === '-') {
        return { stdoutBuffer: encodeSingleFileTar('opentruffle.app.yaml', manifest) };
      }
      if (args[0] === 'port') return { stdout: `127.0.0.1:${port}\n` };
      if (args[0] === 'run' && args.includes('--rm')) {
        o.onStdoutLine?.(JSON.stringify({ type: 'context', content: `from ${o.env?.OT_CORE_URL}` }));
        return { code: 0 };
      }
      return null;
    });
    m = apps(h, { podmanRunner: createPodmanRunner({ exec: p.exec, log: h.log, startTimeoutMs: 500 }) });
  });
  afterEach(async () => {
    await m.close();
    await mcp.close();
    h.cleanup();
  });

  it('pins the image digest, runs the server in a container and calls it with the app token', async () => {
    const s = await m.install({ source: 'ghcr.io/example/notes:1.2.0' });
    const done = (await m.installer.settled(s.id))!;
    expect(done).toMatchObject({ status: 'done', error: null });
    const id = done.connection_id!;
    const app = m.repo.app('dev.example.notes')!;
    expect(app).toMatchObject({ source: 'container', image_digest: DIGEST });
    expect(app.manifest.image).toBe(`ghcr.io/example/notes@${DIGEST}`);
    expect(m.repo.runtime(app.id)).toMatchObject({ runner: 'podman', image_ref: `ghcr.io/example/notes@${DIGEST}` });

    const tool = m.repo.tools({ connectionId: id })[0]!;
    expect(tool.qualified_name).toBe('notes.default.list');
    expect(await m.callTool(tool.qualified_name, {}, toolCtx())).toEqual({ content: 'two notes' });
    const { app_token } = (await m.vault.get(`connection:${id}`)) as { app_token: string };
    expect(mcp.log.every((l) => l.authorization === `Bearer ${app_token}`)).toBe(true);

    // Containers reach core through the mounted Unix domain socket, never host.containers.internal.
    expect(await m.runCycle(id)).toEqual({ items: 1, auth_failure: false });
    expect(h.sink.items[0]!.content).toBe('from unix:///run/opentruffle/context.sock');

    // Uninstall stops the server, removes leftover containers and the image.
    expect(await m.uninstall(app.id)).toBe(true);
    expect(p.calls.slice(-3).map((c) => c.args.slice(0, 2).join(' '))).toEqual(['rm --force', 'ps -a', 'rmi --force']);
    expect(p.calls.at(-1)!.args).toEqual(['rmi', '--force', `ghcr.io/example/notes@${DIGEST}`]);
    expect(m.apps()).toEqual([]);
  });

  it('follows the installed tag: a new digest restarts servers, re-indexes and posts an update card', async () => {
    const s = await m.install({ source: 'ghcr.io/example/notes:1.2.0' });
    const id = (await m.installer.settled(s.id))!.connection_id!;
    await m.callTool('notes.default.list', {}, toolCtx());
    expect(m.foreground.running()).toEqual([id]);
    expect(await m.updater.check()).toEqual([]);

    digest = DIGEST2;
    expect(await m.updater.check({ apply: false })).toEqual([
      { app_id: 'dev.example.notes', from: DIGEST, to: DIGEST2, version: '1.2.0' },
    ]);
    expect(m.repo.app('dev.example.notes')!.image_digest).toBe(DIGEST);
    const applied = await m.updater.check();
    expect(applied).toEqual([{ app_id: 'dev.example.notes', from: DIGEST, to: DIGEST2, version: '1.2.0' }]);
    expect(m.repo.app('dev.example.notes')).toMatchObject({ image_digest: DIGEST2 });
    expect(m.repo.runtime('dev.example.notes')).toMatchObject({ image_ref: `ghcr.io/example/notes@${DIGEST2}` });
    // The old container was replaced: re-indexing started the new image.
    const runs = p.calls.filter((c) => c.args[0] === 'run' && c.args.includes('-d'));
    expect(runs.at(-1)!.args.at(-1)).toBe(`ghcr.io/example/notes@${DIGEST2}`);
    expect(m.foreground.running()).toEqual([id]);
    expect(h.cards.active()).toEqual([
      expect.objectContaining({ kind: 'text', title: 'Notes updated', dedupe_key: 'app-update:dev.example.notes' }),
    ]);
    expect(await m.callTool('notes.default.list', {}, toolCtx())).toEqual({ content: 'two notes' });
    // Air-gap mode never pulls.
    h.settings.set('airgap', true);
    digest = DIGEST;
    expect(await m.updater.check()).toEqual([]);
  });

  it('fails the install cleanly when the server cannot be reached', async () => {
    await mcp.close();
    const s = await m.install({ source: 'ghcr.io/example/notes:1.2.0' });
    const done = (await m.installer.settled(s.id))!;
    expect(done.status).toBe('error');
    expect(done.error).toMatch(/the app did not listen on 127.0.0.1:\d+ in time/);
    // Rolled back: no app, no connection, no secrets.
    expect(m.apps()).toEqual([]);
    expect(m.connections()).toEqual([]);
  });
});
