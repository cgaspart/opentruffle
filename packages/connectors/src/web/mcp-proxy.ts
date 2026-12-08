import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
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
import type { ConnectionCtx, JSONSchema, Tool, ToolResult } from '@opentruffle/shared';
import { type Annotations, errorResult, failureResult } from './kit.js';

// ---------------------------------------------------------------------------
// In-process proxy to a remote MCP server for built-in apps that are "remote MCP presets"
// (Notion, GitHub) or talk to a server on the LAN (Home Assistant's MCP server), §4.9.
//
// `BuiltinApp.foreground(conn)` is synchronous, so the tool list it returns comes from a cache
// of the server's last `tools/list` (`<dataDir>/mcp-tools.json`), or from a curated default list
// until the first listing has been cached. Listing runs in the background the first time the
// tools are requested and after each new MCP session, so the next discovery (reconnect, app
// update, restart) indexes the server's own tools and schemas.
// ---------------------------------------------------------------------------

export interface ProxyToolSpec {
  name: string;
  description: string;
  inputSchema: JSONSchema;
  annotations: Annotations;
}

export interface McpEndpointInfo {
  url: string;
  headers: Record<string, string>;
}

export interface RemoteMcpProxyOptions {
  /** Human name for messages ("Notion"). */
  service: string;
  /** URL and auth headers for a connection (read from its secrets on every call). */
  endpoint(conn: ConnectionCtx): Promise<McpEndpointInfo>;
  /** Tools offered before the server's own list has been cached. */
  defaults: ProxyToolSpec[];
  /** Drop remote tools the app should not expose (default: keep all). */
  include?(tool: McpTool): boolean;
  /** Close idle sessions after this long (default 10 min, like the apps pool). */
  keepAliveMs?: number;
  callTimeoutMs?: number;
}

export interface RemoteMcpProxy {
  /** The connection's tools (cached server list, else defaults). */
  tools(conn: ConnectionCtx): Tool[];
  /** List the server's tools now and cache them. */
  refresh(conn: ConnectionCtx, signal?: AbortSignal): Promise<ProxyToolSpec[]>;
  /** Close a connection's session (or all). */
  close(connectionId?: string): Promise<void>;
}

const CACHE_FILE = 'mcp-tools.json';
const WARM_RETRY_MS = 5 * 60_000;

interface CacheFile {
  version: 1;
  url: string;
  fetched_at: number;
  tools: ProxyToolSpec[];
}

interface Session {
  client: Client;
  key: string;
  busy: number;
  idle: ReturnType<typeof setTimeout> | null;
  closed: boolean;
}

const isAuthError = (err: unknown) =>
  err instanceof UnauthorizedError ||
  (err instanceof SdkError &&
    (err.code === SdkErrorCode.ClientHttpAuthentication || err.code === SdkErrorCode.ClientHttpForbidden)) ||
  (err instanceof SdkHttpError && (err.status === 401 || err.status === 403));

const isTransportFailure = (err: unknown) =>
  !(err instanceof ProtocolError) &&
  !isAuthError(err) &&
  !(err instanceof SdkError && err.code === SdkErrorCode.RequestTimeout);

/** Flatten MCP content blocks into model-facing text. */
export function mcpContentToText(r: CallToolResult): string {
  const parts: string[] = [];
  for (const block of r.content ?? []) {
    switch (block.type) {
      case 'text':
        parts.push(block.text);
        break;
      case 'image':
        parts.push(`[image ${block.mimeType}]`);
        break;
      case 'audio':
        parts.push(`[audio ${block.mimeType}]`);
        break;
      case 'resource_link':
        parts.push(`[resource ${block.name}: ${block.uri}]`);
        break;
      case 'resource': {
        const res = block.resource as { uri: string; text?: string };
        parts.push(typeof res.text === 'string' ? res.text : `[resource ${res.uri}]`);
        break;
      }
    }
  }
  if (!parts.length && r.structuredContent !== undefined) parts.push(JSON.stringify(r.structuredContent));
  return parts.join('\n');
}

/** MCP annotations → ours. Unannotated tools stay writes (the gate treats them conservatively). */
export function annotationsFromMcp(t: McpTool): Annotations {
  const a = (t.annotations ?? {}) as Record<string, unknown>;
  const out: Annotations = {};
  if (typeof a.readOnlyHint === 'boolean') out.readOnlyHint = a.readOnlyHint;
  if (typeof a.destructiveHint === 'boolean') out.destructiveHint = a.destructiveHint;
  return out;
}

export function createRemoteMcpProxy(o: RemoteMcpProxyOptions): RemoteMcpProxy {
  const keepAlive = o.keepAliveMs ?? 10 * 60_000;
  const callTimeout = o.callTimeoutMs ?? 120_000;
  const sessions = new Map<string, Session>();
  const connecting = new Map<string, Promise<Session>>();
  const cache = new Map<string, CacheFile | null>();
  const refreshing = new Map<string, Promise<ProxyToolSpec[]>>();
  /** When a background listing was last started per connection (retried at most every 5 min). */
  const warmedAt = new Map<string, number>();

  const cachePath = (conn: ConnectionCtx) => join(conn.dataDir, CACHE_FILE);

  const readCache = (conn: ConnectionCtx): CacheFile | null => {
    if (cache.has(conn.connectionId)) return cache.get(conn.connectionId) ?? null;
    let c: CacheFile | null = null;
    try {
      const parsed = JSON.parse(readFileSync(cachePath(conn), 'utf8')) as CacheFile;
      if (parsed?.version === 1 && Array.isArray(parsed.tools)) c = parsed;
    } catch {
      c = null;
    }
    cache.set(conn.connectionId, c);
    return c;
  };

  const writeCache = (conn: ConnectionCtx, url: string, tools: ProxyToolSpec[]) => {
    const c: CacheFile = { version: 1, url, fetched_at: Date.now(), tools };
    cache.set(conn.connectionId, c);
    try {
      mkdirSync(conn.dataDir, { recursive: true });
      const tmp = `${cachePath(conn)}.tmp`;
      writeFileSync(tmp, JSON.stringify(c), { mode: 0o600 });
      renameSync(tmp, cachePath(conn));
    } catch (err) {
      conn.log.warn('cannot cache remote MCP tools', { service: o.service, err: String(err) });
    }
  };

  const drop = async (id: string, s: Session) => {
    if (s.closed) return;
    s.closed = true;
    if (s.idle) clearTimeout(s.idle);
    if (sessions.get(id) === s) sessions.delete(id);
    await s.client.close().catch(() => undefined);
  };

  const connect = async (conn: ConnectionCtx, ep: McpEndpointInfo, key: string): Promise<Session> => {
    const transport = new StreamableHTTPClientTransport(new URL(ep.url), {
      requestInit: { headers: ep.headers },
      fetch: conn.fetch,
    });
    const client = new Client({ name: 'opentruffle', version: '1.0.0' }, { capabilities: {} });
    try {
      await client.connect(transport, { timeout: 30_000 });
    } catch (err) {
      await client.close().catch(() => undefined);
      throw err;
    }
    const s: Session = { client, key, busy: 0, idle: null, closed: false };
    client.onclose = () => {
      void drop(conn.connectionId, s);
    };
    sessions.set(conn.connectionId, s);
    return s;
  };

  const acquire = async (conn: ConnectionCtx): Promise<{ s: Session; ep: McpEndpointInfo; fresh: boolean }> => {
    const ep = await o.endpoint(conn);
    const key = `${ep.url}\n${JSON.stringify(ep.headers)}`;
    const existing = sessions.get(conn.connectionId);
    if (existing && !existing.closed && existing.key === key) return { s: existing, ep, fresh: false };
    if (existing) await drop(conn.connectionId, existing);
    let p = connecting.get(conn.connectionId);
    if (!p) {
      p = connect(conn, ep, key).finally(() => connecting.delete(conn.connectionId));
      connecting.set(conn.connectionId, p);
    }
    return { s: await p, ep, fresh: true };
  };

  const release = (id: string, s: Session) => {
    s.busy--;
    if (s.busy > 0 || s.closed) return;
    s.idle = setTimeout(() => {
      if (s.busy === 0) void drop(id, s);
    }, keepAlive);
    s.idle.unref?.();
  };

  const listOn = async (client: Client, signal?: AbortSignal): Promise<ProxyToolSpec[]> => {
    const out: ProxyToolSpec[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const r = await client.listTools(cursor ? { cursor } : undefined, {
        timeout: 30_000,
        ...(signal ? { signal } : {}),
      });
      for (const t of r.tools) {
        if (o.include && !o.include(t)) continue;
        out.push({
          name: t.name,
          description: t.description ?? t.title ?? t.name,
          inputSchema: (t.inputSchema ?? { type: 'object' }) as JSONSchema,
          annotations: annotationsFromMcp(t),
        });
      }
      cursor = r.nextCursor;
      if (!cursor) break;
    }
    return out;
  };

  const refreshWith = (conn: ConnectionCtx, s: Session, url: string, signal?: AbortSignal) => {
    let p = refreshing.get(conn.connectionId);
    if (p) return p;
    s.busy++;
    p = listOn(s.client, signal)
      .then((tools) => {
        writeCache(conn, url, tools);
        conn.log.info('remote MCP tools cached', { service: o.service, count: tools.length });
        return tools;
      })
      .finally(() => {
        refreshing.delete(conn.connectionId);
        release(conn.connectionId, s);
      });
    refreshing.set(conn.connectionId, p);
    return p;
  };

  const refresh = async (conn: ConnectionCtx, signal?: AbortSignal) => {
    const { s, ep } = await acquire(conn);
    return refreshWith(conn, s, ep.url, signal);
  };

  const call = async (
    conn: ConnectionCtx,
    spec: ProxyToolSpec,
    args: Record<string, unknown>,
    signal: AbortSignal,
    onProgress: (m: string) => void,
  ): Promise<ToolResult> => {
    const env = { service: o.service, conn };
    const retryable = spec.annotations.readOnlyHint === true;
    for (let attempt = 0; ; attempt++) {
      let acquired: Awaited<ReturnType<typeof acquire>>;
      try {
        acquired = await acquire(conn);
      } catch (err) {
        if (isAuthError(err)) {
          if (attempt === 0) continue;
          conn.authFailed(`${o.service} rejected the stored credentials`);
          return errorResult(`${o.service} rejected the stored credentials; the user may need to reconnect it.`);
        }
        return failureResult(new Error(`cannot connect to ${o.service}'s MCP server: ${(err as Error).message}`), env, {
          signal,
        });
      }
      const { s, ep, fresh } = acquired;
      if (fresh) void refreshWith(conn, s, ep.url).catch(() => undefined);
      s.busy++;
      if (s.idle) {
        clearTimeout(s.idle);
        s.idle = null;
      }
      try {
        const r = (await s.client.callTool(
          { name: spec.name, arguments: args },
          {
            timeout: callTimeout,
            resetTimeoutOnProgress: true,
            signal,
            onprogress: (p: { progress: number; total?: number; message?: string }) =>
              onProgress(p.message ?? (p.total ? `${Math.round((p.progress / p.total) * 100)}%` : String(p.progress))),
          },
        )) as CallToolResult;
        const text = mcpContentToText(r) || (r.isError ? 'the tool failed without a message' : 'done');
        return {
          content: text,
          ...(r.structuredContent !== undefined ? { data: r.structuredContent } : {}),
          ...(r.isError ? { isError: true } : {}),
        };
      } catch (err) {
        if (signal.aborted) return errorResult('cancelled');
        if (isAuthError(err)) {
          await drop(conn.connectionId, s);
          if (attempt === 0) continue;
          conn.authFailed(`${o.service} rejected the stored credentials`);
          return errorResult(`${o.service} rejected the stored credentials; the user may need to reconnect it.`);
        }
        if (err instanceof ProtocolError) return errorResult(`${spec.name} failed: ${err.message}`);
        if (isTransportFailure(err)) {
          await drop(conn.connectionId, s);
          if (attempt === 0 && retryable) continue;
        }
        return errorResult(`${o.service} ${spec.name} failed: ${(err as Error).message}`);
      } finally {
        release(conn.connectionId, s);
      }
    }
  };

  const toTool = (conn: ConnectionCtx, spec: ProxyToolSpec): Tool => ({
    name: spec.name,
    description: spec.description,
    inputSchema: spec.inputSchema,
    annotations: spec.annotations,
    async execute(args, ctx) {
      if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
        return errorResult('tool arguments must be a JSON object');
      }
      return call(conn, spec, (args ?? {}) as Record<string, unknown>, ctx.signal, (m) => ctx.progress(m));
    },
  });

  return {
    tools(conn) {
      const cached = readCache(conn);
      const last = warmedAt.get(conn.connectionId);
      if (!cached && (last === undefined || Date.now() - last > WARM_RETRY_MS)) {
        // Warm the cache for the next discovery; failures (offline, not signed in yet) are quiet.
        warmedAt.set(conn.connectionId, Date.now());
        void refresh(conn).catch((err: unknown) =>
          conn.log.debug('remote MCP tool listing failed', { service: o.service, err: String(err) }),
        );
      }
      return (cached?.tools ?? o.defaults).map((spec) => toTool(conn, spec));
    },
    refresh,
    async close(connectionId) {
      const ids = connectionId ? [connectionId] : [...sessions.keys()];
      for (const id of ids) {
        await connecting.get(id)?.catch(() => undefined);
        const s = sessions.get(id);
        if (s) await drop(id, s);
      }
    },
  };
}
