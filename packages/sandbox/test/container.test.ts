import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createContainerRunner, invoke, PYTHON_DIR, type SandboxRunner } from '../src/index.js';

// Container tier (§7.1): builds deploy/containers/sandbox.Containerfile and runs tools in it with
// the production flags. Needs podman or docker and the network; opt in with OT_CONTAINER_TESTS=1.

const REPO = join(PYTHON_DIR, '../../../../');
const engine = (['podman', 'docker'] as const).find((b) => spawnSync(b, ['--version']).status === 0);
const enabled = Boolean(process.env.OT_CONTAINER_TESTS) && engine !== undefined;

describe.skipIf(!enabled)('sandbox image (container tier)', () => {
  const image = `localhost/ot-sandbox-test:${process.pid}`;
  let runner: SandboxRunner;
  let dir: string;

  beforeAll(() => {
    const build = spawnSync(
      engine!,
      ['build', '-q', '-f', 'deploy/containers/sandbox.Containerfile', '-t', image, '.'],
      {
        cwd: REPO,
        encoding: 'utf8',
      },
    );
    expect(build.status, build.stderr).toBe(0);
    runner = createContainerRunner({ engine: engine!, image });
    dir = mkdtempSync(join(tmpdir(), 'ot-sandbox-ct-'));
    // As the store makes tool folders: mkdtemp's 0700 shuts out the container's uid 1000, which
    // rootless podman maps to a subordinate uid of the host.
    chmodSync(dir, 0o755);
  }, 900_000);

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    spawnSync(engine!, ['rmi', '-f', image]);
  });

  const run = (code: string, network = true, timeoutMs = 60_000) => {
    writeFileSync(join(dir, 'tool.py'), code, { mode: 0o644 });
    const requests: [string, unknown][] = [];
    return invoke({
      runner,
      spec: { id: `ct${Date.now()}`, mode: 'run', toolDir: dir, network },
      start: {
        type: 'start',
        mode: 'run',
        args: { x: 2 },
        context: { tool: 'ct', trigger: 'user', run_id: 'r', thread_id: 0 },
        deadline_s: 60,
      },
      handlers: {
        async request(method, params) {
          requests.push([method, params]);
          return method === 'call_tool' ? { content: 'pong', data: { ok: true }, is_error: false } : null;
        },
      },
      timeoutMs,
    }).then((r) => ({ ...r, requests }));
  };

  it('runs a tool with the RPC bridge over stdio', async () => {
    const r = await run(
      'import os\ndef run(args, ot):\n    res = ot.call_tool("ping", {"n": args["x"]})\n    return {"uid": os.getuid(), "data": res.json(), "cwd": os.getcwd()}\n',
    );
    expect(r.outcome).toEqual({ kind: 'result', value: { uid: 1000, data: { ok: true }, cwd: '/scratch' } });
    expect(r.requests).toEqual([['call_tool', { name: 'ping', args: { n: 2 } }]]);
  }, 120_000);

  it('has a read-only root and tool mount, a writable /scratch, and no network in air-gap mode', async () => {
    const r = await run(
      [
        'import socket',
        'def attempt(fn):',
        '    try:',
        '        fn()',
        '        return "ok"',
        '    except OSError as e:',
        '        return type(e).__name__',
        'def run(args, ot):',
        '    out = {}',
        '    out["root"] = attempt(lambda: open("/etc/x", "w"))',
        '    out["tool"] = attempt(lambda: open("/tool/x", "w"))',
        '    out["scratch"] = attempt(lambda: open("/scratch/x", "w").write("hi"))',
        '    out["net"] = attempt(lambda: socket.create_connection(("1.1.1.1", 53), timeout=3))',
        '    return out',
      ].join('\n'),
      false,
    );
    expect(r.outcome).toMatchObject({ kind: 'result', value: { scratch: 'ok' } });
    const v = (r.outcome as { value: Record<string, string> }).value;
    expect(v.root).not.toBe('ok');
    expect(v.tool).not.toBe('ok');
    expect(v.net).not.toBe('ok');
  }, 120_000);

  it('kills a container that outlives its deadline', async () => {
    const r = await run('import time\ndef run(args, ot):\n    time.sleep(120)\n', true, 3000);
    expect(r.outcome).toEqual({ kind: 'timeout' });
    const ps = spawnSync(engine!, ['ps', '-q', '--filter', 'label=dev.opentruffle.sandbox=1'], { encoding: 'utf8' });
    expect(ps.stdout.trim()).toBe('');
  }, 120_000);
});
