import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, posix } from 'node:path';
import { APP_LIMITS, type Logger } from '@opentruffle/shared';
import { isValidOciRef } from '../manifest.js';
import { type Exec, nodeExec } from './exec.js';
import {
  type AppRunner,
  type AppWorkload,
  type ForegroundHandle,
  type ForegroundSpec,
  RunnerError,
  type RunOptions,
  type RunOutcome,
  tailText,
  waitForHttp,
} from './types.js';

// ---------------------------------------------------------------------------
// PodmanRunner (§4.9 Runtime): rootless Podman on network `ot-apps`, read-only rootfs plus a
// /data volume, --memory 512m, --pids-limit 256, images over 200 MiB refused. Driven through the
// podman CLI (`--url unix://<libpod socket>` when core runs outside the user session), with the
// command executor injectable so the runner is unit-testable without Podman.
//
// Secrets reach the container as `-e NAME` flags whose values come from the podman client's own
// environment, so they never appear in argv (`ps`) or on disk.
// ---------------------------------------------------------------------------

export interface PodmanRunnerOptions {
  /** libpod socket path (`AppsDeps.podmanSocket`); absent → the CLI's default connection. */
  socket?: string;
  /** Podman network for app containers (default `ot-apps`, config.podman.apps_network). */
  network?: string;
  exec?: Exec;
  log?: Logger;
  /** Readiness probe for the published MCP endpoint (default: any HTTP answer from `url`). */
  waitReady?(url: string, o: { timeoutMs: number; isAlive: () => boolean }): Promise<void>;
  startTimeoutMs?: number;
  /** How often a running foreground container is checked for an unexpected exit (default 5 s). */
  monitorIntervalMs?: number;
  memory?: string;
  pidsLimit?: number;
  maxImageBytes?: number;
  /** Host Unix socket serving POST /api/apps/context, mounted into containers at `/run/opentruffle/context.sock`. */
  contextSocket?: string;
  /** Binary name (default `podman`). */
  bin?: string;
}

export const CONTAINER_CONTEXT_SOCKET = '/run/opentruffle/context.sock';
export const MAX_READ_FILE_BYTES = 1024 * 1024;

export interface ImageInfo {
  id: string;
  /** `sha256:…` manifest digest of the pulled reference. */
  digest: string | null;
  size: number;
}

export interface PodmanRunner extends AppRunner {
  readonly kind: 'podman';
  /** Pull an image (refusing ones over the size limit) and return its digest. */
  pull(ref: string, o?: { signal?: AbortSignal }): Promise<ImageInfo>;
  /** Inspect a local image; null when absent. */
  inspectImage(ref: string): Promise<ImageInfo | null>;
  /** Build an image from a Containerfile; returns the local tag. */
  build(o: {
    tag: string;
    containerfile: string;
    context: string;
    offline?: boolean;
    signal?: AbortSignal;
  }): Promise<ImageInfo>;
  /** Read a file from an image without running any binary inside it (e.g. /opentruffle.app.yaml). */
  readFile(image: string, path: string): Promise<string | null>;
  removeImage(ref: string): Promise<void>;
  /** Remove every container labelled for an app (uninstall). */
  removeAppContainers(appId: string): Promise<void>;
  /**
   * Copy a file or folder out of an image to `dest` (app skills). Relative paths resolve against
   * the image's working directory.
   */
  copyOut(image: string, path: string, dest: string): Promise<void>;
}

const LABEL_APP = 'dev.opentruffle.app';
const LABEL_CONN = 'dev.opentruffle.connection';

const containerName = (appId: string, connectionId: string | null, suffix: string) =>
  `ot-app-${appId.replace(/[^a-zA-Z0-9_.-]/g, '-')}-${(connectionId ?? 'install').slice(0, 26)}${suffix}`;

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
}

function assertSafeImageRef(ref: string): void {
  if (!ref || ref.startsWith('-') || /\s/.test(ref) || hasControlChar(ref) || !isValidOciRef(ref)) {
    throw new RunnerError(`invalid container image reference: "${ref}"`);
  }
}

function assertSafePathArg(p: string, label: string): void {
  if (!p || p.startsWith('-') || p.includes('\0') || /[\r\n]/.test(p)) {
    throw new RunnerError(`invalid ${label}: "${p}"`);
  }
}

/** Encode a single regular file as a POSIX ustar tar archive (useful for tests). */
export function encodeSingleFileTar(name: string, content: Buffer | string): Buffer {
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  const header = Buffer.alloc(512, 0);
  const cleanName = name.replace(/^\/+/, '').slice(0, 99) || 'file';
  header.write(cleanName, 0, 'utf8');
  header.write('0000644\0', 100, 'ascii');
  header.write('0000000\0', 108, 'ascii');
  header.write('0000000\0', 116, 'ascii');
  header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  header.write(
    `${Math.floor(Date.now() / 1000)
      .toString(8)
      .padStart(11, '0')}\0`,
    136,
    'ascii',
  );
  header.fill(0x20, 148, 156);
  header[156] = 0x30; // '0' regular file
  header.write('ustar\0', 257, 'ascii');
  header.write('00', 263, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i]!;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  const padLen = (512 - (data.length % 512)) % 512;
  return Buffer.concat([header, data, Buffer.alloc(padLen, 0), Buffer.alloc(1024, 0)]);
}

function parseTarSize(field: Buffer, maxBytes: number): number {
  if ((field[0]! & 0x80) !== 0) {
    // GNU/POSIX base-256 big-endian size.
    let val = 0;
    for (let i = 1; i < field.length; i++) {
      val = val * 256 + field[i]!;
      if (val > maxBytes) throw new RunnerError(`tar entry exceeds ${maxBytes} bytes`);
    }
    return val;
  }
  const str = field.toString('ascii').replace(/\0.*$/, '').trim();
  if (!str) return 0;
  if (!/^[0-7]+$/.test(str)) throw new RunnerError('malformed tar header size');
  const n = Number.parseInt(str, 8);
  if (!Number.isSafeInteger(n) || n < 0) throw new RunnerError('malformed tar header size');
  return n;
}

function verifyTarChecksum(header: Buffer): boolean {
  const storedStr = header.subarray(148, 156).toString('ascii').replace(/\0.*$/, '').trim();
  if (!/^[0-7]+$/.test(storedStr)) return false;
  const stored = Number.parseInt(storedStr, 8);
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < 512; i++) {
    const b = i >= 148 && i < 156 ? 0x20 : header[i]!;
    unsignedSum += b;
    signedSum += b < 128 ? b : b - 256;
  }
  return stored === unsignedSum || stored === signedSum;
}

function parsePaxSize(payload: Buffer): number | undefined {
  const text = payload.toString('utf8');
  let i = 0;
  while (i < text.length) {
    const sp = text.indexOf(' ', i);
    if (sp < 0) break;
    const recLen = Number.parseInt(text.slice(i, sp), 10);
    if (!Number.isFinite(recLen) || recLen <= 0 || i + recLen > text.length) break;
    const body = text.slice(sp + 1, i + recLen).replace(/\n$/, '');
    if (body.startsWith('size=')) {
      const n = Number.parseInt(body.slice(5), 10);
      if (Number.isSafeInteger(n) && n >= 0) return n;
    }
    i += recLen;
  }
  return undefined;
}

/**
 * Extract the single regular file from a `podman cp <name>:<file> -` tar stream without
 * invoking any external unpacker or executing image code. Rejects non-regular files (symlinks,
 * directories) and enforces `maxBytes`.
 */
export function extractSingleFileTar(tar: Buffer, maxBytes = MAX_READ_FILE_BYTES): Buffer | null {
  let off = 0;
  let paxSize: number | undefined;
  while (off + 512 <= tar.length) {
    const header = tar.subarray(off, off + 512);
    if (header.every((b) => b === 0)) return null;
    if (!verifyTarChecksum(header)) throw new RunnerError('corrupt tar header checksum');
    const typeflag = header[156]!;
    const headerSize = parseTarSize(header.subarray(124, 136), maxBytes);
    const dataStart = off + 512;
    // PAX extended headers ('x'/'g') and GNU longname ('L'): skip metadata blocks.
    if (typeflag === 0x78 || typeflag === 0x67 || typeflag === 0x4c) {
      if (headerSize > 64 * 1024 || dataStart + headerSize > tar.length) {
        throw new RunnerError('malformed tar metadata header');
      }
      if (typeflag === 0x78) {
        const s = parsePaxSize(tar.subarray(dataStart, dataStart + headerSize));
        if (s !== undefined) paxSize = s;
      }
      off = dataStart + Math.ceil(headerSize / 512) * 512;
      continue;
    }
    const size = paxSize ?? headerSize;
    paxSize = undefined;
    // Regular file ('0' or '\0'): extract bytes up to maxBytes.
    if (typeflag === 0 || typeflag === 0x30) {
      if (size > maxBytes) throw new RunnerError(`file exceeds ${maxBytes} bytes`);
      if (dataStart + size > tar.length) throw new RunnerError('truncated tar stream');
      return Buffer.from(tar.subarray(dataStart, dataStart + size));
    }
    // Non-regular entry (symlink, directory, FIFO, etc.): refuse.
    return null;
  }
  return null;
}

function parseImageInspect(stdout: string): ImageInfo | null {
  let arr: unknown;
  try {
    arr = JSON.parse(stdout);
  } catch {
    return null;
  }
  const img = (Array.isArray(arr) ? arr[0] : arr) as Record<string, unknown> | undefined;
  if (!img) return null;
  const repoDigests = (img.RepoDigests as string[] | undefined) ?? [];
  const digest =
    (typeof img.Digest === 'string' && img.Digest) ||
    repoDigests.map((d) => d.split('@')[1]).find((d): d is string => !!d) ||
    null;
  return { id: String(img.Id ?? ''), digest, size: Number(img.Size ?? img.VirtualSize ?? 0) };
}

export function createPodmanRunner(o: PodmanRunnerOptions = {}): PodmanRunner {
  const exec = o.exec ?? nodeExec;
  const bin = o.bin ?? 'podman';
  const network = o.network ?? 'ot-apps';
  const maxBytes = o.maxImageBytes ?? APP_LIMITS.maxImageBytes;
  const log = o.log;
  const base = o.socket ? ['--url', `unix://${o.socket}`] : [];

  const podman = async (args: string[], opts: Parameters<Exec>[2] = {}) => {
    const r = await exec(bin, [...base, ...args], opts);
    return r;
  };
  const must = async (args: string[], opts: Parameters<Exec>[2] = {}, what = args[0]) => {
    const r = await podman(args, opts);
    if (r.code !== 0) throw new RunnerError(`podman ${what} failed (${r.code}): ${tailText(r.stderr.trim(), 800)}`);
    return r;
  };

  /** Flags shared by every app container; env values travel through the client environment. */
  const containerArgs = (w: AppWorkload): { args: string[]; env: Record<string, string> } => {
    mkdirSync(w.dataDir, { recursive: true, mode: 0o700 });
    const net = w.egress === 'none' ? 'none' : network;
    const args = [
      '--network',
      net,
      '--add-host=host.containers.internal:127.0.0.1',
      '--read-only',
      '--tmpfs',
      '/tmp:rw,size=64m,mode=1777',
      '--memory',
      o.memory ?? APP_LIMITS.memory,
      '--pids-limit',
      String(o.pidsLimit ?? APP_LIMITS.pidsLimit),
      '--cap-drop',
      'all',
      '--security-opt',
      'no-new-privileges',
      '--userns',
      'keep-id',
    ];
    const uid = process.getuid?.();
    const gid = process.getgid?.();
    if (uid !== undefined && gid !== undefined) {
      args.push('--user', `${uid}:${gid}`);
    }
    args.push('-v', `${w.dataDir}:/data:Z`);
    if (o.contextSocket) {
      args.push('-v', `${o.contextSocket}:${CONTAINER_CONTEXT_SOCKET}`);
    }
    args.push('--label', `${LABEL_APP}=${w.appId}`, '--label', `${LABEL_CONN}=${w.connectionId ?? ''}`);
    const env: Record<string, string> = { ...w.env, OT_DATA_DIR: '/data' };
    for (const k of Object.keys(env).sort()) args.push('-e', k);
    return { args, env: { ...process.env, ...env } as Record<string, string> };
  };

  const imageOf = (w: AppWorkload) => {
    if (!w.image) throw new RunnerError(`${w.appId}: no container image`);
    assertSafeImageRef(w.image);
    return w.image;
  };

  const inspectImage = async (ref: string) => {
    assertSafeImageRef(ref);
    const r = await podman(['image', 'inspect', '--format', 'json', ref]);
    return r.code === 0 ? parseImageInspect(r.stdout) : null;
  };

  const enforceSize = async (ref: string, info: ImageInfo) => {
    if (info.size > maxBytes) {
      await podman(['rmi', '--force', ref]);
      throw new RunnerError(
        `image ${ref} is ${(info.size / 1024 / 1024).toFixed(0)} MiB; apps are limited to ${(maxBytes / 1024 / 1024).toFixed(0)} MiB`,
      );
    }
  };

  /**
   * The loopback address the container's MCP port is published on. Under rootless Podman the
   * `ot-apps` bridge lives inside the rootless network namespace, so core (a host process) can
   * reach a container only through a published port; it is bound to 127.0.0.1 and every request
   * must carry the connection's app token.
   */
  const publishedAddress = async (name: string, port: number): Promise<{ host: string; port: number }> => {
    const r = await must(['port', name, `${port}/tcp`], {}, 'port');
    for (const line of r.stdout.split('\n')) {
      const m = /^\s*(\[?[0-9a-fA-F.:]+\]?):(\d+)\s*$/.exec(line);
      if (m) {
        const host = m[1]!.replace(/^\[|\]$/g, '');
        return { host: host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host, port: Number(m[2]) };
      }
    }
    throw new RunnerError(`container ${name} has no published port for ${port}/tcp`);
  };

  const isRunning = async (name: string): Promise<boolean> => {
    const r = await podman(['inspect', '--format', '{{.State.Running}}', name]);
    return r.code === 0 && r.stdout.trim() === 'true';
  };

  return {
    kind: 'podman',

    async startForeground(spec: ForegroundSpec): Promise<ForegroundHandle> {
      const image = imageOf(spec);
      const name = containerName(spec.appId, spec.connectionId, '');
      const { args, env } = containerArgs(spec);
      await must(
        [
          'run',
          '-d',
          '--replace',
          '--name',
          name,
          ...args,
          // Loopback only, random host port (read back with `podman port`).
          '--publish',
          `127.0.0.1::${spec.port}`,
          '-e',
          'OT_MCP_HOST',
          '-e',
          'OT_MCP_PORT',
          '-e',
          'OT_MCP_PATH',
          image,
          ...(spec.command ?? []),
        ],
        {
          env: { ...env, OT_MCP_HOST: '0.0.0.0', OT_MCP_PORT: String(spec.port), OT_MCP_PATH: spec.path },
          timeoutMs: 120_000,
        },
        'run',
      );
      let alive = true;
      let stopped = false;
      let monitor: NodeJS.Timeout | undefined;
      const exitFns: ((i: { code: number | null; stderrTail: string }) => void)[] = [];
      const stop = async () => {
        if (stopped) return;
        stopped = true;
        alive = false;
        clearInterval(monitor);
        await podman(['rm', '--force', '--time', '10', name], { timeoutMs: 60_000 });
      };
      /** Notice a container that died on its own (crash, OOM kill) so the next use restarts it. */
      const watch = () => {
        monitor = setInterval(() => {
          void isRunning(name)
            .then(async (running) => {
              if (running || stopped || !alive) return;
              alive = false;
              clearInterval(monitor);
              const st = await podman(['inspect', '--format', '{{.State.ExitCode}}', name]);
              const logs = await podman(['logs', '--tail', '50', name]);
              const code = st.code === 0 ? Number(st.stdout.trim()) : null;
              log?.warn('app container exited', { app: spec.appId, connection: spec.connectionId, code });
              for (const fn of exitFns) fn({ code, stderrTail: tailText(`${logs.stdout}${logs.stderr}`) });
            })
            .catch((err: unknown) => {
              log?.warn('container status check failed', {
                app: spec.appId,
                connection: spec.connectionId,
                err: String(err),
              });
            });
        }, o.monitorIntervalMs ?? 5000);
        monitor.unref();
      };
      try {
        const addr = await publishedAddress(name, spec.port);
        const url = `http://${addr.host.includes(':') ? `[${addr.host}]` : addr.host}:${addr.port}${spec.path}`;
        const internalUrl = `http://${name}:${spec.port}${spec.path}`;
        const wait =
          o.waitReady ?? ((u: string, w: { timeoutMs: number; isAlive: () => boolean }) => waitForHttp(u, w));
        let running = true;
        const poll = setInterval(() => {
          void isRunning(name)
            .then((r) => {
              running = r;
            })
            .catch(() => {
              // Ignore transient CLI errors while polling readiness.
            });
        }, 1000);
        poll.unref();
        try {
          await wait(url, { timeoutMs: o.startTimeoutMs ?? 30_000, isAlive: () => running });
        } finally {
          clearInterval(poll);
        }
        log?.info('app container started', { app: spec.appId, connection: spec.connectionId, name });
        watch();
        return {
          url,
          internalUrl,
          get alive() {
            return alive;
          },
          async stop() {
            await stop();
          },
          onExit(fn) {
            exitFns.push(fn);
          },
        };
      } catch (err) {
        const logs = await podman(['logs', '--tail', '50', name]);
        await stop();
        throw new RunnerError(
          `${(err as Error).message}${logs.stderr || logs.stdout ? `\n${tailText(`${logs.stdout}${logs.stderr}`, 1500)}` : ''}`,
        );
      }
    },

    async run(spec, ro: RunOptions): Promise<RunOutcome> {
      const image = imageOf(spec);
      const name = containerName(spec.appId, spec.connectionId, `-run-${randomBytes(3).toString('hex')}`);
      const { args, env } = containerArgs(spec);
      let stderr = '';
      const r = await podman(['run', '--rm', '--name', name, ...args, image, ...spec.command], {
        env,
        ...(ro.signal ? { signal: ro.signal } : {}),
        ...(ro.timeoutMs ? { timeoutMs: ro.timeoutMs } : {}),
        onStdoutLine: ro.onStdoutLine,
        onStderrLine: (l) => {
          stderr = tailText(`${stderr}${l}\n`);
          ro.onStderrLine?.(l);
        },
        discardStdout: true,
      });
      if (r.killed) await podman(['rm', '--force', '--time', '2', name]);
      return { code: r.code, stderrTail: stderr || tailText(r.stderr), ...(r.killed ? { killed: r.killed } : {}) };
    },

    async pull(ref, po = {}) {
      assertSafeImageRef(ref);
      await must(
        ['pull', '--quiet', ref],
        { timeoutMs: 30 * 60_000, ...(po.signal ? { signal: po.signal } : {}) },
        'pull',
      );
      const info = await inspectImage(ref);
      if (!info) throw new RunnerError(`pulled ${ref} but cannot inspect it`);
      await enforceSize(ref, info);
      return info;
    },

    inspectImage,

    async build(b) {
      assertSafeImageRef(b.tag);
      assertSafePathArg(b.containerfile, 'containerfile');
      assertSafePathArg(b.context, 'build context');
      const netFlags = b.offline ? ['--pull=false', '--network=none'] : ['--pull=newer'];
      await must(['build', ...netFlags, '-t', b.tag, '-f', b.containerfile, b.context], {
        timeoutMs: 60 * 60_000,
        ...(b.signal ? { signal: b.signal } : {}),
      });
      const info = await inspectImage(b.tag);
      if (!info) throw new RunnerError(`built ${b.tag} but cannot inspect it`);
      await enforceSize(b.tag, info);
      return info;
    },

    async readFile(image, path) {
      assertSafeImageRef(image);
      assertSafePathArg(path, 'file path');
      if (path.split('/').includes('..')) throw new RunnerError(`invalid file path: "${path}"`);
      const name = `ot-read-${randomBytes(6).toString('hex')}`;
      const created = await podman(['create', '--name', name, '--network', 'none', image, 'true'], {
        timeoutMs: 60_000,
      });
      if (created.code !== 0) return null;
      try {
        const r = await podman(['cp', `${name}:${path}`, '-'], {
          timeoutMs: 60_000,
          binaryStdout: true,
          maxBuffer: MAX_READ_FILE_BYTES + 65_536,
          failOnMaxBuffer: true,
        });
        if (r.overflow) throw new RunnerError(`${path} in ${image} exceeds ${MAX_READ_FILE_BYTES} bytes`);
        if (r.code !== 0) return null;
        const raw = r.stdoutBuffer ?? Buffer.from(r.stdout, 'utf8');
        const extracted = extractSingleFileTar(raw, MAX_READ_FILE_BYTES);
        return extracted ? extracted.toString('utf8') : null;
      } finally {
        await podman(['rm', '--force', name], { timeoutMs: 60_000 }).catch(() => undefined);
      }
    },

    async removeImage(ref) {
      assertSafeImageRef(ref);
      await podman(['rmi', '--force', ref]);
    },

    async copyOut(image, path, dest) {
      assertSafeImageRef(image);
      assertSafePathArg(path, 'source path');
      if (path.split('/').includes('..')) throw new RunnerError(`invalid source path: "${path}"`);
      const name = `ot-copy-${randomBytes(6).toString('hex')}`;
      await must(['create', '--name', name, '--network', 'none', image, 'true'], { timeoutMs: 120_000 }, 'create');
      try {
        let src = path;
        if (!path.startsWith('/')) {
          const wd = await podman(['inspect', '--format', '{{.Config.WorkingDir}}', name]);
          src = posix.join(wd.code === 0 && wd.stdout.trim() ? wd.stdout.trim() : '/', path);
        }
        mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
        await must(['cp', `${name}:${src}`, dest], { timeoutMs: 120_000 }, 'cp');
      } finally {
        await podman(['rm', '--force', name], { timeoutMs: 60_000 }).catch(() => undefined);
      }
    },

    async removeAppContainers(appId) {
      const r = await podman(['ps', '-a', '--filter', `label=${LABEL_APP}=${appId}`, '--format', '{{.Names}}']);
      const names = r.stdout
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      if (names.length) await podman(['rm', '--force', '--time', '5', ...names]);
    },
  };
}
