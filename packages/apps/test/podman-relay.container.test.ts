import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ForegroundHandle, PodmanRunner } from '../src/index.js';

const TEMPLATE_DIR = join(import.meta.dirname, '../../../templates/app-python');

// Container tier (§7.1, `pnpm test:containers`): the PodmanRunner against real rootless Podman on
// Linux. The app template's image runs on its own bridge network the way core runs apps; its MCP
// port must stay unpublished (§2.2) and be reachable only through the relay inside the rootless
// network namespace and core's token-checking loopback proxy, also after every app stopped
// (Podman then removes the namespace and creates a new one for the next container).
//
// Needs Linux, rootless podman and the network (python base image); opt in with
// OT_CONTAINER_TESTS=1. OT_TEST_APP_IMAGE names an already built template image to skip the build.

const podmanWorks = process.platform === 'linux' && spawnSync('podman', ['info'], { stdio: 'ignore' }).status === 0;
const enabled = Boolean(process.env.OT_CONTAINER_TESTS) && podmanWorks;

const TOKEN = 'ot_app_container_relay_token';
const podman = (...args: string[]) => spawnSync('podman', args, { encoding: 'utf8' });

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

const toolNames = async (url: string): Promise<string[]> => {
  const res = await post(url, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, TOKEN);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { result: { tools: { name: string }[] } };
  return body.result.tools.map((t) => t.name);
};

describe.skipIf(!enabled)('PodmanRunner MCP relay (container tier)', () => {
  const builtTag = `localhost/ot-relay-test:${process.pid}`;
  const image = process.env.OT_TEST_APP_IMAGE || builtTag;
  const network = `ot-relay-test-${process.pid}`;
  let dir: string;
  let runner: PodmanRunner;
  const handles: ForegroundHandle[] = [];

  beforeAll(async () => {
    // Loaded only when the tier runs: the skipped file stays cheap in `pnpm test`.
    const { createPodmanRunner } = await import('../src/runners/podman.js');
    if (!process.env.OT_TEST_APP_IMAGE) {
      const build = podman('build', '-q', '-f', 'Containerfile', '-t', builtTag, TEMPLATE_DIR);
      expect(build.status, build.stderr).toBe(0);
    }
    const net = podman('network', 'create', network);
    expect(net.status, net.stderr).toBe(0);
    // Short paths: sun_path holds 108 bytes.
    dir = mkdtempSync('/tmp/otc-');
    runner = createPodmanRunner({
      network,
      mcpAccess: 'relay',
      relayDir: join(dir, 'mcp'),
      monitorIntervalMs: 60_000,
      startTimeoutMs: 60_000,
    });
  }, 900_000);

  afterEach(async () => {
    for (const h of handles.splice(0)) await h.stop();
  });

  afterAll(() => {
    spawnSync('podman', ['rm', '--force', '--filter', `network=${network}`]);
    podman('network', 'rm', '--force', network);
    if (!process.env.OT_TEST_APP_IMAGE) podman('rmi', '--force', builtTag);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const start = async (connectionId: string) => {
    const h = await runner.startForeground({
      appId: 'dev.opentruffle.relaytest',
      connectionId,
      image,
      env: { OT_APP_TOKEN: TOKEN },
      dataDir: join(dir, 'data', connectionId),
      port: 8080,
      path: '/mcp',
    });
    handles.push(h);
    return h;
  };
  const nameOf = (connectionId: string) => `ot-app-dev.opentruffle.relaytest-${connectionId}`;

  it('serves MCP through the relay without publishing the port, and only with the app token', async () => {
    const h = await start('A1');
    expect(runner.mcpAccessState()).toEqual({ mode: 'relay', relayError: null });

    // §2.2: nothing is published on the host.
    const port = podman('port', nameOf('A1'));
    expect(port.stdout.trim()).toBe('');
    const bindings = podman('inspect', '--format', '{{json .HostConfig.PortBindings}}', nameOf('A1'));
    expect(bindings.status, bindings.stderr).toBe(0);
    expect(['{}', 'null']).toContain(bindings.stdout.trim());
    // The container sits on the apps network, which the host cannot route into.
    const addr = podman(
      'inspect',
      '--format',
      `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`,
      nameOf('A1'),
    );
    expect(addr.stdout.trim()).toMatch(/^\d+\.\d+\.\d+\.\d+$/);

    expect(new URL(h.url).hostname).toBe('127.0.0.1');
    expect(await toolNames(h.url)).toEqual(expect.arrayContaining(['greet', 'add_note', 'list_notes']));
    const call = await post(
      h.url,
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'greet', arguments: { name: 'Ada' } } },
      TOKEN,
    );
    expect(call.status).toBe(200);
    expect(JSON.stringify(await call.json())).toContain('Ada');

    for (const bad of [undefined, 'ot_app_wrong']) {
      const denied = await post(h.url, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, bad);
      expect(denied.status).toBe(401);
    }
  }, 300_000);

  it('keeps working after every app stopped and one starts again', async () => {
    const first = await start('B1');
    const second = await start('B2');
    expect(await toolNames(first.url)).toContain('greet');
    expect(await toolNames(second.url)).toContain('greet');

    // Stop all: Podman tears the rootless network namespace down with its last container.
    for (const h of handles.splice(0)) await h.stop();
    expect(podman('ps', '--filter', `network=${network}`, '--format', '{{.Names}}').stdout.trim()).toBe('');

    const again = await start('B1');
    expect(await toolNames(again.url)).toContain('greet');
    expect(podman('port', nameOf('B1')).stdout.trim()).toBe('');
  }, 300_000);
});
