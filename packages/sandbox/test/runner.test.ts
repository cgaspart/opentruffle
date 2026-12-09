import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  containerArgs,
  containerName,
  createContainerRunner,
  DEFAULT_SANDBOX_IMAGE,
  PYTHON_DIR,
  RUNNER_SCRIPT,
} from '../src/index.js';

const REPO = join(PYTHON_DIR, '../../../../');

describe('container argv', () => {
  it('applies the §4.10 limits: 1 GB, read-only rootfs and tool mount, writable /scratch, no capabilities', () => {
    const args = containerArgs({ id: 'abc', mode: 'run', toolDir: '/var/lib/opentruffle/tools/x', network: true });
    const s = args.join(' ');
    expect(args.slice(0, 3)).toEqual(['run', '--rm', '-i']);
    expect(s).toContain('--name ot-sandbox-abc');
    expect(s).toContain('--memory 1g --memory-swap 1g');
    expect(s).toContain('--cpus 1');
    expect(s).toContain('--read-only');
    expect(s).toContain('--pids-limit 256');
    expect(s).toContain('--cap-drop ALL');
    expect(s).toContain('--security-opt no-new-privileges');
    expect(s).toContain('--no-hosts');
    expect(s).toContain('--tmpfs /scratch:rw,noexec,nosuid,nodev,size=256m,mode=1777');
    expect(s).toContain('--tmpfs /tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777');
    expect(s).toContain('--workdir /scratch');
    expect(s).toContain('--pull=never');
    expect(s).toContain('--volume /var/lib/opentruffle/tools/x:/tool:ro,z');
    expect(s).toContain('--network=pasta:--no-map-gw');
    expect(args.slice(-3)).toEqual([DEFAULT_SANDBOX_IMAGE, '--tool', '/tool/tool.py']);
  });

  it('air-gap: --network none; check mode mounts nothing; podman socket and docker variants', () => {
    const check = containerArgs(
      { id: 'c', mode: 'check', network: false },
      { socket: '/run/podman.sock', image: 'img:1' },
    );
    expect(check.slice(0, 2)).toEqual(['--url', 'unix:///run/podman.sock']);
    expect(check.join(' ')).toContain('--network none');
    expect(check.join(' ')).not.toContain('--volume');
    expect(check.at(-1)).toBe('img:1');
    const docker = containerArgs(
      { id: 'd', mode: 'run', toolDir: '/t', network: true },
      { engine: 'docker', socket: '/x' },
    );
    expect(docker[0]).toBe('run');
    expect(docker.join(' ')).toContain('--volume /t:/tool:ro ');
    expect(() => containerArgs({ id: 'e', mode: 'run', network: true })).toThrow(/toolDir/);
    expect(containerName('a/b c')).toBe('ot-sandbox-a-b-c');
  });

  it('kill stops the client and removes the container by name', async () => {
    const spawned: { cmd: string; args: readonly string[] }[] = [];
    const children: FakeChild[] = [];
    const spawn = (cmd: string, args: readonly string[], _o: SpawnOptions) => {
      spawned.push({ cmd, args });
      const c = new FakeChild(args.includes('rm'));
      children.push(c);
      return c as unknown as ChildProcess;
    };
    const runner = createContainerRunner({ spawn, socket: '/s.sock' });
    const p = runner.start({ id: 'k1', mode: 'check', network: false });
    expect(await p.spawnError).toBeNull();
    await p.kill();
    expect(children[0]!.signals).toContain('SIGTERM');
    expect(spawned[1]).toEqual({ cmd: 'podman', args: ['--url', 'unix:///s.sock', 'rm', '-f', 'ot-sandbox-k1'] });
    expect(await p.exited).toEqual({ code: null, signal: 'SIGTERM' });
  });
});

describe('sandbox image', () => {
  it('ships the Python runtime from this package as its entrypoint', () => {
    const cf = readFileSync(join(REPO, 'deploy/containers/sandbox.Containerfile'), 'utf8');
    expect(cf).toMatch(/^COPY packages\/sandbox\/src\/python\/ \/opt\/ot\/$/m);
    expect(cf).toContain('ENTRYPOINT ["python3", "-I", "-B", "/opt/ot/ot_runner.py"]');
    expect(cf).toMatch(/^USER 1000:1000$/m);
    expect(RUNNER_SCRIPT.endsWith('src/python/ot_runner.py')).toBe(true);
  });
});

/** Minimal ChildProcess stand-in: exits on SIGTERM; `rm` helpers exit at once. */
class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  signals: string[] = [];
  constructor(exitImmediately: boolean) {
    super();
    setImmediate(() => {
      this.emit('spawn');
      if (exitImmediately) this.finish(0, null);
    });
  }
  kill(sig: NodeJS.Signals) {
    this.signals.push(sig);
    setImmediate(() => this.finish(null, sig));
    return true;
  }
  private finish(code: number | null, sig: NodeJS.Signals | null) {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = sig;
    this.emit('close', code, sig);
  }
}
