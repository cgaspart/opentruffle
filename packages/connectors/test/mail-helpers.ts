import { spawnSync } from 'node:child_process';
import type { ConnectionCtx, ContextItemDraft, ContextSink, Logger, ToolCtx, ToolResult } from '@opentruffle/shared';
import { MockAgent, fetch as undiciFetch } from 'undici';

export const silentLog: Logger = {
  level: 'silent',
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return silentLog;
  },
};

export interface FakeConn extends ConnectionCtx {
  secrets: Record<string, string | undefined>;
  authFailures: (string | undefined)[];
  stored: { cursor: string | undefined };
}

export function fakeConn(o: {
  appId: string;
  secrets?: Record<string, string | undefined>;
  cursor?: string;
  fetch?: typeof fetch;
  label?: string;
}): FakeConn {
  const secrets = { ...(o.secrets ?? {}) };
  const stored = { cursor: o.cursor };
  const authFailures: (string | undefined)[] = [];
  return {
    appId: o.appId,
    connectionId: 'conn-1',
    label: o.label ?? 'work',
    secrets,
    authFailures,
    stored,
    async secret(key) {
      return secrets[key];
    },
    cursor: {
      get: () => stored.cursor,
      set: (v) => {
        stored.cursor = v;
      },
    },
    authFailed(detail) {
      authFailures.push(detail);
    },
    dataDir: '/tmp/ot-connectors-test',
    log: silentLog,
    fetch: o.fetch ?? (globalThis.fetch as typeof fetch),
  };
}

export function memorySink(): ContextSink & { items: ContextItemDraft[] } {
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
    progressed,
    progress(msg) {
      progressed.push(msg);
    },
  } as ToolCtx & { progressed: string[] };
}

/** An undici MockAgent plus a `fetch` bound to it (no real network). */
export function mockHttp() {
  const agent = new MockAgent();
  agent.disableNetConnect();
  const f = ((input: string | URL | Request, init?: RequestInit) =>
    undiciFetch(input as string, { ...(init as object), dispatcher: agent })) as unknown as typeof fetch;
  return { agent, fetch: f };
}

export async function call(
  tools: { name: string; execute(a: unknown, c: ToolCtx): Promise<ToolResult> }[],
  name: string,
  args: unknown,
  ctx = toolCtx(),
) {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t.execute(args, ctx);
}

export const json = (body: unknown) => ({
  data: JSON.stringify(body),
  responseOptions: { headers: { 'content-type': 'application/json' } },
});

/** Container tier (§7.1): only with OT_CONTAINER_TESTS=1 and a working docker. */
export const containerTests =
  !!process.env.OT_CONTAINER_TESTS && spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
