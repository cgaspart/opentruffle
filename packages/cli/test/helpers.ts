import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { API_PREFIX, type Node, type RouteKey, routes } from '@opentruffle/shared';
import { z } from 'zod';
import type { CliDeps, CommandResult } from '../src/context.js';
import { InterruptHub, scriptedIo } from '../src/io.js';
import { run } from '../src/main.js';

/**
 * A fake core built from the shared route table: every request is matched against `routes`
 * (method + path pattern under /api), its body is validated with the route's zod schema (400 on
 * a mismatch, like the real server), auth is enforced per the route's `auth`, and handler
 * responses are validated against the route's response schema so a test cannot drift from the
 * contract either.
 */

export interface FakeRequest {
  key: RouteKey;
  params: Record<string, string>;
  query: URLSearchParams;
  body: unknown;
  rawBody: Buffer;
  headers: IncomingMessage['headers'];
}

export type SseScript =
  | { id?: string; event: string; data: unknown }[]
  | ((res: ServerResponse) => void | Promise<void>);

export type HandlerResult =
  | { status?: number; json?: unknown; headers?: Record<string, string | string[]> }
  | { sse: SseScript }
  | { raw: Buffer | string; status?: number; contentType?: string };

export type Handler = (req: FakeRequest) => HandlerResult | Promise<HandlerResult>;

export interface FakeCoreOptions {
  handlers?: Partial<Record<RouteKey, Handler>>;
  /** Bearer key accepted for authenticated routes (default `test-key`). */
  apiKey?: string;
  /**
   * Raw handling for requests outside the route table (/v1, /mcp) and for table routes without a
   * typed handler: return true when handled. Unhandled requests get the server's generic
   * "no route for" 404, like a core that does not mount the route.
   */
  extra?: (req: IncomingMessage, res: ServerResponse, body: Buffer) => boolean | Promise<boolean>;
  /** Listen on a unix socket instead of TCP. */
  socketPath?: string;
  /** Serve HTTPS with this key and certificate (PEM) instead of plain HTTP. */
  tls?: { key: string | Buffer; cert: string | Buffer };
}

export interface FakeCore {
  url: string;
  calls: FakeRequest[];
  callsTo(key: RouteKey): FakeRequest[];
  close(): Promise<void>;
  server: Server;
}

interface Compiled {
  key: RouteKey;
  method: string;
  re: RegExp;
  names: string[];
}

const compiled: Compiled[] = (Object.entries(routes) as [RouteKey, (typeof routes)[RouteKey]][]).map(([key, r]) => {
  const names: string[] = [];
  const re = new RegExp(
    `^${API_PREFIX}${r.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:([a-zA-Z_]+)/g, (_, n: string) => {
      names.push(n);
      return '([^/]+)';
    })}$`,
  );
  return { key, method: r.method, re, names };
});
// Literal segments win over parameters (`/apps/catalog` before `/apps/:id`).
compiled.sort((a, b) => a.names.length - b.names.length);

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string | string[]> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

const apiError = (res: ServerResponse, status: number, code: string, message: string) =>
  sendJson(res, status, { error: { code, message } });

export function sseFrame(f: { id?: string; event: string; data: unknown }): string {
  return `${f.id ? `id: ${f.id}\n` : ''}event: ${f.event}\ndata: ${JSON.stringify(f.data)}\n\n`;
}

export async function startFakeCore(o: FakeCoreOptions = {}): Promise<FakeCore> {
  const apiKey = o.apiKey ?? 'test-key';
  const calls: FakeRequest[] = [];
  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const rawBody = Buffer.concat(chunks);
    const url = new URL(req.url ?? '/', 'http://fake');
    try {
      if (!url.pathname.startsWith(`${API_PREFIX}/`)) {
        if (o.extra && (await o.extra(req, res, rawBody))) return;
        return apiError(res, 404, 'not_found', `no route for ${req.method} ${url.pathname}`);
      }
      const hit = compiled.find((c) => c.method === req.method && c.re.test(url.pathname));
      if (!hit) {
        if (o.extra && (await o.extra(req, res, rawBody))) return;
        return apiError(res, 404, 'not_found', `no route for ${req.method} ${url.pathname}`);
      }
      if (!o.handlers?.[hit.key] && o.extra) {
        // No typed handler: the raw hook may answer (an older core's shapes, odd statuses).
        if (await o.extra(req, res, rawBody)) return;
        return apiError(res, 404, 'not_found', `no route for ${req.method} ${url.pathname}`);
      }
      const route = routes[hit.key] as (typeof routes)[RouteKey] & {
        body?: z.ZodType;
        response?: z.ZodType;
        status?: number;
        bodyKind?: string;
        responseKind?: string;
      };
      const m = hit.re.exec(url.pathname)!;
      const params = Object.fromEntries(hit.names.map((n, i) => [n, decodeURIComponent(m[i + 1]!)]));
      if (route.auth !== 'none') {
        const auth = req.headers.authorization;
        const cookie = req.headers.cookie;
        if (auth !== `Bearer ${apiKey}` && !cookie?.includes('ot_session=')) {
          return apiError(res, 401, 'unauthorized', 'authentication required');
        }
      }
      let body: unknown;
      if (route.body && route.bodyKind !== 'multipart') {
        let json: unknown;
        try {
          json = rawBody.length ? JSON.parse(rawBody.toString('utf8')) : undefined;
        } catch {
          return apiError(res, 400, 'bad_request', 'body is not JSON');
        }
        const parsed = route.body.safeParse(json);
        if (!parsed.success) return apiError(res, 400, 'validation', z.prettifyError(parsed.error));
        body = parsed.data;
      }
      const fr: FakeRequest = { key: hit.key, params, query: url.searchParams, body, rawBody, headers: req.headers };
      calls.push(fr);
      const handler = o.handlers?.[hit.key];
      if (!handler) {
        // Like a core that does not mount the route (the server's generic 404).
        return apiError(
          res,
          404,
          'not_found',
          `no route for ${req.method} ${url.pathname} (${hit.key} is not implemented by this fake)`,
        );
      }
      const out = await handler(fr);
      if ('sse' in out) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
        res.flushHeaders();
        if (typeof out.sse === 'function') await out.sse(res);
        else {
          for (const f of out.sse) res.write(sseFrame(f));
          res.end();
        }
        return;
      }
      if ('raw' in out) {
        res.writeHead(out.status ?? 200, { 'content-type': out.contentType ?? 'application/octet-stream' });
        return res.end(out.raw);
      }
      const status = out.status ?? route.status ?? 200;
      if (status >= 200 && status < 300 && route.response) {
        const check = route.response.safeParse(out.json);
        if (!check.success) {
          throw new Error(`fake handler for ${hit.key} returned a non-contract body: ${z.prettifyError(check.error)}`);
        }
      }
      sendJson(res, status, out.json ?? {}, out.headers);
    } catch (err) {
      if (!res.headersSent) apiError(res, 500, 'internal', (err as Error).message);
      else res.end();
    }
  };
  const server: Server = o.tls
    ? createHttpsServer({ key: o.tls.key, cert: o.tls.cert }, (req, res) => void handler(req, res))
    : createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => {
    if (o.socketPath) server.listen(o.socketPath, resolve);
    else server.listen(0, '127.0.0.1', resolve);
  });
  const url = o.socketPath
    ? `unix:${o.socketPath}`
    : `${o.tls ? 'https' : 'http'}://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    calls,
    server,
    callsTo: (key) => calls.filter((c) => c.key === key),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// ---- Fixtures ---------------------------------------------------------------------------------

let nextNodeId = 100;
export function node(p: Partial<Node> & Pick<Node, 'role' | 'kind'>): Node {
  return {
    id: nextNodeId++,
    thread_id: 0,
    run_id: 'run-1',
    content: '',
    data: null,
    reply_to: null,
    status: 'ok',
    pending_user_response: false,
    covers_from: null,
    covers_to: null,
    tokens: null,
    source_app: null,
    source_uri: null,
    occurred_at: null,
    created_at: 1_765_000_000_000,
    ...p,
  };
}

export const runStatus = (status: string, extra: Record<string, unknown> = {}) => ({
  event: 'run.status',
  data: { run_id: 'run-1', thread_id: 0, trigger: 'user', status, ...extra },
});

// ---- Running ot -----------------------------------------------------------------------------------

export interface TestEnv {
  dir: string;
  deps: CliDeps;
  io: ReturnType<typeof scriptedIo>;
  ran: { cmd: string; args: string[] }[];
  cleanup(): void;
}

export function testEnv(
  o: {
    env?: Record<string, string>;
    answers?: string[];
    stdin?: string;
    tty?: boolean;
    run?: (cmd: string, args: string[]) => CommandResult | Promise<CommandResult>;
    fetch?: typeof fetch;
    hooks?: Record<string, unknown>;
    uid?: number;
    /** opentruffle.toml contents (data_dir defaults to <dir>/data). */
    toml?: string;
  } = {},
): TestEnv {
  const dir = mkdtempSync(join(tmpdir(), 'ot-cli-test-'));
  mkdirSync(join(dir, 'data'), { recursive: true });
  writeFileSync(join(dir, 'opentruffle.toml'), o.toml ?? '');
  const io = scriptedIo({
    ...(o.answers ? { answers: o.answers } : {}),
    ...(o.stdin !== undefined ? { stdin: o.stdin } : {}),
    ...(o.tty !== undefined ? { tty: o.tty } : {}),
  });
  const ran: TestEnv['ran'] = [];
  const deps: CliDeps = {
    io,
    env: {
      HOME: dir,
      OT_CLI_CONFIG: join(dir, 'cli.json'),
      OT_CONFIG: join(dir, 'opentruffle.toml'),
      OT_DATA_DIR: join(dir, 'data'),
      ...o.env,
    },
    cwd: dir,
    interrupts: new InterruptHub(),
    now: () => Date.now(),
    sleep: (ms, signal) =>
      new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        const t = setTimeout(resolve, Math.min(ms, 20));
        signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(t);
            reject(signal.reason);
          },
          { once: true },
        );
      }),
    run: async (cmd, args) => {
      ran.push({ cmd, args });
      return o.run ? o.run(cmd, args) : { code: 0, stdout: '', stderr: '' };
    },
    fetch: o.fetch ?? globalThis.fetch,
    hostname: 'testhost',
    uid: o.uid ?? 1000,
    sysRoot: join(dir, 'sysroot'),
    version: '1.2.3-test',
    ...(o.hooks ? { hooks: o.hooks } : {}),
  };
  return { dir, deps, io, ran, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export async function ot(t: TestEnv, ...argv: string[]) {
  const before = { out: t.io.out.text.length, err: t.io.errOut.text.length };
  const code = await run(argv, t.deps);
  const out = t.io.out.text.slice(before.out);
  const err = t.io.errOut.text.slice(before.err);
  return {
    code,
    out,
    err,
    json: <T = Record<string, unknown>>() => JSON.parse(out) as T,
  };
}
