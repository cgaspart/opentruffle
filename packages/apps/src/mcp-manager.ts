import {
  type AuthProvider,
  type CallToolResult,
  Client,
  type Tool as McpTool,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import { APP_LIMITS, type Clock, type Logger } from '@opentruffle/shared';

// ---------------------------------------------------------------------------
// MCP client pool (§4.9 Client): `@modelcontextprotocol/client` 2.4.0 over streamable HTTP, one
// client per connection, connected lazily and closed after 10 minutes without use. Closing an
// idle client also releases its endpoint (the app's foreground container or process).
// ---------------------------------------------------------------------------

export interface McpEndpoint {
  url: string;
  /** Bearer auth for remote servers (refreshes on 401 through `onUnauthorized`). */
  auth?: AuthProvider;
  /** Extra request headers. */
  headers?: Record<string, string>;
  /** Called when the pool drops this endpoint (idle, error, close) — e.g. stop the app server. */
  release?(): Promise<void>;
}

export interface McpPoolOptions {
  clock: Clock;
  log: Logger;
  /** Resolve (and start, if needed) the endpoint for a connection. */
  resolve(connectionId: string): Promise<McpEndpoint>;
  keepAliveMs?: number;
  /** Per-request timeout (default 120 s for tools/call, 30 s for tools/list). */
  callTimeoutMs?: number;
  fetch?: typeof fetch;
  /** Most bytes read from one HTTP response of an MCP server (default MAX_MCP_RESPONSE_BYTES). */
  maxResponseBytes?: number;
  clientInfo?: { name: string; version: string };
}

/** Largest HTTP response body read from an app's MCP server: one JSON-RPC answer or one SSE stream. */
export const MAX_MCP_RESPONSE_BYTES = 16 * 1024 * 1024;

/**
 * `baseFetch` with a ceiling on how much of each response body is read. The MCP client parses a
 * whole answer in memory, so without one an app container or a remote server could make core
 * buffer as much as it cares to send.
 */
export function boundedFetch(baseFetch: typeof fetch, maxBytes: number): typeof fetch {
  return async (input, init) => {
    const res = await baseFetch(input, init);
    if (!res.body) return res;
    let total = 0;
    const body = res.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          total += chunk.byteLength;
          if (total > maxBytes) controller.error(new Error(`the response is larger than ${maxBytes} bytes`));
          else controller.enqueue(chunk);
        },
      }),
    );
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  };
}

/** The server rejected our credentials and refreshing them did not help. */
export class McpAuthError extends Error {
  override name = 'McpAuthError';
}

/** The connection could not be established or broke mid-request. */
export class McpUnavailableError extends Error {
  override name = 'McpUnavailableError';
}

/** The server did not answer in time. The request may still have run, so it is never retried. */
export class McpTimeoutError extends McpUnavailableError {
  override name = 'McpTimeoutError';
}

/** The caller cancelled the request. */
export class McpCancelledError extends Error {
  override name = 'AbortError';
}

interface Entry {
  client: Client;
  endpoint: McpEndpoint;
  busy: number;
  cancelIdle: (() => void) | null;
  closed: boolean;
}

export interface McpPool {
  listTools(connectionId: string, o?: { signal?: AbortSignal }): Promise<McpTool[]>;
  callTool(
    connectionId: string,
    name: string,
    args: Record<string, unknown>,
    o?: {
      signal?: AbortSignal;
      timeoutMs?: number;
      onProgress?: (msg: string) => void;
      /**
       * The tool is safe to run twice (annotated readOnlyHint or idempotentHint). Only then is a
       * call that may have reached the server re-sent after a broken connection.
       */
      idempotent?: boolean;
    },
  ): Promise<CallToolResult>;
  /** Drop a connection's client (credentials rotated, app updated or removed). */
  close(connectionId: string): Promise<void>;
  closeAll(): Promise<void>;
  /** Connection ids with a live client. */
  active(): string[];
}

/**
 * Rejected credentials. With an auth provider the SDK raises UnauthorizedError or
 * ClientHttpAuthentication/Forbidden; with static headers (app tokens, bearer remotes) a 401/403
 * arrives as a plain SdkHttpError carrying the status.
 */
const isAuthError = (err: unknown) =>
  err instanceof UnauthorizedError ||
  (err instanceof SdkError &&
    (err.code === SdkErrorCode.ClientHttpAuthentication || err.code === SdkErrorCode.ClientHttpForbidden)) ||
  (err instanceof SdkHttpError && (err.status === 401 || err.status === 403));

const isTimeout = (err: unknown) => err instanceof SdkError && err.code === SdkErrorCode.RequestTimeout;

/** Socket errors raised before a request was written (nothing reached the server). */
const CONNECT_ERRNOS = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/**
 * The request certainly did not run on the server: the transport was not connected, the TCP
 * connection was refused, or the server rejected the request before handling it (404 = MCP
 * session expired, 503 = not ready). Such requests are safe to send again on a fresh client.
 */
function notDelivered(err: unknown): boolean {
  if (err instanceof SdkError && err.code === SdkErrorCode.NotConnected) return true;
  if (err instanceof SdkHttpError && (err.status === 404 || err.status === 503)) return true;
  let e: unknown = err;
  for (let depth = 0; e && depth < 4; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && CONNECT_ERRNOS.has(code)) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

/** A broken transport (as opposed to a protocol error, rejected credentials, a timeout or a cancel). */
const isTransportFailure = (err: unknown) => !(err instanceof ProtocolError) && !isAuthError(err) && !isTimeout(err);

export function createMcpPool(o: McpPoolOptions): McpPool {
  const keepAlive = o.keepAliveMs ?? APP_LIMITS.mcpKeepAliveMs;
  const entries = new Map<string, Entry>();
  const connecting = new Map<string, Promise<Entry>>();
  const log = o.log;
  const poolFetch = boundedFetch(
    (input, init) => (o.fetch ?? globalThis.fetch)(input, init),
    o.maxResponseBytes ?? MAX_MCP_RESPONSE_BYTES,
  );

  const drop = async (id: string, entry: Entry, why: string) => {
    if (entry.closed) return;
    entry.closed = true;
    entry.cancelIdle?.();
    if (entries.get(id) === entry) entries.delete(id);
    log.debug('mcp client closed', { connection: id, why });
    await entry.client.close().catch(() => undefined);
    await entry.endpoint
      .release?.()
      .catch((err: unknown) => log.warn('mcp endpoint release failed', { connection: id, err: String(err) }));
  };

  const connect = async (id: string): Promise<Entry> => {
    const endpoint = await o.resolve(id);
    const transport = new StreamableHTTPClientTransport(new URL(endpoint.url), {
      ...(endpoint.auth ? { authProvider: endpoint.auth } : {}),
      ...(endpoint.headers ? { requestInit: { headers: endpoint.headers } } : {}),
      fetch: poolFetch,
    });
    const client = new Client(o.clientInfo ?? { name: 'opentruffle', version: '1.0.0' }, { capabilities: {} });
    try {
      await client.connect(transport, { timeout: 30_000 });
    } catch (err) {
      await client.close().catch(() => undefined);
      await endpoint.release?.().catch(() => undefined);
      if (isAuthError(err)) throw new McpAuthError(`authorization rejected by ${new URL(endpoint.url).host}`);
      throw new McpUnavailableError(`cannot connect to the app's MCP server: ${(err as Error).message}`);
    }
    const entry: Entry = { client, endpoint, busy: 0, cancelIdle: null, closed: false };
    client.onclose = () => {
      void drop(id, entry, 'transport closed');
    };
    entries.set(id, entry);
    log.debug('mcp client connected', { connection: id, url: endpoint.url });
    return entry;
  };

  const acquire = async (id: string): Promise<Entry> => {
    const existing = entries.get(id);
    if (existing && !existing.closed) return existing;
    let p = connecting.get(id);
    if (!p) {
      p = connect(id).finally(() => connecting.delete(id));
      connecting.set(id, p);
    }
    return p;
  };

  /**
   * Run `fn` on the connection's client. `idempotent` requests are re-sent once on a fresh client
   * after any transport failure; others only when the failure proves the server never got them.
   * Timeouts and cancels are never retried and leave the shared client alone (other calls may be
   * using it).
   */
  const use = async <T>(
    id: string,
    fn: (c: Client) => Promise<T>,
    uo: { idempotent: boolean; signal?: AbortSignal; timeoutMs: number },
  ): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      if (uo.signal?.aborted) throw new McpCancelledError('cancelled');
      const entry = await acquire(id);
      entry.busy++;
      entry.cancelIdle?.();
      entry.cancelIdle = null;
      try {
        return await fn(entry.client);
      } catch (err) {
        if (uo.signal?.aborted) throw new McpCancelledError('cancelled');
        if (isAuthError(err)) {
          await drop(id, entry, 'unauthorized');
          throw new McpAuthError(`authorization rejected by ${new URL(entry.endpoint.url).host}`);
        }
        if (isTimeout(err)) {
          throw new McpTimeoutError(`the app's MCP server did not answer within ${Math.round(uo.timeoutMs / 1000)} s`);
        }
        if (!isTransportFailure(err)) throw err;
        await drop(id, entry, attempt === 0 ? 'request failed' : 'request failed twice');
        if (attempt === 0 && (uo.idempotent || notDelivered(err))) {
          log.info('mcp request failed; reconnecting once', { connection: id, err: String(err) });
          continue;
        }
        throw new McpUnavailableError(`the app's MCP server failed: ${(err as Error).message}`);
      } finally {
        entry.busy--;
        if (entry.busy === 0 && !entry.closed) {
          entry.cancelIdle = o.clock.setTimeout(() => {
            if (entry.busy === 0) void drop(id, entry, 'idle');
          }, keepAlive);
        }
      }
    }
  };

  return {
    listTools(id, lo = {}) {
      const listOpts = { idempotent: true, timeoutMs: 30_000, ...(lo.signal ? { signal: lo.signal } : {}) };
      return use(
        id,
        async (c) => {
          const tools: McpTool[] = [];
          let cursor: string | undefined;
          for (let page = 0; page < 50; page++) {
            const r = await c.listTools(cursor ? { cursor } : undefined, {
              timeout: 30_000,
              cacheMode: 'bypass',
              ...(lo.signal ? { signal: lo.signal } : {}),
            });
            tools.push(...r.tools);
            cursor = r.nextCursor;
            if (!cursor) break;
          }
          return tools;
        },
        listOpts,
      );
    },

    callTool(id, name, args, co = {}) {
      const timeout = co.timeoutMs ?? o.callTimeoutMs ?? 120_000;
      return use(
        id,
        (c) =>
          c.callTool(
            { name, arguments: args },
            {
              timeout,
              resetTimeoutOnProgress: true,
              ...(co.signal ? { signal: co.signal } : {}),
              ...(co.onProgress
                ? {
                    onprogress: (p: { progress: number; total?: number; message?: string }) =>
                      co.onProgress!(
                        p.message ?? (p.total ? `${Math.round((p.progress / p.total) * 100)}%` : String(p.progress)),
                      ),
                  }
                : {}),
            },
          ) as Promise<CallToolResult>,
        { idempotent: co.idempotent === true, timeoutMs: timeout, ...(co.signal ? { signal: co.signal } : {}) },
      );
    },

    async close(id) {
      const pending = connecting.get(id);
      if (pending) await pending.catch(() => undefined);
      const entry = entries.get(id);
      if (entry) await drop(id, entry, 'closed');
    },

    async closeAll() {
      await Promise.all([...connecting.values()].map((p) => p.catch(() => undefined)));
      await Promise.all([...entries].map(([id, e]) => drop(id, e, 'shutdown')));
    },

    active: () => [...entries.keys()],
  };
}

/** Flatten MCP content blocks into model-facing text. */
export function contentToText(result: CallToolResult): string {
  const parts: string[] = [];
  for (const block of result.content ?? []) {
    switch (block.type) {
      case 'text':
        parts.push(block.text);
        break;
      case 'image':
        parts.push(`[image ${block.mimeType}, ${Math.round((block.data.length * 3) / 4)} bytes]`);
        break;
      case 'audio':
        parts.push(`[audio ${block.mimeType}]`);
        break;
      case 'resource_link':
        parts.push(`[resource ${block.name}: ${block.uri}]`);
        break;
      case 'resource': {
        const r = block.resource as { uri: string; text?: string; mimeType?: string };
        parts.push(
          r.text !== undefined ? `[${r.uri}]\n${r.text}` : `[resource ${r.uri}${r.mimeType ? ` ${r.mimeType}` : ''}]`,
        );
        break;
      }
      default:
        parts.push(JSON.stringify(block));
    }
  }
  if (!parts.length && result.structuredContent !== undefined) parts.push(JSON.stringify(result.structuredContent));
  return parts.join('\n');
}
