import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import type {
  AttachmentMeta,
  AttachmentPut,
  AttachmentWriter,
  ConnectionCtx,
  ContextItemDraft,
  ContextSink,
  Logger,
  ToolCtx,
  ToolResult,
} from '@opentruffle/shared';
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

export interface FakeAttachmentStore extends AttachmentWriter {
  metas: Map<string, AttachmentMeta>;
  blobs: Map<string, Uint8Array>;
  readCalls: string[];
  /** Seed an attachment with optional synthetic `metaBytes` or `dropBlob` for testing error paths without huge buffers. */
  seed(bytes: Uint8Array, o?: AttachmentPut & { id?: string; metaBytes?: number; dropBlob?: boolean }): AttachmentMeta;
}

export function fakeAttachments(): FakeAttachmentStore {
  const metas = new Map<string, AttachmentMeta>();
  const blobs = new Map<string, Uint8Array>();
  const readCalls: string[] = [];
  const seed: FakeAttachmentStore['seed'] = (bytes, o = {}) => {
    const id = o.id ?? createHash('sha256').update(bytes).digest('hex');
    const copy = new Uint8Array(bytes);
    const meta: AttachmentMeta = {
      id,
      mime: o.mime ?? 'application/octet-stream',
      bytes: o.metaBytes ?? copy.byteLength,
      filename: o.filename ?? null,
      caption: o.caption ?? null,
      thumb_id: null,
      created_at: 1,
    };
    metas.set(id, meta);
    if (!o.dropBlob) blobs.set(id, copy);
    return meta;
  };
  return {
    metas,
    blobs,
    readCalls,
    seed,
    async put(bytes, o) {
      return seed(bytes, o);
    },
    async putFile() {
      throw new Error('putFile not implemented in fakeAttachments');
    },
    get(id) {
      return metas.get(id);
    },
    read(id, o) {
      readCalls.push(id);
      const b = blobs.get(id);
      if (!b) return null;
      if (o?.maxBytes !== undefined && b.byteLength > o.maxBytes) {
        throw new Error(`attachment ${id} exceeds maxBytes (${b.byteLength} > ${o.maxBytes})`);
      }
      return b;
    },
  };
}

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
  attachments?: AttachmentWriter;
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
    ...(o.attachments ? { attachments: o.attachments } : {}),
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

/** Normalize a PostalMime attachment content payload into a Node Buffer. */
export function attBuffer(content: string | ArrayBuffer | Uint8Array): Buffer {
  if (typeof content === 'string') return Buffer.from(content, 'utf8');
  if (content instanceof ArrayBuffer) return Buffer.from(content);
  return Buffer.from(content.buffer, content.byteOffset, content.byteLength);
}

/** Container tier (§7.1): only with OT_CONTAINER_TESTS=1 and a working docker. */
export const containerTests =
  !!process.env.OT_CONTAINER_TESTS && spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
