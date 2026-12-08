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

/** Parse and validate the JSON body against `schema` (400 on bad JSON or validation failure). */
export async function readJson<S extends z.ZodType>(c: Context, schema: S): Promise<z.infer<S>> {
  let raw: unknown;
  const text = await c.req.text();
  if (text.trim() === '') raw = {};
  else {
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

/** The browser-visible origin of the request (`proto://host[:port]`). */
export function requestOrigin(c: Context): string {
  const url = new URL(c.req.url);
  const proto = isSecureRequest(c) ? 'https' : url.protocol.replace(':', '');
  const host = forwarded(c, 'x-forwarded-host') || c.req.header('host') || url.host;
  return `${proto}://${host}`;
}
