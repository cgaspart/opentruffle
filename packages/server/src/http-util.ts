import type { ApiError } from '@opentruffle/shared';
import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';

/** The standard error envelope (shared/common.ts ApiError). */
export function apiError(code: string, message: string, details?: unknown): ApiError {
  return { error: { code, message, ...(details !== undefined ? { details } : {}) } };
}

/** A JSON error response, usable outside a Hono context. */
export function errorResponse(
  status: ContentfulStatusCode,
  code: string,
  message: string,
  details?: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(apiError(code, message, details)), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

/** Thrown by handlers to produce an ApiError response (caught by the app's onError). */
export class HttpError extends Error {
  override name = 'HttpError';
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
    message: string,
    readonly details?: unknown,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
  toResponse(): Response {
    return errorResponse(this.status, this.code, this.message, this.details, this.headers);
  }
}

/** Default JSON request body limit (1 MiB). */
export const DEFAULT_JSON_MAX_BYTES = 1024 * 1024;
/** OpenAI `/v1/chat/completions` body limit (32 MiB, covers vision data URLs). */
export const OPENAI_CHAT_MAX_BYTES = 32 * 1024 * 1024;

const JSON_CONTENT_TYPE = /^\s*application\/(?:[a-z0-9.+-]+\+)?json(?:\s*;|$)/i;

/**
 * Stream a request body up to `maxBytes`, aborting with 413 as soon as the cap is exceeded
 * (regardless of whether `Content-Length` is present or accurate).
 */
export async function readBodyBytes(req: Request, maxBytes: number): Promise<Uint8Array> {
  const clHeader = req.headers.get('content-length');
  if (clHeader !== null && !req.headers.has('transfer-encoding')) {
    const cl = Number(clHeader);
    if (!Number.isFinite(cl) || cl < 0) throw new HttpError(400, 'invalid_content_length', 'invalid Content-Length');
    if (cl > maxBytes) {
      throw new HttpError(413, 'payload_too_large', `request body exceeds ${maxBytes} bytes`);
    }
  }
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new HttpError(413, 'payload_too_large', `request body exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Read a UTF-8 request body with a hard byte cap (413 on overflow). */
export async function readBodyText(req: Request, maxBytes: number): Promise<string> {
  const bytes = await readBodyBytes(req, maxBytes);
  return new TextDecoder().decode(bytes);
}

/** Parse and validate the JSON body against `schema` (415 on wrong Content-Type, 413 if too large, 400 on bad JSON). */
export async function readJson<S extends z.ZodType>(
  c: Context,
  schema: S,
  maxBytes: number = DEFAULT_JSON_MAX_BYTES,
): Promise<z.infer<S>> {
  const ct = c.req.header('content-type');
  if (ct !== undefined && ct.trim() !== '' && !JSON_CONTENT_TYPE.test(ct)) {
    throw new HttpError(415, 'unsupported_media_type', 'Content-Type must be application/json');
  }
  const text = await readBodyText(c.req.raw, maxBytes);
  let raw: unknown;
  if (text.trim() === '') raw = {};
  else {
    if (!ct || !JSON_CONTENT_TYPE.test(ct)) {
      throw new HttpError(415, 'unsupported_media_type', 'Content-Type must be application/json');
    }
    try {
      raw = JSON.parse(text);
    } catch {
      throw new HttpError(400, 'invalid_json', 'request body must be JSON');
    }
  }
  const r = schema.safeParse(raw);
  if (!r.success) throw new HttpError(400, 'validation_error', z.prettifyError(r.error), r.error.issues);
  return r.data;
}

/** Validate a query object against `schema` (400 on failure). */
export function readQuery<S extends z.ZodType>(c: Context, schema: S): z.infer<S> {
  const r = schema.safeParse(c.req.query());
  if (!r.success) throw new HttpError(400, 'validation_error', z.prettifyError(r.error), r.error.issues);
  return r.data;
}

/** Validate path params against `schema` (400 on failure). */
export function readParams<S extends z.ZodType>(c: Context, schema: S): z.infer<S> {
  const r = schema.safeParse(c.req.param());
  if (!r.success) throw new HttpError(400, 'invalid_params', z.prettifyError(r.error), r.error.issues);
  return r.data;
}

const LOOPBACK = /^(127\.|::1$|::ffff:127\.)/;

/** The TCP peer address (Node adapter), or undefined outside a Node server (tests via app.request). */
export function peerAddress(c: Context): string | undefined {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  return env?.incoming?.socket?.remoteAddress;
}

/** Whether the TCP peer is loopback: forwarded headers are trusted only from a local proxy. */
export function fromLoopback(c: Context): boolean {
  const peer = peerAddress(c);
  return peer === undefined || LOOPBACK.test(peer);
}

const forwarded = (c: Context, name: string) =>
  fromLoopback(c) ? c.req.header(name)?.split(',')[0]?.trim() || undefined : undefined;

/** Whether the request arrived over HTTPS (directly, or via a loopback proxy such as `tailscale serve`). */
export function isSecureRequest(c: Context): boolean {
  const url = new URL(c.req.url);
  if (url.protocol === 'https:') return true;
  return forwarded(c, 'x-forwarded-proto') === 'https';
}

const HOST_FORBIDDEN = /[\s/@?#\\]/;

/** Parse and validate the browser-visible origin of a request, or null if Host is malformed. */
export function parseRequestOrigin(c: Context): { origin: string; hostname: string } | null {
  const url = new URL(c.req.url);
  const proto = isSecureRequest(c) ? 'https' : url.protocol.replace(':', '');
  const host = forwarded(c, 'x-forwarded-host') || c.req.header('host') || url.host;
  if (!host || HOST_FORBIDDEN.test(host)) return null;
  try {
    const parsed = new URL(`${proto}://${host}`);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      !parsed.hostname ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash ||
      parsed.username ||
      parsed.password
    ) {
      return null;
    }
    return { origin: parsed.origin, hostname: parsed.hostname };
  } catch {
    return null;
  }
}

/** The browser-visible origin of the request (`proto://host[:port]`). */
export function requestOrigin(c: Context): string {
  const parsed = parseRequestOrigin(c);
  if (parsed) return parsed.origin;
  const url = new URL(c.req.url);
  const proto = isSecureRequest(c) ? 'https' : url.protocol.replace(':', '');
  const host = forwarded(c, 'x-forwarded-host') || c.req.header('host') || url.host;
  return `${proto}://${host}`;
}

/**
 * The Strict-Transport-Security value for a response (null over plain HTTP). Browsers apply HSTS
 * to every port of a host name, and a tailnet name (`<machine>.<tailnet>.ts.net`) is shared with
 * whatever else the machine serves, often plain HTTP on another port, which a pin would break for a
 * year. Tailscale already encrypts that traffic, so there it is `max-age=0`, which also lifts a
 * pin set earlier.
 */
export function hstsHeader(c: Context): string | null {
  if (!isSecureRequest(c)) return null;
  const host = parseRequestOrigin(c)?.hostname.replace(/\.$/, '');
  return host?.endsWith('.ts.net') ? 'max-age=0' : 'max-age=31536000';
}
