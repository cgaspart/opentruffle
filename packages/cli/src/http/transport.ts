import http from 'node:http';
import https from 'node:https';
import type { Readable } from 'node:stream';
import tls from 'node:tls';
import { CliError, ConnectError, EXIT } from '../exit.js';

/**
 * HTTP transport for talking to core. Built on node:http(s) rather than fetch so it can
 *
 * - trust the box's local CA for the LAN address (`https://opentruffle.local:7443`, `--ca`), and
 * - speak HTTP over a unix socket (`unix:/run/opentruffle/core.sock`), a local control channel
 *   that does not depend on a TCP port.
 *
 * Base URLs: `http://host:port[/prefix]`, `https://host[:port][/prefix]`, `unix:/path/to.sock`.
 */

export interface HttpRequest {
  method: string;
  /** Path including the query string, appended to the base URL's path prefix. */
  path: string;
  headers?: Record<string, string>;
  body?: Buffer | string;
  signal?: AbortSignal;
  /** Fail when no response headers arrive within this time (default: none). */
  timeoutMs?: number;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Readable;
}

export interface Transport {
  /** Human-readable origin (for messages). */
  readonly origin: string;
  request(req: HttpRequest): Promise<HttpResponse>;
}

export interface TransportOptions {
  /** PEM CA certificate(s) to trust in addition to the system store (the box's local CA). */
  ca?: string | Buffer;
  /**
   * Skip certificate verification. Only for fetching the box's public CA certificate before it
   * can be trusted (`ot connect --ca-fingerprint`), which the caller then pins by fingerprint;
   * never for a request that carries credentials.
   */
  insecure?: boolean;
}

/**
 * The CA list for an extra trusted CA. Node's `ca` option replaces its bundled roots, so the local
 * CA is added to them: public certificates (a tailnet or Let's Encrypt URL) stay trusted while
 * --ca / OT_CA_FILE is set.
 */
export function trustedCas(extra: string | Buffer | undefined): string[] | undefined {
  return extra ? [...tls.rootCertificates, extra.toString()] : undefined;
}

interface Target {
  protocol: 'http:' | 'https:';
  host?: string;
  port?: number;
  socketPath?: string;
  prefix: string;
  origin: string;
}

export function parseBaseUrl(baseUrl: string): Target {
  const s = baseUrl.trim();
  if (s.startsWith('unix:')) {
    const path = s.replace(/^unix:(\/\/)?/, '');
    if (!path.startsWith('/')) throw new CliError(`invalid socket URL "${baseUrl}" (expected unix:/path/to.sock)`, 2);
    return { protocol: 'http:', socketPath: path, prefix: '', origin: `unix:${path}` };
  }
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new CliError(`invalid URL "${baseUrl}"`, EXIT.usage);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new CliError(`unsupported URL scheme "${u.protocol}" (use http, https or unix)`, EXIT.usage);
  }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  return {
    protocol: u.protocol,
    host,
    port: u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80,
    prefix: u.pathname.replace(/\/+$/, ''),
    origin: u.origin,
  };
}

const CONNECT_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EPIPE',
  'ENOENT',
  'UND_ERR_SOCKET',
]);
const TLS_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

export function createTransport(baseUrl: string, o: TransportOptions = {}): Transport {
  const t = parseBaseUrl(baseUrl);
  const agentOpts = { keepAlive: false };
  const ca = trustedCas(o.ca);
  const agent =
    t.protocol === 'https:'
      ? new https.Agent({ ...agentOpts, ...(ca ? { ca } : {}), ...(o.insecure ? { rejectUnauthorized: false } : {}) })
      : undefined;
  return {
    origin: t.origin,
    request(req) {
      return new Promise<HttpResponse>((resolve, reject) => {
        const body = req.body === undefined ? undefined : Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body);
        const headers: Record<string, string> = { ...(req.headers ?? {}) };
        if (body) headers['content-length'] = String(body.length);
        const options: http.RequestOptions = {
          method: req.method,
          path: `${t.prefix}${req.path}`,
          headers,
          ...(t.socketPath ? { socketPath: t.socketPath } : { host: t.host, port: t.port }),
          ...(agent ? { agent } : {}),
          ...(req.signal ? { signal: req.signal } : {}),
        };
        const mod = t.protocol === 'https:' ? https : http;
        let timer: NodeJS.Timeout | undefined;
        const r = mod.request(options, (res) => {
          if (timer) clearTimeout(timer);
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res });
        });
        r.on('error', (err: NodeJS.ErrnoException) => {
          if (timer) clearTimeout(timer);
          reject(mapError(err, t.origin));
        });
        if (req.timeoutMs) {
          timer = setTimeout(() => {
            r.destroy(
              Object.assign(new Error(`no answer from ${t.origin} within ${req.timeoutMs} ms`), { code: 'ETIMEDOUT' }),
            );
          }, req.timeoutMs);
        }
        if (body) r.write(body);
        r.end();
      });
    },
  };
}

function mapError(err: NodeJS.ErrnoException, origin: string): Error {
  if (err.name === 'AbortError' || err.code === 'ABORT_ERR') return err;
  const code = err.code ?? '';
  if (TLS_CODES.has(code)) {
    return new CliError(
      `the TLS certificate of ${origin} is not trusted (${code}). Pass --ca <ca.crt> (or set OT_CA_FILE) with the box's local CA from Settings → Remote, or use the tailnet URL.`,
      EXIT.auth,
    );
  }
  if (CONNECT_CODES.has(code)) {
    return new ConnectError(`cannot reach ${origin}: ${err.message}`, code);
  }
  return new ConnectError(`request to ${origin} failed: ${err.message}`, code || undefined);
}

/** Read a response body completely (bounded). */
export async function readBody(body: Readable, limit = 64 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of body) {
    const b = typeof c === 'string' ? Buffer.from(c) : (c as Buffer);
    size += b.length;
    if (size > limit) {
      body.destroy();
      throw new CliError(`response larger than ${limit} bytes`);
    }
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}
