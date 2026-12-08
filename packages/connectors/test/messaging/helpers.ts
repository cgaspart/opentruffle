/**
 * Test harness for the messaging connectors: an undici MockAgent standing in for the Slack,
 * Telegram and Discord APIs (routed through `ConnectionCtx.fetch`), a recording ContextSink and a
 * ConnectionCtx with an in-memory cursor and vault.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemoryLogger } from '@opentruffle/kernel';
import type { ConnectionCtx, ContextItemDraft, ContextSink, ToolCtx, ToolResult } from '@opentruffle/shared';
import { MockAgent, fetch as undiciFetch } from 'undici';

export const FIXTURES = join(import.meta.dirname, 'fixtures');

export function fixture<T = unknown>(path: string): T {
  return JSON.parse(readFileSync(join(FIXTURES, path), 'utf8')) as T;
}

export interface MockRequest {
  method: string;
  path: string;
  url: URL;
  body: string;
  headers: Record<string, string>;
  /** JSON body, or form fields for url-encoded bodies. */
  params: Record<string, unknown>;
}

export interface MockReply {
  status?: number;
  json?: unknown;
  headers?: Record<string, string>;
}

export type Handler = (req: MockRequest) => MockReply | undefined;

function headerRecord(h: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!h) return out;
  if (Array.isArray(h)) {
    for (let i = 0; i + 1 < h.length; i += 2) out[String(h[i]).toLowerCase()] = String(h[i + 1]);
    return out;
  }
  if (typeof (h as Headers).forEach === 'function' && !(h as object).constructor?.name?.includes('Object')) {
    (h as Headers).forEach((v, k) => {
      out[k.toLowerCase()] = v;
    });
    return out;
  }
  for (const [k, v] of Object.entries(h as Record<string, unknown>)) out[k.toLowerCase()] = String(v);
  return out;
}

function parseBody(body: string, headers: Record<string, string>): Record<string, unknown> {
  if (!body) return {};
  const type = headers['content-type'] ?? '';
  if (type.includes('application/x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(body));
  try {
    return JSON.parse(body) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export interface MockHttp {
  agent: MockAgent;
  fetch: typeof fetch;
  /** Every request seen, in order. */
  requests: MockRequest[];
  /** Route all requests to `origin` through `handler` (undefined → 404). */
  route(origin: string, handler: Handler): void;
  close(): Promise<void>;
}

export function mockHttp(): MockHttp {
  const agent = new MockAgent();
  agent.disableNetConnect();
  const requests: MockRequest[] = [];
  const f = ((input: unknown, init?: Record<string, unknown>) =>
    // biome-ignore lint/suspicious/noExplicitAny: bridging the global and undici fetch types
    undiciFetch(input as any, { ...(init as any), dispatcher: agent })) as unknown as typeof fetch;
  return {
    agent,
    fetch: f,
    requests,
    route(origin, handler) {
      agent
        .get(origin)
        .intercept({ path: () => true, method: () => true })
        .reply((opts) => {
          const url = new URL(opts.path, origin);
          const headers = headerRecord(opts.headers);
          const body = typeof opts.body === 'string' ? opts.body : opts.body ? String(opts.body) : '';
          const req: MockRequest = {
            method: opts.method,
            path: decodeURIComponent(url.pathname),
            url,
            body,
            headers,
            params: parseBody(body, headers),
          };
          requests.push(req);
          const r = handler(req) ?? { status: 404, json: { message: `no fixture for ${req.method} ${req.path}` } };
          if (r.status === 204) return { statusCode: 204, data: '' };
          return {
            statusCode: r.status ?? 200,
            data: JSON.stringify(r.json ?? {}),
            responseOptions: { headers: { 'content-type': 'application/json', ...(r.headers ?? {}) } },
          };
        })
        .persist();
    },
    close: () => agent.close(),
  };
}

export interface FakeConn extends ConnectionCtx {
  authFailures: string[];
  cursorValue(): string | undefined;
  logs: ReturnType<typeof createMemoryLogger>['records'];
}

export function fakeConn(o: {
  appId: string;
  fetch: typeof fetch;
  secrets?: Record<string, string>;
  cursor?: string;
  dataDir?: string;
  label?: string;
}): FakeConn {
  let cursor = o.cursor;
  const authFailures: string[] = [];
  const { log, records } = createMemoryLogger('debug');
  return {
    appId: o.appId,
    connectionId: 'conn-1',
    label: o.label ?? 'work',
    async secret(key) {
      return o.secrets?.[key];
    },
    cursor: {
      get: () => cursor,
      set: (v) => {
        cursor = v;
      },
    },
    authFailed(detail) {
      authFailures.push(detail ?? '');
    },
    dataDir: o.dataDir ?? '/nonexistent',
    log,
    fetch: o.fetch,
    authFailures,
    cursorValue: () => cursor,
    logs: records,
  };
}

export function recordingSink(): ContextSink & { items: ContextItemDraft[] } {
  const items: ContextItemDraft[] = [];
  return {
    items,
    async submit(item) {
      items.push(item);
    },
  };
}

export function toolCtx(signal: AbortSignal = new AbortController().signal): ToolCtx & { progressed: string[] } {
  const progressed: string[] = [];
  return {
    runId: 'run-1',
    threadId: 0,
    trigger: 'user',
    signal,
    progress: (m) => progressed.push(m),
    progressed,
  };
}

export function tempDir(): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), 'ot-connectors-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export async function callTool(
  tools: { name: string; execute(args: unknown, ctx: ToolCtx): Promise<ToolResult> }[],
  name: string,
  args: unknown,
  ctx: ToolCtx = toolCtx(),
): Promise<ToolResult> {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.execute(args, ctx);
}

/** A sleep that records waits and resolves immediately. */
export function instantSleep(): { sleep: (ms: number) => Promise<void>; waits: number[] } {
  const waits: number[] = [];
  return {
    waits,
    sleep: async (ms: number) => {
      waits.push(ms);
    },
  };
}
