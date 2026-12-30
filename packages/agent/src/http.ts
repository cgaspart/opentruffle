import { closeSync, createReadStream, openSync, readSync, statSync } from 'node:fs';
import { Readable } from 'node:stream';
import {
  type ApiError,
  type BusEvent,
  type CustomModelCatalogPort,
  type EventBus,
  isOwnerOrigin,
  type Logger,
  routes,
  type SenderOrigin,
  type SettingsRepo,
  TERMINAL_RUN_STATUSES,
  type Thread,
} from '@opentruffle/shared';
import { type Context, Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import { ApprovalError, type ApprovalStore } from './approvals.js';
import { type AttachmentStore, hasPdfMagic, MAX_ATTACHMENT_BYTES, VISION_IMAGE_MIMES } from './attachments.js';
import type { LongJobs } from './long-jobs.js';
import type { NodeStore } from './nodes.js';
import type { RunManager } from './run-manager.js';
import type { RunStore } from './runs.js';
import type { Search } from './search.js';
import type { ServerTasks } from './server-tasks/coordinator.js';
import { HostBoundaryError } from './server-tasks/host-executor.js';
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
  approvals: ApprovalStore;
  createSide(input: { parent_node_id?: number; title?: string }): Thread;
  longJobs: LongJobs;
  serverTasks: ServerTasks;
  settings: SettingsRepo;
  customModels?: CustomModelCatalogPort;
  /** Resolve authenticated sender provenance from Hono request context (wired by server). */
  senderOrigin?: (c: Context) => SenderOrigin;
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

const MAX_JSON_BYTES = 4 * 1024 * 1024;
/** Max files accepted in a single POST /attachments multipart upload. */
export const MAX_ATTACHMENT_FILES = 16;
/** Max aggregate bytes accepted in a single POST /attachments request. */
export const MAX_UPLOAD_BYTES = MAX_ATTACHMENT_BYTES * 4;

async function readBoundedBytes(req: Request, maxBytes: number): Promise<Uint8Array> {
  const cl = req.headers.get('content-length');
  if (cl !== null) {
    const n = Number(cl);
    if (!Number.isFinite(n) || n < 0) throw new HttpError(400, 'invalid_content_length', 'invalid Content-Length');
    if (n > maxBytes) throw new HttpError(413, 'too_large', 'upload too large');
  }
  const stream = req.body;
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new HttpError(413, 'too_large', 'upload too large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const ch of chunks) {
    out.set(ch, offset);
    offset += ch.byteLength;
  }
  return out;
}

async function jsonBody(c: Context): Promise<unknown> {
  const bytes = await readBoundedBytes(c.req.raw, MAX_JSON_BYTES);
  const text = new TextDecoder().decode(bytes);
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
    if (err instanceof HostBoundaryError) {
      const status =
        err.code === 'unauthorized' || err.code === 'revoked' || err.code === 'expired'
          ? 403
          : err.code === 'airgap' || err.code === 'policy_changed' || err.code === 'scope_mismatch'
            ? 409
            : err.code === 'unavailable'
              ? 503
              : 400;
      return fail(status, err.code, err.message);
    }
    if (err instanceof z.ZodError) return fail(400, 'validation_error', 'invalid request', err.issues);
    throw err;
  }
}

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
  'video/quicktime',
  'text/plain',
]);
/** Text-like types shown as plain text rather than rendered (HTML, SVG, XML, JSON, Markdown…). */
const AS_TEXT = /^(text\/|application\/(json|xml|x-yaml|yaml|javascript|x-sh|sql)$|image\/svg\+xml$)/;
const BLOB_CSP = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";
const PDF_CSP = "default-src 'none'; object-src 'self'; frame-ancestors 'self'";

/**
 * How an uploaded blob is served (stored XSS defence): passive types inline under a sandbox CSP,
 * PDF inline under a strict object/frame-ancestors CSP (after `%PDF-` magic check), text-like
 * active types (HTML, SVG…) as text/plain, and everything else as a download.
 */
export function blobServePolicy(mime: string): { contentType: string; inline: boolean; csp: string | null } {
  const m = mime.split(';')[0]!.trim().toLowerCase();
  if (m === 'text/plain') return { contentType: 'text/plain; charset=utf-8', inline: true, csp: BLOB_CSP };
  if (PASSIVE_INLINE.has(m)) return { contentType: m, inline: true, csp: BLOB_CSP };
  if (m === 'application/pdf') return { contentType: m, inline: true, csp: PDF_CSP };
  if (AS_TEXT.test(m)) return { contentType: 'text/plain; charset=utf-8', inline: true, csp: BLOB_CSP };
  return { contentType: 'application/octet-stream', inline: false, csp: BLOB_CSP };
}

/**
 * Longest span answered for an open-ended range (`bytes=N-`): media players ask for the rest of
 * the file and page through it, so a large video is never streamed in one response.
 */
export const MAX_OPEN_RANGE_BYTES = 8 * 1024 * 1024;

/**
 * A single `Range: bytes=…` request against a body of `size` bytes (RFC 9110 §14): the inclusive
 * byte span, `'unsatisfiable'` (416), or null to answer with the whole body (absent, malformed or
 * multi-range headers). An open-ended range is cut to `maxOpen` bytes when given (the
 * Content-Range of the 206 tells the client what it got).
 */
export function parseByteRange(
  header: string,
  size: number,
  maxOpen?: number,
): { start: number; end: number } | 'unsatisfiable' | null {
  const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
  if (!m || (m[1] === '' && m[2] === '')) return null;
  if (size === 0) return 'unsatisfiable';
  if (m[1] === '') {
    // Suffix range: the last N bytes.
    const n = Number(m[2]);
    if (n === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  const openEnd = maxOpen !== undefined && maxOpen > 0 ? Math.min(size - 1, start + maxOpen - 1) : size - 1;
  const end = m[2] === '' ? openEnd : Math.min(Number(m[2]), size - 1);
  if (start >= size) return 'unsatisfiable';
  if (end < start) return null;
  return { start, end };
}

/** The first `n` bytes of a file (fewer when it is shorter). */
function readHead(path: string, n: number): Uint8Array {
  const buf = Buffer.alloc(n);
  const fd = openSync(path, 'r');
  try {
    return buf.subarray(0, readSync(fd, buf, 0, n, 0));
  } finally {
    closeSync(fd);
  }
}

/** The inclusive byte span `[start, end]` of a file as a web stream (closed when cancelled). */
function fileBody(path: string, start: number, end: number): ReadableStream<Uint8Array> {
  return Readable.toWeb(createReadStream(path, { start, end })) as ReadableStream<Uint8Array>;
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
        const b = parse(r.body, await jsonBody(c), 'body');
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
        const origin: SenderOrigin = d.senderOrigin ? d.senderOrigin(c) : { kind: 'owner_session', actor_id: 'local' };
        const res = await d.manager.send(p.id, b, { origin });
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
    const r = routes['GET /approvals'];
    app.get(r.path, (c) =>
      handle(() => {
        const q = parse(r.query, c.req.query(), 'query');
        const approvals = d.approvals.list({
          ...(q.state ? { state: q.state } : {}),
          ...(q.thread_id !== undefined ? { threadId: q.thread_id } : {}),
          ...(q.run_id ? { runId: q.run_id } : {}),
          ...(q.limit !== undefined ? { limit: q.limit } : {}),
        });
        return c.json({ approvals });
      }),
    );
  }
  {
    const r = routes['GET /approvals/:id'];
    app.get(r.path, (c) =>
      handle(() => {
        const p = parse(r.params, c.req.param(), 'params');
        const approval = d.approvals.get(p.id);
        if (!approval) throw new HttpError(404, 'not_found', `approval ${p.id} not found`);
        return c.json({ approval });
      }),
    );
  }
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
        const rawBytes = await readBoundedBytes(c.req.raw, MAX_UPLOAD_BYTES);
        const contentType = c.req.header('content-type');
        let form: FormData;
        try {
          if (!contentType) throw new Error('missing content-type');
          const boundedReq = new Request(c.req.url, {
            method: 'POST',
            headers: { 'content-type': contentType },
            body: rawBytes,
          });
          form = await boundedReq.formData();
        } catch {
          throw new HttpError(400, 'invalid_body', 'expected multipart/form-data');
        }
        const files: File[] = [];
        for (const [, v] of form.entries()) {
          if (v instanceof File) files.push(v);
        }
        if (files.length === 0) throw new HttpError(400, 'no_files', 'no files in the upload');
        if (files.length > MAX_ATTACHMENT_FILES) {
          throw new HttpError(413, 'too_many_files', `at most ${MAX_ATTACHMENT_FILES} files per upload`);
        }
        let aggregate = 0;
        for (const f of files) {
          if (f.size > MAX_ATTACHMENT_BYTES) {
            throw new HttpError(413, 'too_large', `${f.name} exceeds ${MAX_ATTACHMENT_BYTES} bytes`);
          }
          aggregate += f.size;
          if (aggregate > MAX_UPLOAD_BYTES) {
            throw new HttpError(413, 'too_large', 'upload too large');
          }
        }
        const out = [];
        for (const f of files) {
          const bytes = new Uint8Array(await f.arrayBuffer());
          if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
            throw new HttpError(413, 'too_large', `${f.name} exceeds ${MAX_ATTACHMENT_BYTES} bytes`);
          }
          out.push(await d.attachments.put(bytes, { mime: f.type, filename: f.name || null }));
        }
        return c.json({ attachments: out }, 201);
      }),
    );
  }
  /**
   * Serve a stored blob from disk: only its size is looked up, and only the requested span is
   * read (streamed), so big videos and Safari's many small range requests never buffer the
   * file or block the event loop. HEAD answers with the headers alone.
   */
  const serveBlob = (
    id: string,
    mime: string,
    filename: string | null,
    req: { method: string; range?: string | undefined },
  ): Response => {
    const path = d.attachments.path(id);
    let size: number;
    let policy = blobServePolicy(mime);
    try {
      const st = statSync(path);
      if (!st.isFile()) throw new Error('not a file');
      size = st.size;
      if (policy.contentType === 'application/pdf' && !hasPdfMagic(readHead(path, 5))) {
        policy = { contentType: 'application/octet-stream', inline: false, csp: BLOB_CSP };
      }
    } catch {
      throw new HttpError(404, 'not_found', `attachment ${id} has no stored content`);
    }
    const headers: Record<string, string> = {
      'content-type': policy.contentType,
      'content-length': String(size),
      'cache-control': 'private, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin',
      'accept-ranges': 'bytes',
    };
    // Uploads are untrusted: nothing served from the app origin may run script there.
    if (policy.csp) headers['content-security-policy'] = policy.csp;
    const name = filename ? `; filename*=UTF-8''${encodeURIComponent(filename)}` : '';
    if (policy.inline) {
      if (name) headers['content-disposition'] = `inline${name}`;
    } else {
      headers['content-disposition'] = `attachment${name}`;
    }
    const head = req.method === 'HEAD';
    // Byte ranges (Safari only plays <video>/<audio> that can be fetched in ranges).
    if (req.range) {
      const range = parseByteRange(req.range, size, MAX_OPEN_RANGE_BYTES);
      if (range === 'unsatisfiable') {
        return new Response(null, {
          status: 416,
          headers: {
            ...headers,
            'cache-control': 'no-store',
            'content-length': '0',
            'content-range': `bytes */${size}`,
          },
        });
      }
      if (range) {
        return new Response(head ? null : fileBody(path, range.start, range.end), {
          status: 206,
          headers: {
            ...headers,
            'content-length': String(range.end - range.start + 1),
            'content-range': `bytes ${range.start}-${range.end}/${size}`,
          },
        });
      }
    }
    return new Response(head || size === 0 ? null : fileBody(path, 0, size - 1), { status: 200, headers });
  };
  {
    const r = routes['GET /attachments/:id'];
    app.get(r.path, (c) =>
      handle(() => {
        const p = parse(r.params, c.req.param(), 'params');
        const meta = d.attachments.get(p.id);
        if (!meta) throw new HttpError(404, 'not_found', `attachment ${p.id} not found`);
        return serveBlob(meta.id, meta.mime, meta.filename, { method: c.req.method, range: c.req.header('range') });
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
          if (thumb) return serveBlob(thumb.id, thumb.mime, null, { method: c.req.method });
        }
        const baseMime = meta.mime.split(';')[0]!.trim().toLowerCase();
        if (VISION_IMAGE_MIMES.has(baseMime)) return serveBlob(meta.id, meta.mime, null, { method: c.req.method });
        throw new HttpError(404, 'no_thumbnail', `attachment ${p.id} has no thumbnail`);
      }),
    );
  }

  // ---- runs ----------------------------------------------------------------------------
  {
    const r = routes['GET /runs/:id'];
    app.get(r.path, (c) =>
      handle(() => {
        const p = parse(r.params, c.req.param(), 'params');
        const run = d.runs.get(p.id);
        if (!run) throw new HttpError(404, 'not_found', `run ${p.id} not found`);
        return c.json({
          run,
          retry_of: d.runs.retryOf(run.id) ?? null,
          retried_by: d.runs.retriedBy(run.id) ?? null,
        });
      }),
    );
  }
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

  // ---- long-context jobs (§1.4 L4) --------------------------------------------------------------
  {
    const r = routes['GET /long-jobs'];
    app.get(r.path, (c) =>
      handle(() => {
        const q = parse(r.query, c.req.query(), 'query');
        return c.json({
          jobs: d.longJobs.list({
            ...(q.limit !== undefined ? { limit: q.limit } : {}),
            ...(q.thread_id !== undefined ? { threadId: q.thread_id } : {}),
          }),
          engine: d.longJobs.engineState(),
        });
      }),
    );
  }
  {
    const r = routes['POST /long-jobs'];
    app.post(r.path, (c) =>
      handle(async () => {
        const b = parse(r.body, await jsonBody(c), 'body');
        return c.json({ job: d.longJobs.create(b) }, 202);
      }),
    );
  }
  {
    const r = routes['GET /long-jobs/:id'];
    app.get(r.path, (c) =>
      handle(() => {
        const p = parse(r.params, c.req.param(), 'params');
        return c.json({ job: d.longJobs.require(p.id) });
      }),
    );
  }
  {
    const r = routes['POST /long-jobs/:id/cancel'];
    app.post(r.path, (c) =>
      handle(() => {
        const p = parse(r.params, c.req.param(), 'params');
        return c.json({ job: d.longJobs.cancel(p.id) });
      }),
    );
  }

  // ---- server tasks (owner-only defense-in-depth + CREDENTIAL_ROUTE_KEYS) ----------------------
  const requireOwner = (c: Context): SenderOrigin => {
    const origin: SenderOrigin = d.senderOrigin ? d.senderOrigin(c) : { kind: 'owner_session', actor_id: 'local' };
    if (!isOwnerOrigin(origin)) {
      throw new HttpError(403, 'forbidden', 'Server task operations require a signed-in owner session or admin key.');
    }
    return origin;
  };
  {
    const r = routes['GET /server-tasks/policy'];
    app.get(r.path, (c) =>
      handle(() => {
        requireOwner(c);
        return c.json(d.serverTasks.getPolicy());
      }),
    );
  }
  {
    const r = routes['PUT /server-tasks/policy'];
    app.put(r.path, (c) =>
      handle(async () => {
        const owner = requireOwner(c);
        const b = parse(r.body, await jsonBody(c), 'body');
        return c.json(d.serverTasks.updatePolicy(b, owner.actor_id));
      }),
    );
  }
  {
    const r = routes['POST /server-tasks/stop-all'];
    app.post(r.path, (c) =>
      handle(() => {
        const owner = requireOwner(c);
        const stopped = d.serverTasks.stopAll('Emergency stop triggered by owner', owner.actor_id);
        return c.json({ stopped });
      }),
    );
  }
  {
    const r = routes['DELETE /server-tasks/rules/:id'];
    app.delete(r.path, (c) =>
      handle(() => {
        const owner = requireOwner(c);
        const p = parse(r.params, c.req.param(), 'params');
        d.serverTasks.revokeRule(p.id, owner.actor_id);
        return c.json({ ok: true as const });
      }),
    );
  }
  {
    const r = routes['GET /server-tasks'];
    app.get(r.path, (c) =>
      handle(() => {
        requireOwner(c);
        const q = parse(r.query, c.req.query(), 'query');
        const tasks = d.serverTasks.list({
          ...(q.status !== undefined ? { status: q.status } : {}),
          ...(q.thread_id !== undefined ? { threadId: q.thread_id } : {}),
          ...(q.parent_task_id !== undefined ? { parentTaskId: q.parent_task_id } : {}),
          ...(q.limit !== undefined ? { limit: q.limit } : {}),
        });
        return c.json({ tasks });
      }),
    );
  }
  {
    const r = routes['POST /server-tasks'];
    app.post(r.path, (c) =>
      handle(async () => {
        const owner = requireOwner(c);
        const b = parse(r.body, await jsonBody(c), 'body');
        return c.json({ task: d.serverTasks.createDirect(b, owner) }, 202);
      }),
    );
  }
  {
    const r = routes['GET /server-tasks/:id'];
    app.get(r.path, (c) =>
      handle(() => {
        requireOwner(c);
        const p = parse(r.params, c.req.param(), 'params');
        return c.json(d.serverTasks.detail(p.id));
      }),
    );
  }
  {
    const r = routes['POST /server-tasks/:id/approve'];
    app.post(r.path, (c) =>
      handle(async () => {
        const owner = requireOwner(c);
        const p = parse(r.params, c.req.param(), 'params');
        const b = parse(r.body, await jsonBody(c), 'body');
        return c.json(d.serverTasks.approve(p.id, b, owner.actor_id));
      }),
    );
  }
  {
    const r = routes['POST /server-tasks/:id/reject'];
    app.post(r.path, (c) =>
      handle(async () => {
        const owner = requireOwner(c);
        const p = parse(r.params, c.req.param(), 'params');
        const b = parse(r.body, await jsonBody(c), 'body');
        return c.json({ task: d.serverTasks.reject(p.id, b.note, owner.actor_id) });
      }),
    );
  }
  {
    const r = routes['POST /server-tasks/:id/cancel'];
    app.post(r.path, (c) =>
      handle(() => {
        const owner = requireOwner(c);
        const p = parse(r.params, c.req.param(), 'params');
        return c.json({ task: d.serverTasks.cancel(p.id, 'Stopped by owner', owner.actor_id) });
      }),
    );
  }
  {
    const r = routes['POST /server-tasks/:id/undo'];
    app.post(r.path, (c) =>
      handle(async () => {
        const owner = requireOwner(c);
        const p = parse(r.params, c.req.param(), 'params');
        const b = parse(r.body, await jsonBody(c), 'body');
        return c.json(await d.serverTasks.undo(p.id, b.change_id, owner.actor_id));
      }),
    );
  }
  {
    const r = routes['GET /models/custom'];
    app.get(r.path, (c) =>
      handle(() => {
        requireOwner(c);
        const policy = d.settings.get('server_tasks');
        const models = d.customModels?.list() ?? [];
        const total_bytes = d.customModels?.totalBytes() ?? 0;
        const budget_bytes = policy.model_storage_budget_gb * 1024 ** 3;
        return c.json({ models, total_bytes, budget_bytes });
      }),
    );
  }
  {
    const r = routes['DELETE /models/custom/:id'];
    app.delete(r.path, (c) =>
      handle(() => {
        requireOwner(c);
        const p = parse(r.params, c.req.param(), 'params');
        if (!d.customModels) throw new HttpError(503, 'unavailable', 'Custom model catalog is not available.');
        if (!d.customModels.remove(p.id)) throw new HttpError(404, 'not_found', `custom model ${p.id} not found`);
        return c.json({ ok: true as const });
      }),
    );
  }

  return app;
}
