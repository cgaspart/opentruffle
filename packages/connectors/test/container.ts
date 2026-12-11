import { execFileSync } from 'node:child_process';
import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { classifyIp } from '../src/web/fetch.js';

export interface Container {
  id: string;
  /** Host address the ports are published on. */
  host: string;
  /** Host port mapped to a container port. */
  port(containerPort: number): number;
  stop(): void;
}

/**
 * A private IPv4 address of this machine: the mail and calendar connectors refuse loopback hosts, as
 * they must, so the tests reach their servers the way a LAN server is reached. Docker's own bridge
 * comes first, because other machines cannot reach it.
 */
function privateAddress(): string {
  const all = networkInterfaces();
  const candidates = [...(all.docker0 ?? []), ...Object.values(all).flatMap((a) => a ?? [])];
  const found = candidates.find((a) => a.family === 'IPv4' && !a.internal && classifyIp(a.address) === 'private');
  if (!found) throw new Error('container tests need a private IPv4 address on this machine');
  return found.address;
}

/** Start a throwaway docker container with its ports published on random ports of a private address. */
export function startContainer(image: string, ports: number[], env: Record<string, string> = {}): Container {
  const host = privateAddress();
  const args = ['run', '-d', '--rm'];
  for (const p of ports) args.push('-p', `${host}::${p}`);
  for (const [k, v] of Object.entries(env)) args.push('-e', `${k}=${v}`);
  const id = execFileSync('docker', [...args, image], { encoding: 'utf8' }).trim();
  const mapped = new Map<number, number>();
  for (const p of ports) {
    const out = execFileSync('docker', ['port', id, `${p}/tcp`], { encoding: 'utf8' });
    const m = /:(\d+)\s*$/m.exec(out.split('\n')[0] ?? '');
    if (!m) throw new Error(`no host port for ${p}: ${out}`);
    mapped.set(p, Number(m[1]));
  }
  return {
    id,
    host,
    port: (p) => mapped.get(p)!,
    stop: () => {
      try {
        execFileSync('docker', ['rm', '-f', id], { stdio: 'ignore' });
      } catch {
        // already gone
      }
    },
  };
}

/** Resolve once a TCP server sends a greeting starting with `prefix`. */
export async function waitForBanner(host: string, port: number, prefix: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((resolve) => {
      const s = connect(port, host);
      let buf = '';
      const done = (v: boolean) => {
        s.destroy();
        resolve(v);
      };
      s.setTimeout(2000, () => done(false));
      s.on('data', (d) => {
        buf += d.toString();
        if (buf.includes('\n')) done(buf.startsWith(prefix));
      });
      s.on('error', () => done(false));
      s.on('close', () => done(false));
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${host}:${port} did not greet with "${prefix}" in time`);
}

/** Resolve once an HTTP endpoint answers with a status below 500. */
export async function waitForHttp(url: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(2000) });
      await r.body?.cancel();
      if (r.status < 500) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${url} did not come up in time`);
}
