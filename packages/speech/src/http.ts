import {
  type ApiError,
  type Logger,
  type Meeting,
  routes,
  type Transcript,
  type TtsRequest,
} from '@opentruffle/shared';
import { type Context, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { baseMime } from './audio/decode.js';
import { SpeechError } from './audio/errors.js';
import type { MeetingManager } from './meeting.js';
import { TTS_MIME } from './tts.js';

/** What the routes need from the speech module. */
export interface SpeechHttpTarget {
  transcribeUpload(audio: Uint8Array, mime: string | null): Promise<Transcript>;
  synthesizeWith(req: TtsRequest): Promise<Buffer>;
  meetings: MeetingManager;
}

export interface SpeechHttpOptions {
  /** Largest `POST /speech/transcribe` body (default 100 MiB). */
  maxTranscribeBytes?: number;
  /** Largest meeting chunk (default 16 MiB). */
  maxChunkBytes?: number;
  log?: Logger;
}

/** Maximum accepted JSON request body size (64 KiB). */
const MAX_JSON_BYTES = 64 * 1024;

const apiError = (code: string, message: string, details?: unknown): ApiError => ({
  error: { code, message, ...(details !== undefined ? { details } : {}) },
});

/**
 * Speech routes (§3.4 Speech): `POST /speech/transcribe`, `POST /speech/tts`, `POST /meetings`,
 * `POST /meetings/:id/audio?seq=`, `POST /meetings/:id/end`. Mounted under `/api` by the server.
 */
export function createSpeechHttp(target: SpeechHttpTarget, o: SpeechHttpOptions = {}): Hono {
  const app = new Hono();
  const maxTranscribe = o.maxTranscribeBytes ?? 100 * 1024 * 1024;
  const maxChunk = o.maxChunkBytes ?? 16 * 1024 * 1024;

  const fail = (status: ContentfulStatusCode, code: string, message: string, details?: unknown) =>
    new Response(JSON.stringify(apiError(code, message, details)), {
      status,
      headers: { 'content-type': 'application/json' },
    });

  const handleError = (err: unknown): Response => {
    if (err instanceof SpeechError) return fail(err.status, err.code, err.message);
    o.log?.error('speech request failed', { error: err instanceof Error ? err.message : String(err) });
    throw err;
  };

  /** Stream the request body up to `limit` bytes, aborting immediately on overflow (even without Content-Length). */
  const readBytes = async (c: Context, limit: number, tooLargeCode: string): Promise<Uint8Array | Response> => {
    const clHeader = c.req.header('content-length');
    if (clHeader !== undefined) {
      const declared = Number(clHeader);
      if (Number.isFinite(declared) && declared > limit) {
        return fail(413, tooLargeCode, `body exceeds ${limit} bytes`);
      }
    }
    const stream = c.req.raw.body;
    if (!stream) return new Uint8Array(0);
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > limit) {
          await reader.cancel().catch(() => undefined);
          return fail(413, tooLargeCode, `body exceeds ${limit} bytes`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    if (total === 0) return new Uint8Array(0);
    if (chunks.length === 1) return chunks[0]!;
    const out = new Uint8Array(total);
    let off = 0;
    for (const ch of chunks) {
      out.set(ch, off);
      off += ch.byteLength;
    }
    return out;
  };

  /** Read a binary audio body, enforcing a streaming byte cap. */
  const readBody = async (c: Context, limit: number): Promise<Uint8Array | Response> => {
    const buf = await readBytes(c, limit, 'audio_too_long');
    if (buf instanceof Response) return buf;
    if (!buf.length) return fail(400, 'invalid_audio', 'empty audio body');
    return buf;
  };

  /** Read and parse a JSON body with a strict 64 KiB streaming byte cap. */
  const readJson = async (c: Context): Promise<{ ok: true; data: unknown } | { ok: false; res: Response }> => {
    const buf = await readBytes(c, MAX_JSON_BYTES, 'payload_too_large');
    if (buf instanceof Response) return { ok: false, res: buf };
    try {
      const text = new TextDecoder().decode(buf);
      return { ok: true, data: JSON.parse(text) as unknown };
    } catch {
      return { ok: false, res: fail(400, 'invalid_json', 'request body must be JSON') };
    }
  };

  /** A declared content type outside the route's `accepts` (octet-stream and none are sniffed). */
  const rejectedType = (c: Context, accepts: readonly string[]): Response | null => {
    const mime = baseMime(c.req.header('content-type'));
    if (!mime || mime === 'application/octet-stream' || accepts.includes(mime)) return null;
    const aliases: Record<string, string> = {
      'audio/x-wav': 'audio/wav',
      'audio/wave': 'audio/wav',
      'audio/vnd.wave': 'audio/wav',
      'video/webm': 'audio/webm',
      'audio/opus': 'audio/ogg',
      'audio/x-m4a': 'audio/mp4',
      'audio/m4a': 'audio/mp4',
      'audio/aac': 'audio/mp4',
    };
    if (aliases[mime] && accepts.includes(aliases[mime]!)) return null;
    return fail(415, 'unsupported_audio', `unsupported content type ${mime}; expected one of ${accepts.join(', ')}`);
  };

  const transcribe = routes['POST /speech/transcribe'];
  app.post(transcribe.path, async (c) => {
    const bad = rejectedType(c, transcribe.accepts);
    if (bad) return bad;
    const body = await readBody(c, maxTranscribe);
    if (body instanceof Response) return body;
    try {
      return c.json(await target.transcribeUpload(body, c.req.header('content-type') ?? null), 200);
    } catch (err) {
      return handleError(err);
    }
  });

  const tts = routes['POST /speech/tts'];
  app.post(tts.path, async (c) => {
    const body = await readJson(c);
    if (!body.ok) return body.res;
    const parsed = tts.body.safeParse(body.data);
    if (!parsed.success) return fail(400, 'validation_error', 'invalid tts request', parsed.error.issues);
    try {
      const audio = await target.synthesizeWith(parsed.data);
      return new Response(new Uint8Array(audio.buffer, audio.byteOffset, audio.byteLength), {
        status: 200,
        headers: { 'content-type': TTS_MIME, 'content-length': String(audio.byteLength), 'cache-control': 'no-store' },
      });
    } catch (err) {
      return handleError(err);
    }
  });

  const list = routes['GET /meetings'];
  app.get(list.path, (c) => {
    const q = list.query.safeParse(c.req.query());
    if (!q.success) return fail(400, 'validation_error', 'invalid query', q.error.issues);
    return c.json(
      {
        meetings: target.meetings.list({
          ...(q.data.limit !== undefined ? { limit: q.data.limit } : {}),
          ...(q.data.since !== undefined ? { since: q.data.since } : {}),
          ...(q.data.q !== undefined ? { query: q.data.q } : {}),
          ...(q.data.include_open !== undefined ? { includeOpen: q.data.include_open } : {}),
        }),
      },
      200,
    );
  });

  const one = routes['GET /meetings/:id'];
  app.get(one.path, (c) => {
    const params = one.params.safeParse(c.req.param());
    if (!params.success) return fail(400, 'invalid_params', 'invalid meeting id', params.error.issues);
    const m = target.meetings.get(params.data.id);
    return m ? c.json(m, 200) : fail(404, 'not_found', 'meeting not found');
  });

  const transcriptRoute = routes['GET /meetings/:id/transcript'];
  app.get(transcriptRoute.path, (c) => {
    const params = transcriptRoute.params.safeParse(c.req.param());
    if (!params.success) return fail(400, 'invalid_params', 'invalid meeting id', params.error.issues);
    const q = transcriptRoute.query.safeParse(c.req.query());
    if (!q.success) return fail(400, 'validation_error', 'invalid query', q.error.issues);
    if (!target.meetings.get(params.data.id)) return fail(404, 'not_found', 'meeting not found');
    try {
      return c.json(
        target.meetings.transcript(params.data.id, {
          ...(q.data.from_ms !== undefined ? { fromMs: q.data.from_ms } : {}),
          ...(q.data.to_ms !== undefined ? { toMs: q.data.to_ms } : {}),
        }),
        200,
      );
    } catch (err) {
      return handleError(err);
    }
  });

  const create = routes['POST /meetings'];
  app.post(create.path, async (c) => {
    const body = await readJson(c);
    if (!body.ok) return body.res;
    const parsed = create.body.safeParse(body.data);
    if (!parsed.success) return fail(400, 'validation_error', 'invalid meeting', parsed.error.issues);
    try {
      const meeting: Meeting = target.meetings.create(parsed.data);
      return c.json(meeting, 201);
    } catch (err) {
      return handleError(err);
    }
  });

  const audio = routes['POST /meetings/:id/audio'];
  app.post(audio.path, async (c) => {
    const params = audio.params.safeParse(c.req.param());
    if (!params.success) return fail(400, 'invalid_params', 'invalid meeting id', params.error.issues);
    const rawSeq = c.req.query('seq');
    if (rawSeq === undefined || !/^\d+$/.test(rawSeq) || !Number.isSafeInteger(Number(rawSeq))) {
      return fail(400, 'validation_error', 'seq query parameter required');
    }
    const query = audio.query.safeParse(c.req.query());
    if (!query.success) return fail(400, 'validation_error', 'seq query parameter required', query.error.issues);
    const bad = rejectedType(c, audio.accepts);
    if (bad) return bad;
    const body = await readBody(c, maxChunk);
    if (body instanceof Response) return body;
    try {
      const ack = await target.meetings.appendAudio(
        params.data.id,
        query.data.seq,
        body,
        c.req.header('content-type') ?? null,
      );
      return c.json(ack, 200);
    } catch (err) {
      return handleError(err);
    }
  });

  const end = routes['POST /meetings/:id/end'];
  app.post(end.path, async (c) => {
    const params = end.params.safeParse(c.req.param());
    if (!params.success) return fail(400, 'invalid_params', 'invalid meeting id', params.error.issues);
    try {
      return c.json(await target.meetings.end(params.data.id), 200);
    } catch (err) {
      return handleError(err);
    }
  });

  return app;
}
