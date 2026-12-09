import { type ChildProcess, spawn as nodeSpawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import {
  Agent,
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type OutgoingHttpHeaders,
  type Server,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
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
//
// MCP access (§2.2: an app's MCP port is never published to the host). Under rootless Podman the
// `ot-apps` bridge lives in the rootless network namespace, which host processes such as core
// cannot route into. So core runs one small relay inside that namespace
// (`podman unshare --rootless-netns node -e <relay>`): for each foreground container it listens
// on a Unix socket (mode 0600, in core's private run directory) and forwards connections to the
// container's `ot-apps` address. Unix sockets live in the filesystem, so core reaches them from
// the host namespace while the container port stays inside the namespace. The MCP client needs an
// HTTP URL, so core fronts each socket with an in-process proxy on an ephemeral 127.0.0.1 port
// that forwards only requests carrying the connection's app token (OT_APP_TOKEN): an app image
// that forgets to check the token is still unreachable to other local processes, and the
// endpoint disappears with core.
//
// The relay runs only while relayed containers do: it starts after the first one is up (so it
// joins the namespace that container lives in) and stops when the last one goes. Podman tears the
// rootless network namespace down when its last container stops, so a relay kept across that
// would forward into a stale namespace.
//
// On Linux the relay is the default and fails closed: an app whose MCP port cannot be relayed is
// not started. Only where no rootless network namespace exists (a remote podman client such as a
// Podman machine on macOS) or with an explicit `mcpAccess: 'auto'` is the port published on
// 127.0.0.1, guarded by the app token the SDK checks; `auto` retries the relay on later starts.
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
  /**
   * How core reaches a foreground container's MCP port: `relay` (never published; see above),
   * `publish` (a random 127.0.0.1 port), or `auto`: the relay on Linux when it starts, else
   * publish, retrying the relay on later starts. Default: `relay` on Linux, `auto` elsewhere (and
   * with a scripted `exec` but no `spawn`, which has no rootless network namespace: publish).
   */
  mcpAccess?: 'auto' | 'relay' | 'publish';
  /** `auto` only: how long after a failed relay start ports are published before retrying (default 60 s). */
  relayRetryMs?: number;
  /** Directory for the relay's Unix sockets (default `<dir of contextSocket>/app-mcp`, else a private temp dir). */
  relayDir?: string;
  /** Starts the relay process (default node:child_process spawn); tests run the relay without podman. */
  spawn?: typeof nodeSpawn;
  /** Node binary the relay runs with inside the rootless network namespace (default process.execPath). */
  nodeBin?: string;
  /** How long the relay may take to come up (default 20 s). */
  relayStartTimeoutMs?: number;
  /** How long a single relay open/close command may take before the relay is killed (default 15 s). */
  relayRpcTimeoutMs?: number;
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
  /**
   * How app MCP ports are reached (§2.2): `relay` (never published), `publish`, or `auto`, with
   * the reason the relay last failed to start while `auto` publishes instead (null otherwise).
   */
  mcpAccessState(): { mode: 'auto' | 'relay' | 'publish'; relayError: string | null };
}

const LABEL_APP = 'dev.opentruffle.app';
const LABEL_CONN = 'dev.opentruffle.connection';

const containerName = (appId: string, connectionId: string | null, suffix: string) =>
  `ot-app-${appId.replace(/[^a-zA-Z0-9_.-]/g, '-')}-${(connectionId ?? 'install').slice(0, 26)}${suffix}`;

// ---------------------------------------------------------------------------
// MCP relay (runs inside the rootless network namespace) and the authenticating loopback proxy
// ---------------------------------------------------------------------------

/**
 * The relay program, run with `node -e` inside `podman unshare --rootless-netns`. Commands arrive
 * as JSON lines on stdin and are answered on stdout with the same `req`. It exits when stdin
 * closes, so it never outlives core.
 *   {"op":"open","req","id","socket","host","port"}  listen on `socket`, forward to host:port
 *   {"op":"close","req","id"}                        stop listening, drop open connections
 */
export const MCP_RELAY_SCRIPT = `'use strict';
const net = require('node:net');
const fs = require('node:fs');
const readline = require('node:readline');
const servers = new Map();
const reply = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
process.stdout.on('error', () => process.exit(0));
const unlink = (p) => { try { fs.unlinkSync(p); } catch {} };
function close(id) {
  const s = servers.get(id);
  if (!s) return;
  servers.delete(id);
  s.server.close();
  for (const c of s.conns) c.destroy();
  unlink(s.socket);
}
function open(m) {
  close(m.id);
  unlink(m.socket);
  const conns = new Set();
  const server = net.createServer((c) => {
    const t = net.connect({ host: m.host, port: m.port });
    t.setTimeout(15000, () => t.destroy(new Error('connect timeout')));
    t.once('connect', () => t.setTimeout(0));
    conns.add(c);
    conns.add(t);
    const end = () => { c.destroy(); t.destroy(); conns.delete(c); conns.delete(t); };
    for (const s of [c, t]) { s.on('error', end); s.on('close', end); }
    c.pipe(t);
    t.pipe(c);
  });
  let listening = false;
  server.on('error', (e) => {
    if (!listening) reply({ req: m.req, error: String((e && e.message) || e) });
  });
  server.listen(m.socket, () => {
    listening = true;
    try { fs.chmodSync(m.socket, 0o600); } catch {}
    servers.set(m.id, { server, conns, socket: m.socket });
    reply({ req: m.req, ok: true });
  });
}
readline.createInterface({ input: process.stdin })
  .on('line', (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (!m || typeof m.id !== 'string') return;
    if (m.op === 'open') open(m);
    else if (m.op === 'close') { close(m.id); reply({ req: m.req, ok: true }); }
  })
  .on('close', () => { for (const id of [...servers.keys()]) close(id); process.exit(0); });
reply({ ready: true });
`;

interface McpRelay {
  /** False once the process exited or stop() was called. */
  readonly alive: boolean;
  open(id: string, socket: string, host: string, port: number): Promise<void>;
  close(id: string): Promise<void>;
  /** Called once when the relay process exits; returns an unsubscribe function. */
  onExit(fn: (detail: string) => void): () => void;
  stop(): void;
}

/**
 * The environment for the local podman that runs the relay. CONTAINER_HOST (set by core's unit
 * for its own podman calls) or CONTAINER_CONNECTION switch podman to remote mode, where
 * `podman unshare` does not exist: drop them so the relay uses this user's local podman.
 */
export function relayEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  delete out.CONTAINER_HOST;
  delete out.CONTAINER_CONNECTION;
  return out;
}

/** Start the relay with `argv` and wait for its ready line. */
function startMcpRelay(
  spawnFn: typeof nodeSpawn,
  argv: readonly [string, ...string[]],
  o: { timeoutMs: number; rpcTimeoutMs?: number | undefined; log?: Logger | undefined },
): Promise<McpRelay> {
  const [cmd, ...args] = argv;
  let child: ChildProcess;
  try {
    child = spawnFn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], env: relayEnv() });
  } catch (err) {
    return Promise.reject(new RunnerError(`cannot start the MCP relay: ${(err as Error).message}`));
  }
  const rpcTimeoutMs = o.rpcTimeoutMs ?? 15_000;
  let alive = true;
  let stopping = false;
  let stderr = '';
  let buf = '';
  let nextReq = 0;
  const pending = new Map<number, { resolve(): void; reject(e: Error): void; timer: NodeJS.Timeout }>();
  const exitFns = new Set<(detail: string) => void>();
  let onReady: ((err?: Error) => void) | null = null;

  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (d: string) => {
    stderr = tailText(stderr + d, 2000);
  });
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (d: string) => {
    buf += d;
    for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      let m: { ready?: boolean; req?: number; ok?: boolean; error?: string };
      try {
        m = JSON.parse(line) as typeof m;
      } catch {
        continue;
      }
      if (m.ready) {
        onReady?.();
        continue;
      }
      const p = typeof m.req === 'number' ? pending.get(m.req) : undefined;
      if (!p) continue;
      pending.delete(m.req as number);
      clearTimeout(p.timer);
      if (m.ok) p.resolve();
      else p.reject(new RunnerError(`MCP relay: ${m.error ?? 'request failed'}`));
    }
  });
  // stdin breaks when the relay exits; a late write must not crash core.
  child.stdin?.on('error', () => undefined);
  const exited = (detail: string) => {
    if (!alive) return;
    alive = false;
    const why = `${detail}${stderr.trim() ? `: ${stderr.trim()}` : ''}`;
    onReady?.(new RunnerError(`the MCP relay did not start (${why})`));
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(new RunnerError(`the MCP relay exited (${why})`));
    }
    pending.clear();
    if (stopping) o.log?.info('MCP relay stopped', { detail: why });
    else o.log?.warn('MCP relay exited', { detail: why });
    for (const fn of exitFns) fn(why);
    exitFns.clear();
  };
  child.on('error', (err) => exited(err.message));
  child.on('exit', (code, signal) => exited(signal ? `signal ${signal}` : `exit code ${code}`));

  const send = (cmd: { op: 'open' | 'close'; id: string } & Record<string, unknown>): Promise<void> =>
    new Promise((resolve, reject) => {
      const stdin = child.stdin;
      if (!alive || stopping || !stdin?.writable) {
        reject(new RunnerError('the MCP relay is not running'));
        return;
      }
      const req = nextReq++;
      const timer = setTimeout(() => {
        if (!pending.delete(req)) return;
        o.log?.warn('MCP relay command timed out; killing relay', { op: cmd.op, id: cmd.id });
        child.kill('SIGKILL');
        reject(new RunnerError(`MCP relay timed out handling ${cmd.op} after ${rpcTimeoutMs} ms`));
      }, rpcTimeoutMs);
      timer.unref();
      pending.set(req, { resolve, reject, timer });
      stdin.write(`${JSON.stringify({ ...cmd, req })}\n`);
    });

  const relay: McpRelay = {
    get alive() {
      return alive && !stopping;
    },
    open: (id, socket, host, port) => send({ op: 'open', id, socket, host, port }),
    close: (id) => send({ op: 'close', id }),
    onExit(fn) {
      if (!alive || stopping) {
        fn('not running');
        return () => undefined;
      }
      exitFns.add(fn);
      return () => {
        exitFns.delete(fn);
      };
    },
    stop() {
      if (!alive || stopping) return;
      stopping = true;
      // Nobody watches a relay that is being stopped on purpose.
      exitFns.clear();
      child.stdin?.end();
      const t = setTimeout(() => {
        if (alive) child.kill('SIGKILL');
      }, 2000);
      t.unref();
    },
  };
  return new Promise<McpRelay>((resolve, reject) => {
    const timer = setTimeout(() => {
      onReady = null;
      child.kill('SIGKILL');
      reject(
        new RunnerError(`the MCP relay did not start within ${o.timeoutMs} ms${stderr ? `: ${stderr.trim()}` : ''}`),
      );
    }, o.timeoutMs);
    onReady = (err) => {
      onReady = null;
      clearTimeout(timer);
      if (err) {
        reject(err);
        return;
      }
      // The relay must not keep core's event loop alive; it exits by itself when core does (its
      // stdin closes).
      child.unref();
      for (const s of [child.stdin, child.stdout, child.stderr]) (s as { unref?: () => void } | null)?.unref?.();
      resolve(relay);
    };
  });
}

/** Constant-time check of `Authorization: Bearer <token>`. */
function bearerMatches(header: string | undefined, token: string): boolean {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '');
  if (!m) return false;
  return timingSafeEqual(createHash('sha256').update(m[1]!).digest(), createHash('sha256').update(token).digest());
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authorization',
  'upgrade',
  'te',
  'transfer-encoding',
]);

function forwardHeaders(h: IncomingHttpHeaders, extra: OutgoingHttpHeaders = {}): OutgoingHttpHeaders {
  const connTokens = new Set<string>();
  const conn = h.connection;
  if (typeof conn === 'string') {
    for (const tok of conn.split(',')) {
      const t = tok.trim().toLowerCase();
      if (t) connTokens.add(t);
    }
  }
  const out: OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(h)) {
    if (v !== undefined && !HOP_BY_HOP.has(k) && !connTokens.has(k)) out[k] = v;
  }
  return { ...out, ...extra };
}

interface McpProxy {
  url(path: string): string;
  close(): Promise<void>;
}

/**
 * Core's loopback front for one relay socket: an HTTP proxy on 127.0.0.1:<ephemeral> that streams
 * requests and responses (SSE included) through the socket, refusing requests without the app
 * token. Fails closed when no app token is configured.
 */
async function startMcpProxy(o: { socketPath: string; token?: string | undefined; host: string }): Promise<McpProxy> {
  if (!o.token) {
    throw new RunnerError('app MCP proxy requires OT_APP_TOKEN');
  }
  const expectedToken = o.token;
  const agent = new Agent({ keepAlive: true });
  const server: Server = createServer((req, res) => {
    if (!bearerMatches(req.headers.authorization, expectedToken)) {
      res.writeHead(401, {
        'content-type': 'application/json',
        'www-authenticate': 'Bearer',
        connection: 'close',
      });
      res.end(JSON.stringify({ error: { code: 'unauthorized', message: 'app token required' } }));
      return;
    }
    const up = httpRequest(
      {
        socketPath: o.socketPath,
        agent,
        method: req.method,
        path: req.url,
        headers: forwardHeaders(req.headers, { host: o.host }),
      },
      (ur) => {
        res.writeHead(ur.statusCode ?? 502, forwardHeaders(ur.headers));
        ur.on('error', () => res.destroy());
        ur.pipe(res);
      },
    );
    up.on('error', (err) => {
      if (res.headersSent) {
        res.destroy(err);
        return;
      }
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ error: { code: 'bad_gateway', message: `app MCP server unreachable: ${err.message}` } }),
      );
    });
    // A client that goes away (an aborted SSE stream) ends the upstream request too.
    res.on('close', () => {
      if (!res.writableFinished) up.destroy();
    });
    req.pipe(up);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: (path) => `http://127.0.0.1:${port}${path}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
        agent.destroy();
      }),
  };
}

/** Wait until an HTTP server answers through the Unix socket (any status counts). */
async function waitForSocketHttp(
  socketPath: string,
  path: string,
  o: { timeoutMs: number; isAlive: () => boolean },
): Promise<void> {
  const deadline = Date.now() + o.timeoutMs;
  let delay = 50;
  for (;;) {
    if (!o.isAlive()) throw new RunnerError('the app exited before it accepted connections');
    const ok = await new Promise<boolean>((resolve) => {
      const r = httpRequest({ socketPath, path, method: 'GET', timeout: 2000 }, (res) => {
        res.resume();
        resolve(true);
      });
      r.on('timeout', () => r.destroy(new Error('timeout')));
      r.on('error', () => resolve(false));
      r.end();
    });
    if (ok) return;
    if (Date.now() > deadline) throw new RunnerError('the app did not listen on its MCP port in time');
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay * 2, 500);
  }
}

/** Create (or check) a private directory for the relay sockets: ours, a real directory, mode 0700. */
function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  const uid = process.getuid?.();
  if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) {
    throw new RunnerError(`refusing to use ${dir} for MCP relay sockets: not a directory owned by this user`);
  }
  if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

/** The container's address on `network` from `podman inspect` (NetworkSettings.Networks). */
export function parseContainerAddress(stdout: string, network: string): string | null {
  let nets: Record<string, { IPAddress?: string; GlobalIPv6Address?: string }> | null;
  try {
    nets = JSON.parse(stdout) as typeof nets;
  } catch {
    return null;
  }
  if (!nets || typeof nets !== 'object') return null;
  const pick = (n?: { IPAddress?: string; GlobalIPv6Address?: string }) => n?.IPAddress || n?.GlobalIPv6Address || null;
  return (
    pick(nets[network]) ??
    Object.values(nets)
      .map(pick)
      .find((a): a is string => !!a) ??
    null
  );
}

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
   * The loopback address the container's MCP port is published on, when the relay cannot run
   * (see the header): bound to 127.0.0.1, and every request must carry the connection's app token.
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

  // ---- MCP access: the relay in the rootless network namespace, or a published port ----------
  // A scripted podman (tests) has no rootless network namespace to relay from.
  const scripted = o.exec !== undefined && o.exec !== nodeExec && !o.spawn;
  const mcpAccess = o.mcpAccess ?? (process.platform === 'linux' && !scripted ? 'relay' : 'auto');
  const spawnFn = o.spawn ?? nodeSpawn;
  const relayDir =
    o.relayDir ??
    (o.contextSocket
      ? join(dirname(o.contextSocket), 'app-mcp')
      : join(tmpdir(), `opentruffle-app-mcp-${process.getuid?.() ?? 'user'}`));
  let relay: McpRelay | null = null;
  let relayStarting: Promise<McpRelay> | null = null;
  /** Foreground containers using each relay; the relay stops when its count drops to zero. */
  const relayUsers = new Map<McpRelay, number>();
  /** `auto`: why the relay last failed to start, and when to try again. */
  let relayUnavailable: string | null = null;
  let relayRetryAt = 0;

  const startRelay = async (): Promise<McpRelay> => {
    ensurePrivateDir(relayDir);
    // The local podman (no --url, no CONTAINER_HOST): `unshare` joins this user's rootless network
    // namespace, which the remote API cannot do.
    const r = await startMcpRelay(
      spawnFn,
      [bin, 'unshare', '--rootless-netns', o.nodeBin ?? process.execPath, '-e', MCP_RELAY_SCRIPT],
      { timeoutMs: o.relayStartTimeoutMs ?? 20_000, rpcTimeoutMs: o.relayRpcTimeoutMs, log },
    );
    log?.info('MCP relay started in the rootless network namespace', { dir: relayDir });
    return r;
  };

  /** The running relay (started when none runs), counted as used until `releaseRelay`. */
  const acquireRelay = async (): Promise<McpRelay> => {
    for (let attempt = 0; ; attempt++) {
      if (!relay?.alive) {
        relayStarting ??= startRelay()
          .then((r) => {
            relay = r;
            return r;
          })
          .finally(() => {
            relayStarting = null;
          });
        await relayStarting;
      }
      // Checked and counted in one synchronous step, so a release cannot stop it in between.
      const r = relay as McpRelay | null;
      if (r?.alive) {
        relayUsers.set(r, (relayUsers.get(r) ?? 0) + 1);
        return r;
      }
      if (attempt >= 1) throw new RunnerError('the MCP relay exited right after it started');
    }
  };

  const releaseRelay = (r: McpRelay) => {
    const n = (relayUsers.get(r) ?? 1) - 1;
    if (n > 0) {
      relayUsers.set(r, n);
      return;
    }
    relayUsers.delete(r);
    // The last relayed container is going: Podman may now remove the rootless network namespace,
    // so the next container gets a fresh relay inside the namespace it then lives in.
    if (relay === r) relay = null;
    r.stop();
  };

  /** `auto` only: whether to try the relay for this start (else the port is published). */
  const autoTriesRelay = () =>
    mcpAccess === 'auto' && process.platform === 'linux' && !scripted && Date.now() >= relayRetryAt;

  /** Short, fixed-length socket names: sun_path is limited to 104-108 bytes. */
  const relaySocketPath = (name: string) =>
    join(relayDir, `${createHash('sha256').update(name).digest('hex').slice(0, 16)}.sock`);

  const containerAddress = async (name: string, net: string): Promise<string> => {
    const r = await must(['inspect', '--format', '{{json .NetworkSettings.Networks}}', name], {}, 'inspect');
    const addr = parseContainerAddress(r.stdout.trim(), net);
    if (!addr) throw new RunnerError(`container ${name} has no address on network ${net}`);
    return addr;
  };

  return {
    kind: 'podman',

    async startForeground(spec: ForegroundSpec): Promise<ForegroundHandle> {
      const image = imageOf(spec);
      if (spec.egress === 'none') {
        throw new RunnerError(`${spec.appId}: foreground MCP apps cannot run with --network none`);
      }
      const name = containerName(spec.appId, spec.connectionId, '');
      const relayId = `${name}-${randomBytes(6).toString('hex')}`;
      const { args, env } = containerArgs(spec);
      const net = network;
      const runEnv = { ...env, OT_MCP_HOST: '0.0.0.0', OT_MCP_PORT: String(spec.port), OT_MCP_PATH: spec.path };
      const startContainer = async (publish: boolean) => {
        await must(
          [
            'run',
            '-d',
            '--replace',
            '--name',
            name,
            ...args,
            ...(publish ? ['--publish', `127.0.0.1::${spec.port}`] : []),
            '-e',
            'OT_MCP_HOST',
            '-e',
            'OT_MCP_PORT',
            '-e',
            'OT_MCP_PATH',
            image,
            ...(spec.command ?? []),
          ],
          { env: runEnv, timeoutMs: 120_000 },
          'run',
        );
      };
      // §2.2: through the relay the MCP port is never published; without it, loopback only, on a
      // random host port read back with `podman port`. Both `relay` and `auto` start the container
      // first so the rootless network namespace exists before `podman unshare --rootless-netns`
      // joins it; in `auto` mode, if the relay cannot start, the container is restarted published.
      let viaRelay: McpRelay | null = null;
      let useRelay = mcpAccess === 'relay' || autoTriesRelay();
      let released = false;
      const release = () => {
        if (released || !viaRelay) return;
        released = true;
        releaseRelay(viaRelay);
      };
      await startContainer(!useRelay);
      let alive = true;
      let stopped = false;
      let monitor: NodeJS.Timeout | undefined;
      let proxy: McpProxy | null = null;
      let relayOpen = false;
      let unwatchRelay: () => void = () => undefined;
      const exitFns: ((i: { code: number | null; stderrTail: string }) => void)[] = [];
      /** Tear down core's side of the MCP access: the loopback proxy, the relay socket and our use of the relay. */
      const closeAccess = async () => {
        unwatchRelay();
        const p = proxy;
        proxy = null;
        await p?.close();
        if (relayOpen) {
          relayOpen = false;
          if (viaRelay?.alive) await viaRelay.close(relayId).catch(() => undefined);
        }
        release();
      };
      const stop = async () => {
        if (stopped) return;
        stopped = true;
        alive = false;
        clearInterval(monitor);
        await closeAccess();
        await podman(['rm', '--force', '--time', '10', name], { timeoutMs: 60_000 });
      };
      /** The server is gone on its own: report it once so the next use starts it again. */
      const died = (info: { code: number | null; stderrTail: string }) => {
        if (stopped || !alive) return;
        alive = false;
        clearInterval(monitor);
        void closeAccess();
        for (const fn of exitFns) fn(info);
      };
      /** Notice a container that died on its own (crash, OOM kill) so the next use restarts it. */
      const watch = () => {
        monitor = setInterval(() => {
          void isRunning(name)
            .then(async (running) => {
              if (running || stopped || !alive) return;
              clearInterval(monitor);
              const st = await podman(['inspect', '--format', '{{.State.ExitCode}}', name]);
              const logs = await podman(['logs', '--tail', '50', name]);
              const code = st.code === 0 ? Number(st.stdout.trim()) : null;
              log?.warn('app container exited', { app: spec.appId, connection: spec.connectionId, code });
              died({ code, stderrTail: tailText(`${logs.stdout}${logs.stderr}`) });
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
        const internalUrl = `http://${name}:${spec.port}${spec.path}`;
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
        const timeoutMs = o.startTimeoutMs ?? 30_000;
        let url: string;
        try {
          if (useRelay) {
            try {
              // Acquired now that the container runs: the relay joins the namespace it lives in.
              viaRelay = await acquireRelay();
              relayUnavailable = null;
            } catch (err) {
              if (mcpAccess !== 'auto') throw err;
              relayUnavailable = (err as Error).message;
              relayRetryAt = Date.now() + (o.relayRetryMs ?? 60_000);
              log?.error('MCP relay unavailable; publishing this app MCP port on 127.0.0.1 instead', {
                app: spec.appId,
                reason: relayUnavailable,
              });
              useRelay = false;
              await podman(['rm', '--force', '--time', '10', name], { timeoutMs: 60_000 });
              await startContainer(true);
            }
          }
          if (useRelay) {
            const address = await containerAddress(name, net);
            const r = viaRelay!;
            const socketPath = relaySocketPath(relayId);
            await r.open(relayId, socketPath, address, spec.port);
            relayOpen = true;
            await waitForSocketHttp(socketPath, spec.path, { timeoutMs, isAlive: () => running && r.alive });
            proxy = await startMcpProxy({ socketPath, token: spec.env.OT_APP_TOKEN, host: `${name}:${spec.port}` });
            url = proxy.url(spec.path);
            if (!r.alive) throw new RunnerError('the MCP relay exited during startup');
            unwatchRelay = r.onExit((detail) => {
              log?.warn('app MCP endpoint lost with the relay', { app: spec.appId, connection: spec.connectionId });
              died({ code: null, stderrTail: `the MCP relay exited (${detail})` });
            });
          } else {
            const addr = await publishedAddress(name, spec.port);
            url = `http://${addr.host.includes(':') ? `[${addr.host}]` : addr.host}:${addr.port}${spec.path}`;
            const wait =
              o.waitReady ?? ((u: string, w: { timeoutMs: number; isAlive: () => boolean }) => waitForHttp(u, w));
            await wait(url, { timeoutMs, isAlive: () => running });
          }
        } finally {
          clearInterval(poll);
        }
        log?.info('app container started', {
          app: spec.appId,
          connection: spec.connectionId,
          name,
          mcp: useRelay ? 'relay' : 'published',
        });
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

    mcpAccessState: () => ({ mode: mcpAccess, relayError: relayUnavailable }),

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
