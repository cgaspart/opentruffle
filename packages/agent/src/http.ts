import {
  type ApiError,
  type BusEvent,
  type EventBus,
  type Logger,
  routes,
  TERMINAL_RUN_STATUSES,
  type Thread,
} from '@opentruffle/shared';
import { type Context, Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import { ApprovalError } from './approvals.js';
import { type AttachmentStore, MAX_ATTACHMENT_BYTES } from './attachments.js';
import type { NodeStore } from './nodes.js';
import type { RunManager } from './run-manager.js';
import type { RunStore } from './runs.js';
import type { Search } from './search.js';
import { isBuiltinThread, ThreadError, type ThreadStore } from './threads.js';
import { AgentError, errorMessage } from './util.js';

export interface AgentHttpDeps {
  bus: EventBus;
  log: Logger;
  threads: ThreadStore;
  nodes: NodeStore;
  runs: RunStore;
  manager: RunManager;
  attachments: AttachmentStore;
  search: Search;
  createSide(input: { parent_node_id?: number; title?: string }): Thread;
}

class HttpError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

const apiError = (code: string, message: string, details?: unknown): ApiError => ({
  error: { code, message, ...(details !== undefined ? { details } : {}) },
});

function fail(status: ContentfulStatusCode, code: string, message: string, details?: unknown): Response {
  return new Response(JSON.stringify(apiError(code, message, details)), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function parse<S extends z.ZodType>(schema: S, value: unknown, what: string): z.infer<S> {
  const r = schema.safeParse(value);
  if (!r.success) throw new HttpError(400, `invalid_${what}`, `invalid ${what}`, r.error.issues);
  return r.data;
}

async function jsonBody(c: Context): Promise<unknown> {
  const text = await c.req.text();
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpError(400, 'invalid_json', 'request body must be JSON');
  }
}

/** Map domain errors to API errors; anything else is a 500 handled by the server. */
async function handle(fn: () => Promise<Response> | Response): Promise<Response> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof HttpError) return fail(err.status, err.code, err.message, err.details);
    if (err instanceof ThreadError || err instanceof ApprovalError || err instanceof AgentError) {
      const status = err.code === 'not_found' ? 404 : err.code === 'conflict' ? 409 : 400;
      return fail(status, err.code, err.message);
    }
    if (err instanceof z.ZodError) return fail(400, 'validation_error', 'invalid request', err.issues);
    throw err;
  }
}

const ReadBody = z.object({ node_id: z.number().int().optional() });

const RUN_EVENT_TYPES = new Set([
  'node.created',
  'node.delta',
  'node.completed',
  'node.updated',
  'run.status',
  'approval.created',
  'approval.decided',
]);

function eventRunId(e: BusEvent): string | null | undefined {
  switch (e.type) {
    case 'node.created':
    case 'node.completed':
    case 'node.updated':
      return e.payload.node.run_id;
    case 'node.delta':
    case 'run.status':
      return e.payload.run_id;
    case 'approval.created':
    case 'approval.decided':
      return e.payload.approval.run_id;
    default:
      return undefined;
  }
}

/** Raster images, audio and video a browser renders passively (no script, no active content). */
const PASSIVE_INLINE = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/heic',
  'image/heif',
  'image/bmp',
  'audio/webm',
  'audio/ogg',
  'audio/wav',
  'audio/mpeg',
  'audio/mp4',
  'audio/aac',
  'audio/flac',
  'video/mp4',
  'video/webm',
  'text/plain',
]);
/** Text-like types shown as plain text rather than rendered (HTML, SVG, XML, JSON, Markdown…). */
const AS_TEXT = /^(text\/|application\/(json|xml|x-yaml|yaml|javascript|x-sh|sql)$|image\/svg\+xml$)/;
const BLOB_CSP = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";

/**
 * How an uploaded blob is served (stored XSS defence): passive types inline under a sandbox CSP,
 * PDF inline (rendered by the browser's isolated viewer), text-like active types (HTML, SVG…) as
 * text/plain, and everything else as a download.
 */
export function blobServePolicy(mime: string): { contentType: string; inline: boolean; csp: string | null } {
  const m = mime.split(';')[0]!.trim().toLowerCase();
  if (m === 'text/plain') return { contentType: 'text/plain; charset=utf-8', inline: true, csp: BLOB_CSP };
  if (PASSIVE_INLINE.has(m)) return { contentType: m, inline: true, csp: BLOB_CSP };
  if (m === 'application/pdf') return { contentType: m, inline: true, csp: null };
  if (AS_TEXT.test(m)) return { contentType: 'text/plain; charset=utf-8', inline: true, csp: BLOB_CSP };
  return { contentType: 'application/octet-stream', inline: false, csp: BLOB_CSP };
}

/** The agent's routes (`shared/api.ts`, owner 'agent'), mounted by the server under `/api`. */
export function createAgentHttp(d: AgentHttpDeps): Hono {
  const app = new Hono();

  // ---- threads -------------------------------------------------------------------------
  {
    const r = routes['GET /threads'];
    app.get(r.path, (c) =>
      handle(() => {
        const q = parse(r.query, c.req.query(), 'query');
        return c.json({ threads: d.threads.list({ includeHidden: q.include_hidden === true }) });
      }),
    );
  }
  {
    const r = routes['POST /threads'];
    app.post(r.path, (c) =>
      handle(async () => {
        const b = parse(r.body, await jsonBody(c), 'body');
        const thread = d.createSide({
          ...(b.parent_node_id !== undefined ? { parent_node_id: b.parent_node_id } : {}),
          ...(b.title !== undefined ? { title: b.title } : {}),
        });
        return c.json({ thread }, 201);
      }),
    );
  }
  {
    const r = routes['PATCH /threads/:id'];
    app.patch(r.path, (c) =>
      handle(async () => {
        const p = parse(r.params, c.req.param(), 'params');
        const b = parse(r.body, await jsonBody(c), 'body');
        return c.json({ thread: d.threads.update(p.id, { title: b.title }) });
      }),
    );
  }
  for (const [key, hidden] of [
    ['POST /threads/:id/hide', true],
    ['POST /threads/:id/restore', false],
  ] as const) {
    const r = routes[key];
    app.post(r.path, (c) =>
      handle(() => {
        const p = parse(r.params, c.req.param(), 'params');
        const t = d.threads.require(p.id);
        if (isBuiltinThread(t.id)) throw new HttpError(400, 'invalid', `the ${t.kind} thread cannot be hidden`);
        return c.json({ thread: d.threads.update(p.id, { hidden }, { touch: false }) });
      }),
    );
  }
  {
    const r = routes['POST /threads/:id/read'];
    app.post(r.path, (c) =>
      handle(async () => {
        const p = parse(r.params, c.req.param(), 'params');
        const b = parse(ReadBody, await jsonBody(c), 'body');
        return c.json({ thread: d.threads.markRead(p.id, b.node_id) });
      }),
    );
  }
  {
    const r = routes['POST /threads/:id/interrupt'];
    app.post(r.path, (c) =>
      handle(() => {
        const p = parse(r.params, c.req.param(), 'params');
        d.threads.require(p.id);
        d.manager.interrupt(p.id);
        return c.json({ ok: true as const });
      }),
    );
  }
  {
    const r = routes['POST /threads/:id/reset'];
    app.post(r.path, (c) =>
      handle(async () => {
        const p = parse(r.params, c.req.param(), 'params');
        const b = parse(r.body, await jsonBody(c), 'body');
        return c.json({ thread: await d.manager.reset(p.id, b.hard) });
      }),
    );
  }
  {
    const r = routes['GET /threads/:id/nodes'];
    app.get(r.path, (c) =>
      handle(() => {
        const p = parse(r.params, c.req.param(), 'params');
        const q = parse(r.query, c.req.query(), 'query');
        d.threads.require(p.id);
        const page = d.nodes.page(p.id, {
          ...(q.before !== undefined ? { before: q.before } : {}),
          ...(q.limit !== undefined ? { limit: q.limit } : {}),
        });
        return c.json({ nodes: page.nodes, has_more: page.hasMore });
      }),
    );
  }
  {
    const r = routes['POST /threads/:id/messages'];
    app.post(r.path, (c) =>
      handle(async () => {
        const p = parse(r.params, c.req.param(), 'params');
        const b = parse(r.body, await jsonBody(c), 'body');
        const res = await d.manager.send(p.id, b);
        return c.json({ node_id: res.nodeId, run_id: res.runId }, 202);
      }),
    );
  }
  {
    const r = routes['GET /nodes/:id'];
    app.get(r.path, (c) =>
      handle(() => {
        const p = parse(r.params, c.req.param(), 'params');
        const node = d.nodes.get(p.id);
        if (!node) throw new HttpError(404, 'not_found', `node ${p.id} not found`);
        return c.json({ node });
      }),
    );
  }

  // ---- approvals and search ------------------------------------------------------------
  {
    const r = routes['POST /approvals/:id'];
    app.post(r.path, (c) =>
      handle(async () => {
        const p = parse(r.params, c.req.param(), 'params');
        const b = parse(r.body, await jsonBody(c), 'body');
        return c.json({ approval: d.manager.decide(p.id, b.decision, b.note) });
      }),
    );
  }
  {
    const r = routes['GET /search'];
    app.get(r.path, (c) =>
      handle(() => {
        const q = parse(r.query, c.req.query(), 'query');
        const hits = d.search.search(q.q, {
          ...(q.thread !== undefined ? { thread: q.thread } : {}),
          ...(q.limit !== undefined ? { limit: q.limit } : {}),
        });
        return c.json({ hits });
      }),
    );
  }

  // ---- attachments ---------------------------------------------------------------------
  {
    const r = routes['POST /attachments'];
    app.post(r.path, (c) =>
      handle(async () => {
        const len = Number(c.req.header('content-length') ?? '0');
        if (len > MAX_ATTACHMENT_BYTES * 4) throw new HttpError(413, 'too_large', 'upload too large');
        let body: Record<string, unknown>;
        try {
          body = (await c.req.parseBody({ all: true })) as Record<string, unknown>;
        } catch {
          throw new HttpError(400, 'invalid_body', 'expected multipart/form-data');
        }
        const files: File[] = [];
        for (const v of Object.values(body)) {
          for (const x of Array.isArray(v) ? v : [v]) if (x instanceof File) files.push(x);
        }
        if (files.length === 0) throw new HttpError(400, 'no_files', 'no files in the upload');
        const out = [];
        for (const f of files) {
          if (f.size > MAX_ATTACHMENT_BYTES) {
            throw new HttpError(413, 'too_large', `${f.name} exceeds ${MAX_ATTACHMENT_BYTES} bytes`);
          }
          const bytes = new Uint8Array(await f.arrayBuffer());
          out.push(await d.attachments.put(bytes, { mime: f.type, filename: f.name || null }));
        }
        return c.json({ attachments: out }, 201);
      }),
    );
  }
  const serveBlob = (id: string, mime: string, filename: string | null): Response => {
    const bytes = d.attachments.read(id);
    if (!bytes) throw new HttpError(404, 'not_found', `attachment ${id} has no stored content`);
    const policy = blobServePolicy(mime);
    const headers: Record<string, string> = {
      'content-type': policy.contentType,
      'content-length': String(bytes.byteLength),
      'cache-control': 'private, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin',
    };
    // Uploads are untrusted: nothing served from the app origin may run script there.
    if (policy.csp) headers['content-security-policy'] = policy.csp;
    const name = filename ? `; filename*=UTF-8''${encodeURIComponent(filename)}` : '';
    if (policy.inline) {
      if (name) headers['content-disposition'] = `inline${name}`;
    } else {
      headers['content-disposition'] = `attachment${name}`;
    }
    return new Response(new Uint8Array(bytes), { status: 200, headers });
  };
  {
    const r = routes['GET /attachments/:id'];
    app.get(r.path, (c) =>
      handle(() => {
        const p = parse(r.params, c.req.param(), 'params');
        const meta = d.attachments.get(p.id);
        if (!meta) throw new HttpError(404, 'not_found', `attachment ${p.id} not found`);
        return serveBlob(meta.id, meta.mime, meta.filename);
      }),
    );
  }
  {
    const r = routes['GET /attachments/:id/thumb'];
    app.get(r.path, (c) =>
      handle(() => {
        const p = parse(r.params, c.req.param(), 'params');
        const meta = d.attachments.get(p.id);
        if (!meta) throw new HttpError(404, 'not_found', `attachment ${p.id} not found`);
        if (meta.thumb_id) {
          const thumb = d.attachments.get(meta.thumb_id);
          if (thumb) return serveBlob(thumb.id, thumb.mime, null);
        }
        if (meta.mime.startsWith('image/')) return serveBlob(meta.id, meta.mime, null);
        throw new HttpError(404, 'no_thumbnail', `attachment ${p.id} has no thumbnail`);
      }),
    );
  }

  // ---- run event stream ----------------------------------------------------------------
  {
    const r = routes['GET /runs/:id/events'];
    app.get(r.path, (c) =>
      handle(() => {
        const p = parse(r.params, c.req.param(), 'params');
        const run = d.runs.get(p.id);
        if (!run) throw new HttpError(404, 'not_found', `run ${p.id} not found`);
        return streamSSE(c, async (stream) => {
          const queue: BusEvent[] = [];
          let wake: (() => void) | null = null;
          let closed = false;
          const off = d.bus.on('*', (e) => {
            if (!RUN_EVENT_TYPES.has(e.type) || eventRunId(e) !== p.id) return;
            queue.push(e);
            wake?.();
          });
          stream.onAbort(() => {
            closed = true;
            wake?.();
          });
          try {
            const cur = d.runs.get(p.id)!;
            await stream.writeSSE({
              event: 'run.status',
              data: JSON.stringify({
                run_id: cur.id,
                thread_id: cur.thread_id,
                trigger: cur.trigger,
                status: cur.status,
                error: cur.error,
                slot: cur.slot,
              }),
            });
            let done = TERMINAL_RUN_STATUSES.includes(cur.status);
            while (!done && !closed) {
              if (queue.length === 0) {
                await new Promise<void>((res) => {
                  wake = res;
                });
                wake = null;
                continue;
              }
              const e = queue.shift()!;
              await stream.writeSSE({ id: String(e.seq), event: e.type, data: JSON.stringify(e.payload) });
              if (e.type === 'run.status' && TERMINAL_RUN_STATUSES.includes(e.payload.status)) done = true;
            }
          } catch (err) {
            d.log.debug('run event stream closed', { run: p.id, err: errorMessage(err) });
          } finally {
            off();
          }
        });
      }),
    );
  }

  return app;
}
