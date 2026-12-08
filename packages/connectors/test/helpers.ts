import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ConnectionCtx,
  ContextItemDraft,
  ContextSink,
  Logger,
  Tool,
  ToolCtx,
  ToolResult,
} from '@opentruffle/shared';

const here = new URL('.', import.meta.url).pathname;

export const fixture = (name: string): string => readFileSync(join(here, 'fixtures', name), 'utf8');
export const fixtureJson = <T = unknown>(name: string): T => JSON.parse(fixture(name)) as T;

export function silentLogger(): Logger & { lines: { level: string; msg: string; fields?: unknown }[] } {
  const lines: { level: string; msg: string; fields?: unknown }[] = [];
  const mk =
    (level: string) =>
    (msg: string, fields?: Record<string, unknown>): void => {
      lines.push({ level, msg, fields });
    };
  const log = {
    level: 'debug' as const,
    lines,
    trace: mk('trace'),
    debug: mk('debug'),
    info: mk('info'),
    warn: mk('warn'),
    error: mk('error'),
    child: () => log,
  };
  return log;
}

export interface Call {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: string | undefined;
}

export type Route = (req: Call) => Response | Promise<Response> | undefined;

/** A fetch that answers from routes (first non-undefined wins) and records every call. */
export function fakeFetch(...routes: Route[]): typeof fetch & { calls: Call[] } {
  const calls: Call[] = [];
  const f = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const headers: Record<string, string> = {};
    new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).forEach((v, k) => {
      headers[k] = v;
    });
    let body: string | undefined;
    if (typeof init?.body === 'string') body = init.body;
    else if (init?.body instanceof URLSearchParams) body = init.body.toString();
    else if (input instanceof Request) body = await input.text();
    const call: Call = {
      method: (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase(),
      url,
      headers,
      body,
    };
    calls.push(call);
    if (init?.signal?.aborted) throw init.signal.reason ?? new DOMException('aborted', 'AbortError');
    for (const r of routes) {
      const res = await r(call);
      if (res) return res;
    }
    return new Response(`no route for ${call.method} ${url.href}`, { status: 599 });
  };
  return Object.assign(f as typeof fetch, { calls });
}

/** Route helper: match host+path (string prefix or regex on `host + pathname`) and method. */
export function on(
  method: string,
  match: string | RegExp,
  respond: (req: Call) => Response | Promise<Response>,
): Route {
  return (req) => {
    if (req.method !== method) return undefined;
    const target = `${req.url.host}${req.url.pathname}`;
    const ok = typeof match === 'string' ? target === match : match.test(target);
    return ok ? respond(req) : undefined;
  };
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

export const text = (body: string, contentType: string, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(body, { status, headers: { 'content-type': contentType, ...headers } });

export interface FakeConn extends ConnectionCtx {
  authFailures: (string | undefined)[];
  cursorValue: string | undefined;
}

export function fakeConn(o: {
  appId?: string;
  connectionId?: string;
  label?: string;
  secrets?: Record<string, string | undefined>;
  cursor?: string;
  fetch?: typeof fetch;
  dataDir?: string;
}): FakeConn {
  const secrets = { ...o.secrets };
  const conn: FakeConn = {
    appId: o.appId ?? 'dev.opentruffle.test',
    connectionId: o.connectionId ?? 'conn-1',
    label: o.label ?? 'default',
    authFailures: [],
    cursorValue: o.cursor,
    async secret(key) {
      return secrets[key];
    },
    cursor: {
      get: () => conn.cursorValue,
      set: (v) => {
        conn.cursorValue = v;
      },
    },
    authFailed(detail) {
      conn.authFailures.push(detail);
    },
    dataDir: o.dataDir ?? mkdtempSync(join(tmpdir(), 'ot-conn-')),
    log: silentLogger(),
    fetch: o.fetch ?? fakeFetch(),
  };
  return conn;
}

export function fakeSink(): ContextSink & { items: ContextItemDraft[] } {
  const items: ContextItemDraft[] = [];
  return {
    items,
    async submit(item) {
      items.push(item);
    },
  };
}

export function toolCtx(o: { signal?: AbortSignal } = {}): ToolCtx & { progressed: string[] } {
  const progressed: string[] = [];
  return {
    runId: 'run-1',
    threadId: 0,
    trigger: 'user',
    signal: o.signal ?? new AbortController().signal,
    progress: (m) => progressed.push(m),
    progressed,
  } as ToolCtx & { progressed: string[] };
}

export function tool(tools: Tool[], name: string): Tool {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name} in ${tools.map((x) => x.name).join(', ')}`);
  return t;
}

export async function run(tools: Tool[], name: string, args: unknown = {}, ctx = toolCtx()): Promise<ToolResult> {
  return tool(tools, name).execute(args, ctx);
}
