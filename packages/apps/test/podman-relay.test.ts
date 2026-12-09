import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createPodmanRunner,
  type Exec,
  type ExecResult,
  MCP_RELAY_SCRIPT,
  parseContainerAddress,
  relayEnv,
} from '../src/index.js';
import { until } from './helpers.js';
import { startMockMcp } from './mock-servers.js';

/**
 * §2.2: app MCP ports are never published. The relay normally runs inside the rootless network
 * namespace (`podman unshare --rootless-netns`); here the same relay program runs directly, and
 * the "container address" is a local mock MCP server.
 */

const TOKEN = 'ot_app_secret';

/** A scripted podman CLI whose containers sit at `address` on the ot-apps network. */
function fakePodman(address: () => string) {
  const calls: string[][] = [];
  const running = new Set<string>();
  const exec: Exec = async (cmd, all) => {
    expect(cmd).toBe('podman');
    const args = [...all];
    calls.push(args);
    const rest = args[0] === '--url' ? args.slice(2) : args;
    const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' });
    const [verb] = rest;
    if (verb === 'run' && rest.includes('-d')) {
      running.add(rest[rest.indexOf('--name') + 1]!);
      return ok('c0ffee\n');
    }
    if (verb === 'inspect' && rest[2] === '{{json .NetworkSettings.Networks}}') {
      return ok(JSON.stringify({ 'ot-apps': { IPAddress: address(), Gateway: '10.89.0.1' } }));
    }
    if (verb === 'inspect' && rest[2]?.includes('.State.Running')) return ok(String(running.has(rest[3]!)));
    if (verb === 'rm') {
      for (const n of rest.slice(1)) running.delete(n);
      return ok();
    }
    return ok();
  };
  return { exec, calls, running };
}

/** Runs `podman unshare --rootless-netns <node> -e <relay>` as `<node> -e <relay>`. */
function relaySpawn() {
  const argv: string[][] = [];
  const opts: SpawnOptions[] = [];
  const children: ChildProcess[] = [];
  const fn = ((cmd: string, args: readonly string[], o: SpawnOptions) => {
    argv.push([cmd, ...args]);
    opts.push(o);
    expect(args.slice(0, 2)).toEqual(['unshare', '--rootless-netns']);
    const child = spawn(args[2]!, args.slice(3), o);
    children.push(child);
    return child;
  }) as unknown as typeof spawn;
  return { fn, argv, opts, children };
}

const post = (url: string, body: unknown, token?: string) =>
  fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });

const listen = async (server: Server) => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return (server.address() as AddressInfo).port;
};

describe('PodmanRunner MCP relay', () => {
  let dir: string;
  let relayDir: string;
  const cleanups: (() => Promise<void> | void)[] = [];

  beforeEach(() => {
    // Short paths: sun_path holds 104 bytes on macOS.
    dir = mkdtempSync('/tmp/otr-');
    relayDir = join(dir, 'app-mcp');
  });
  afterEach(async () => {
    for (const c of cleanups.splice(0).reverse()) await c();
    rmSync(dir, { recursive: true, force: true });
  });

  const spec = (port: number, connectionId = '01JCONN') => ({
    appId: 'dev.example.notes',
    connectionId,
    image: 'ghcr.io/example/notes:1',
    env: { OT_APP_TOKEN: TOKEN },
    dataDir: join(dir, 'data'),
    port,
    path: '/mcp',
  });

  it('serves the MCP endpoint through the relay without publishing the port', async () => {
    const mcp = await startMockMcp([{ name: 'list', call: () => 'two notes' }], { token: TOKEN });
    cleanups.push(() => mcp.close());
    const mcpPort = Number(new URL(mcp.url).port);
    const p = fakePodman(() => '127.0.0.1');
    const s = relaySpawn();
    const runner = createPodmanRunner({
      socket: '/run/user/1000/podman/podman.sock',
      exec: p.exec,
      spawn: s.fn,
      mcpAccess: 'relay',
      relayDir,
      monitorIntervalMs: 60_000,
    });
    const h = await runner.startForeground(spec(mcpPort));
    cleanups.push(() => h.stop());

    // No --publish and no `podman port`: the port stays on the apps network.
    const run = p.calls.find((c) => c.includes('run'))!;
    expect(run).not.toContain('--publish');
    expect(p.calls.some((c) => c.includes('port'))).toBe(false);
    expect(run[run.indexOf('--network') + 1]).toBe('ot-apps');
    // The relay runs through the local podman (no --url) in the rootless network namespace.
    expect(s.argv).toEqual([['podman', 'unshare', '--rootless-netns', process.execPath, '-e', MCP_RELAY_SCRIPT]]);

    const url = new URL(h.url);
    expect(url.hostname).toBe('127.0.0.1');
    expect(url.pathname).toBe('/mcp');
    expect(Number(url.port)).not.toBe(mcpPort);
    expect(h.internalUrl).toMatch(/^http:\/\/ot-app-dev\.example\.notes-01JCONN:\d+\/mcp$/);

    // The socket is private to core's user.
    expect(statSync(relayDir).mode & 0o777).toBe(0o700);
    const socks = readdirSync(relayDir);
    expect(socks).toHaveLength(1);
    expect(socks[0]).toMatch(/^[0-9a-f]{16}\.sock$/);
    expect(statSync(join(relayDir, socks[0]!)).mode & 0o777).toBe(0o600);

    // With the app token, requests reach the app (token forwarded); without it, core refuses them.
    const res = await post(h.url, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, TOKEN);
    expect(res.status).toBe(200);
    expect(JSON.stringify(await res.json())).toContain('list');
    expect(mcp.log).toEqual([{ method: 'tools/list', authorization: `Bearer ${TOKEN}` }]);
    for (const bad of [undefined, 'ot_app_wrong']) {
      const denied = await post(h.url, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, bad);
      expect(denied.status).toBe(401);
      expect(denied.headers.get('www-authenticate')).toBe('Bearer');
    }
    expect(mcp.log).toHaveLength(1);

    // Stopping removes the container, the relay socket and the loopback endpoint.
    await h.stop();
    expect(h.alive).toBe(false);
    expect(p.calls.at(-1)).toEqual(expect.arrayContaining(['rm', '--force']));
    await until(() => readdirSync(relayDir).length === 0, 5000, 'relay socket removed');
    await expect(post(h.url, {}, TOKEN)).rejects.toThrow();
    // With no relayed container left, Podman may drop the rootless network namespace: the relay
    // goes too, and the next container gets a fresh one inside the namespace it then runs in.
    await until(() => s.children[0]!.exitCode !== null, 5000, 'idle relay stopped');
    const h2 = await runner.startForeground(spec(mcpPort));
    cleanups.push(() => h2.stop());
    expect(s.argv).toHaveLength(2);
    expect((await post(h2.url, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, TOKEN)).status).toBe(200);
  });

  it('keeps one relay while any relayed container runs', async () => {
    const mcp = await startMockMcp([], { token: TOKEN });
    cleanups.push(() => mcp.close());
    const mcpPort = Number(new URL(mcp.url).port);
    const s = relaySpawn();
    const runner = createPodmanRunner({
      exec: fakePodman(() => '127.0.0.1').exec,
      spawn: s.fn,
      mcpAccess: 'relay',
      relayDir,
      monitorIntervalMs: 60_000,
    });
    const [a, b] = await Promise.all([
      runner.startForeground(spec(mcpPort, '01JCONNA')),
      runner.startForeground(spec(mcpPort, '01JCONNB')),
    ]);
    cleanups.push(
      () => a.stop(),
      () => b.stop(),
    );
    expect(s.argv).toHaveLength(1);
    await a.stop();
    // b still relays through the same process.
    expect((await post(b.url, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, TOKEN)).status).toBe(200);
    expect(s.children[0]!.exitCode).toBeNull();
    await b.stop();
    await until(() => s.children[0]!.exitCode !== null, 5000, 'idle relay stopped');
  });

  it('runs the relay with the local podman even when CONTAINER_HOST points core at a socket', async () => {
    const mcp = await startMockMcp([], { token: TOKEN });
    cleanups.push(() => mcp.close());
    const saved = { host: process.env.CONTAINER_HOST, conn: process.env.CONTAINER_CONNECTION };
    process.env.CONTAINER_HOST = 'unix:///run/user/1000/podman/podman.sock';
    process.env.CONTAINER_CONNECTION = 'remote-box';
    cleanups.push(() => {
      for (const [k, v] of [
        ['CONTAINER_HOST', saved.host],
        ['CONTAINER_CONNECTION', saved.conn],
      ] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
    const s = relaySpawn();
    const runner = createPodmanRunner({
      exec: fakePodman(() => '127.0.0.1').exec,
      spawn: s.fn,
      mcpAccess: 'relay',
      relayDir,
      monitorIntervalMs: 60_000,
    });
    const h = await runner.startForeground(spec(Number(new URL(mcp.url).port)));
    cleanups.push(() => h.stop());
    // In remote mode (CONTAINER_HOST / CONTAINER_CONNECTION) podman has no `unshare`.
    const env = s.opts[0]!.env!;
    expect(env).toBeDefined();
    expect('CONTAINER_HOST' in env).toBe(false);
    expect('CONTAINER_CONNECTION' in env).toBe(false);
    expect(env.PATH).toBe(process.env.PATH);
    expect(relayEnv({ CONTAINER_HOST: 'x', CONTAINER_CONNECTION: 'y', HOME: '/h' })).toEqual({ HOME: '/h' });
  });

  it('streams responses (SSE) through the proxy as they are written', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const sse = createServer((req, res) => {
      if (req.method === 'GET' && req.headers.accept !== 'text/event-stream') {
        res.writeHead(405).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write('data: one\n\n');
      void gate.then(() => res.end('data: two\n\n'));
    });
    const port = await listen(sse);
    cleanups.push(() => new Promise<void>((r) => sse.close(() => r())));
    sse.on('connection', (c) => cleanups.push(() => void c.destroy()));
    const p = fakePodman(() => '127.0.0.1');
    const runner = createPodmanRunner({ exec: p.exec, spawn: relaySpawn().fn, mcpAccess: 'relay', relayDir });
    const h = await runner.startForeground(spec(port));
    cleanups.push(() => h.stop());

    const res = await fetch(h.url, { headers: { accept: 'text/event-stream', authorization: `Bearer ${TOKEN}` } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe('data: one\n\n');
    release();
    let rest = '';
    for (let r = await reader.read(); !r.done; r = await reader.read()) rest += new TextDecoder().decode(r.value);
    expect(rest).toBe('data: two\n\n');
  });

  it('reports the server as gone when the relay dies, and starts a new relay next time', async () => {
    const mcp = await startMockMcp([], { token: TOKEN });
    cleanups.push(() => mcp.close());
    const mcpPort = Number(new URL(mcp.url).port);
    const s = relaySpawn();
    const runner = createPodmanRunner({
      exec: fakePodman(() => '127.0.0.1').exec,
      spawn: s.fn,
      mcpAccess: 'relay',
      relayDir,
      monitorIntervalMs: 60_000,
    });
    const h = await runner.startForeground(spec(mcpPort));
    cleanups.push(() => h.stop());
    const exits: { code: number | null; stderrTail: string }[] = [];
    h.onExit((i) => exits.push(i));
    s.children[0]!.kill('SIGKILL');
    await until(() => exits.length > 0, 5000, 'exit callback');
    expect(exits[0]!.code).toBeNull();
    expect(exits[0]!.stderrTail).toMatch(/the MCP relay exited \(signal SIGKILL/);
    expect(h.alive).toBe(false);

    const h2 = await runner.startForeground(spec(mcpPort));
    cleanups.push(() => h2.stop());
    expect(s.argv).toHaveLength(2);
    expect((await post(h2.url, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, TOKEN)).status).toBe(200);
  });

  it('fails clearly in relay mode when the relay cannot start', async () => {
    const failing = ((_cmd: string, args: readonly string[], opts: SpawnOptions) =>
      spawn(
        args[2]!,
        ['-e', 'process.stderr.write("cannot join the rootless netns"); process.exit(125)'],
        opts,
      )) as unknown as typeof spawn;
    const p = fakePodman(() => '127.0.0.1');
    const runner = createPodmanRunner({ exec: p.exec, spawn: failing, mcpAccess: 'relay', relayDir });
    await expect(runner.startForeground(spec(8080))).rejects.toThrow(
      /the MCP relay did not start \(exit code 125: cannot join the rootless netns\)/,
    );
    // Fails closed: the container ran unpublished and is removed again.
    const run = p.calls.find((c) => c.includes('run'))!;
    expect(run).not.toContain('--publish');
    expect(p.calls.at(-1)).toEqual(expect.arrayContaining(['rm', '--force']));
    expect(p.running.size).toBe(0);
  });

  it.runIf(process.platform === 'linux')('defaults to the relay on Linux and never publishes', async () => {
    const failing = ((_cmd: string, args: readonly string[], opts: SpawnOptions) =>
      spawn(args[2]!, ['-e', 'process.exit(125)'], opts)) as unknown as typeof spawn;
    const p = fakePodman(() => '127.0.0.1');
    const runner = createPodmanRunner({ exec: p.exec, spawn: failing, relayDir });
    expect(runner.mcpAccessState()).toEqual({ mode: 'relay', relayError: null });
    await expect(runner.startForeground(spec(8080))).rejects.toThrow(/the MCP relay did not start/);
    expect(p.calls.flat()).not.toContain('--publish');
    expect(p.calls.some((c) => c.includes('port'))).toBe(false);
  });

  it.runIf(process.platform === 'linux')(
    'auto: falls back to a loopback-published port when the relay fails, and retries it later',
    async () => {
      let fail = true;
      const s = relaySpawn();
      const spawnFn = ((cmd: string, args: readonly string[], opts: SpawnOptions) =>
        fail
          ? spawn(args[2]!, ['-e', 'process.exit(125)'], opts)
          : s.fn(cmd, args as string[], opts)) as unknown as typeof spawn;
      const mcp = await startMockMcp([], { token: TOKEN });
      cleanups.push(() => mcp.close());
      const p = fakePodman(() => '127.0.0.1');
      const exec: Exec = async (cmd, args, o) =>
        args.includes('port') ? { code: 0, stdout: '127.0.0.1:40123\n', stderr: '' } : p.exec(cmd, args, o);
      const runner = createPodmanRunner({
        exec,
        spawn: spawnFn,
        mcpAccess: 'auto',
        relayDir,
        waitReady: async () => undefined,
      });
      const h = await runner.startForeground(spec(8080));
      expect(h.url).toBe('http://127.0.0.1:40123/mcp');
      const runs = p.calls.filter((c) => c.includes('run'));
      // First attempt starts unpublished so the rootless netns exists; on relay failure it restarts published.
      expect(runs[0]).not.toContain('--publish');
      const run = runs.at(-1)!;
      expect(run[run.indexOf('--publish') + 1]).toBe('127.0.0.1::8080');
      expect(runner.mcpAccessState()).toEqual({ mode: 'auto', relayError: expect.stringMatching(/did not start/) });
      await h.stop();

      // Within the retry delay: published again without another attempt.
      fail = false;
      const h2 = await runner.startForeground(spec(8080));
      expect(h2.url).toBe('http://127.0.0.1:40123/mcp');
      expect(s.argv).toHaveLength(0);
      await h2.stop();

      // Not sticky: once the delay is over (none here) the relay is tried again, and used.
      const retrying = createPodmanRunner({
        exec,
        spawn: spawnFn,
        mcpAccess: 'auto',
        relayDir,
        relayRetryMs: 0,
        waitReady: async () => undefined,
      });
      fail = true;
      const h3 = await retrying.startForeground(spec(8080));
      expect(h3.url).toBe('http://127.0.0.1:40123/mcp');
      await h3.stop();
      fail = false;
      const h4 = await retrying.startForeground(spec(Number(new URL(mcp.url).port)));
      cleanups.push(() => h4.stop());
      expect(s.argv).toHaveLength(1);
      expect(new URL(h4.url).port).not.toBe('40123');
      expect(retrying.mcpAccessState()).toEqual({ mode: 'auto', relayError: null });
      expect((await post(h4.url, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, TOKEN)).status).toBe(200);
    },
  );

  it.runIf(process.platform !== 'linux')(
    'auto: publishes on loopback where no rootless netns exists (macOS)',
    async () => {
      const s = relaySpawn();
      const p = fakePodman(() => '127.0.0.1');
      const exec: Exec = async (cmd, args, o) =>
        args.includes('port') ? { code: 0, stdout: '127.0.0.1:40123\n', stderr: '' } : p.exec(cmd, args, o);
      const runner = createPodmanRunner({ exec, spawn: s.fn, relayDir, waitReady: async () => undefined });
      const h = await runner.startForeground(spec(8080));
      expect(h.url).toBe('http://127.0.0.1:40123/mcp');
      expect(s.argv).toEqual([]);
      expect(existsSync(relayDir)).toBe(false);
      await h.stop();
    },
  );

  it('refuses a relay directory it does not own or that is a link', async () => {
    const p = fakePodman(() => '127.0.0.1');
    const runner = createPodmanRunner({ exec: p.exec, spawn: relaySpawn().fn, mcpAccess: 'relay', relayDir: '/' });
    await expect(runner.startForeground(spec(8080))).rejects.toThrow(/refusing to use \/ for MCP relay sockets/);
  });
});

describe('parseContainerAddress', () => {
  it('picks the apps network, then any address', () => {
    const nets = JSON.stringify({
      podman: { IPAddress: '10.88.0.4' },
      'ot-apps': { IPAddress: '10.89.0.7', Gateway: '10.89.0.1' },
    });
    expect(parseContainerAddress(nets, 'ot-apps')).toBe('10.89.0.7');
    expect(parseContainerAddress(nets, 'other')).toBe('10.88.0.4');
    expect(parseContainerAddress(JSON.stringify({ v6: { IPAddress: '', GlobalIPv6Address: 'fd00::7' } }), 'v6')).toBe(
      'fd00::7',
    );
    expect(parseContainerAddress('{}', 'ot-apps')).toBeNull();
    expect(parseContainerAddress('null', 'ot-apps')).toBeNull();
    expect(parseContainerAddress('not json', 'ot-apps')).toBeNull();
  });
});
