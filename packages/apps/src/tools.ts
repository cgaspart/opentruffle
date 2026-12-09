import { createHash } from 'node:crypto';
import {
  type App,
  BUILTIN_TOOL_ARGS,
  type Connection,
  JOB_TYPES,
  type JobCtx,
  type JSONSchema,
  markTrustedUserAction,
  stripUntrustedUserAction,
  type Tool,
  type ToolAnnotations,
  type ToolCtx,
  type ToolIndexEntry,
  type ToolProvider,
  type ToolResult,
} from '@opentruffle/shared';
import { z } from 'zod';
import { type AppsRuntime, connectionCtx, isRejectedRefresh } from './connections.js';
import { setupRequest, signInRequest } from './convo.js';
import { appSlug, describeManifest, qualifiedToolName } from './manifest.js';
import { contentToText, McpAuthError, McpUnavailableError } from './mcp-manager.js';

// ---------------------------------------------------------------------------
// Tool index (§4.9 Tool discovery) and app tool calls, plus the apps package's own built-in
// tools (§4.2: app_search, app_install, app_uninstall, connection_status).
// ---------------------------------------------------------------------------

interface DiscoveredTool {
  name: string;
  description: string;
  inputSchema: JSONSchema;
  annotations: ToolAnnotations;
  icon: string | null;
}

/** The app part of qualified names; falls back to the whole bundle id when two apps share a last segment. */
export function appPrefix(rt: AppsRuntime, appId: string): string {
  const slug = appSlug(appId);
  const clash = rt.repo.apps().some((a) => a.id !== appId && appSlug(a.id) === slug);
  return clash ? appId.replace(/[^a-z0-9]+/gi, '-').toLowerCase() : slug;
}

function annotationsOf(t: { annotations?: Record<string, unknown>; _meta?: Record<string, unknown> }): ToolAnnotations {
  const a = t.annotations ?? {};
  const out: ToolAnnotations = {};
  if (typeof a.title === 'string') out.title = a.title;
  for (const k of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) {
    if (typeof a[k] === 'boolean') out[k] = a[k] as boolean;
  }
  const payment = a.payment ?? t._meta?.['dev.opentruffle/payment'];
  if (typeof payment === 'boolean') out.payment = payment;
  return out;
}

const MAX_TOOLS_PER_CONNECTION = 500;
const VALID_TOOL_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** Accept only https:// (no credentials) or raster data:image/ URIs for MCP tool icons. */
export function safeIconSrc(src: unknown): string | null {
  if (typeof src !== 'string') return null;
  const s = src.trim();
  if (!s || s.length > 100_000) return null;
  if (/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(s)) return s;
  try {
    const u = new URL(s);
    if (u.protocol === 'https:' && !u.username && !u.password) return u.href;
  } catch {
    // not a URL
  }
  return null;
}

/** List a connection's tools (MCP `tools/list` or a built-in app's foreground) and rewrite its tool_index rows. */
export async function discoverTools(
  rt: AppsRuntime,
  connectionId: string,
  signal?: AbortSignal,
): Promise<ToolIndexEntry[]> {
  const conn = rt.repo.connection(connectionId);
  if (!conn) throw new Error(`unknown connection ${connectionId}`);
  const manifest = rt.repo.manifest(conn.app_id);
  if (!manifest) throw new Error(`unknown app ${conn.app_id}`);
  const builtin = rt.builtins.get(conn.app_id);
  let found: DiscoveredTool[] = [];
  if (builtin && (builtin.discover || builtin.foreground)) {
    const cctx = connectionCtx(rt, conn, builtin);
    let tools: Tool[] | null = null;
    if (builtin.discover) {
      // A remote MCP preset lists its server's tools now; offline or not signed in yet, the
      // synchronous (cached or curated) list stands in.
      try {
        tools = await builtin.discover(cctx, signal);
      } catch (err) {
        rt.deps.log.warn('built-in tool discovery failed; using its cached list', {
          app: conn.app_id,
          connection: conn.id,
          err: String(err),
        });
      }
    }
    found = (tools ?? builtin.foreground?.(cctx) ?? []).map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: t.annotations,
      icon: manifest.phosphor_icon ?? null,
    }));
  } else if (manifest.foreground || manifest.remote_mcp) {
    // Installed apps, and built-ins that are plain remote MCP presets (no foreground/discover hook).
    const tools = await rt.pool.listTools(conn.id, signal ? { signal } : {});
    found = tools.map((t) => ({
      name: t.name,
      description: t.description ?? t.title ?? t.name,
      inputSchema: t.inputSchema as JSONSchema,
      annotations: annotationsOf(t as { annotations?: Record<string, unknown>; _meta?: Record<string, unknown> }),
      icon: safeIconSrc(t.icons?.[0]?.src) ?? manifest.phosphor_icon ?? null,
    }));
  }
  const seen = new Set<string>();
  const valid: DiscoveredTool[] = [];
  for (const t of found) {
    if (!VALID_TOOL_NAME_RE.test(t.name)) {
      rt.deps.log.warn('ignoring MCP tool with invalid name', { app: conn.app_id, connection: conn.id, name: t.name });
      continue;
    }
    if (seen.has(t.name)) {
      rt.deps.log.warn('ignoring duplicate MCP tool name', { app: conn.app_id, connection: conn.id, name: t.name });
      continue;
    }
    seen.add(t.name);
    if (valid.length >= MAX_TOOLS_PER_CONNECTION) {
      rt.deps.log.warn('truncating MCP tool list at limit', {
        app: conn.app_id,
        connection: conn.id,
        limit: MAX_TOOLS_PER_CONNECTION,
      });
      break;
    }
    valid.push(t);
  }
  const prefix = appPrefix(rt, conn.app_id);
  const entries = valid.map((t) => ({
    qualified_name: qualifiedToolName(prefix, conn, t.name),
    app_id: conn.app_id,
    connection_id: conn.id,
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema,
    annotations: t.annotations,
    icon: t.icon,
  }));
  rt.repo.replaceTools(conn.app_id, conn.id, entries);
  await embedTools(rt, entries).catch((err: unknown) =>
    rt.deps.log.warn('tool embedding failed', { err: String(err) }),
  );
  rt.deps.log.info('tools indexed', { app: conn.app_id, connection: conn.id, count: entries.length });
  return rt.repo.tools({ connectionId: conn.id });
}

/** Embed new or changed tool descriptions for `tools_find` (§4.9). */
async function embedTools(rt: AppsRuntime, entries: Omit<ToolIndexEntry, 'updated_at'>[]): Promise<void> {
  const embed = rt.deps.embed;
  if (!embed || !entries.length) return;
  const todo = entries
    .map((e) => {
      const text = `${e.qualified_name}: ${e.annotations.title ? `${e.annotations.title}. ` : ''}${e.description}`;
      return { e, text, hash: createHash('sha256').update(text).digest('hex') };
    })
    .filter((x) => rt.repo.embedding(x.e.qualified_name)?.text_hash !== x.hash);
  for (let i = 0; i < todo.length; i += 32) {
    const batch = todo.slice(i, i + 32);
    const vecs = await embed.embed(
      batch.map((b) => b.text),
      'doc',
    );
    batch.forEach((b, j) => {
      const v = vecs[j];
      if (v) rt.repo.putEmbedding(b.e.qualified_name, v, b.hash);
    });
  }
}

export interface ToolSearchHit {
  entry: ToolIndexEntry;
  score: number;
}

const words = (s: string) =>
  s
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 1);

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/**
 * Hybrid search over the tool index (§4.2 `tools_find`, §4.9): lexical matches on the qualified
 * name, title and description fused (reciprocal rank) with cosine similarity against the
 * embeddings `discoverTools` stores. Works lexically only when no embedder is configured.
 */
export async function findTools(
  rt: AppsRuntime,
  query: string,
  o: { app?: string; limit?: number } = {},
): Promise<ToolSearchHit[]> {
  const all = rt.repo.tools().filter((t) => !o.app || t.app_id === o.app || t.qualified_name.startsWith(`${o.app}.`));
  const limit = o.limit ?? 10;
  const q = query.trim();
  if (!all.length || !q) return all.slice(0, limit).map((entry) => ({ entry, score: 0 }));
  const terms = words(q);
  const lexical = all
    .map((entry) => {
      const name = entry.qualified_name.toLowerCase();
      const hay = words(`${entry.qualified_name} ${entry.annotations.title ?? ''} ${entry.description}`);
      let score = 0;
      for (const t of terms) {
        if (name.includes(t)) score += 3;
        score += hay.filter((w) => w === t).length + hay.filter((w) => w !== t && w.startsWith(t)).length * 0.5;
      }
      return { entry, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  let semantic: { entry: ToolIndexEntry; score: number }[] = [];
  if (rt.deps.embed) {
    try {
      const [qv] = await rt.deps.embed.embed([q], 'query');
      if (qv) {
        semantic = all
          .map((entry) => {
            const v = rt.repo.embeddingVector(entry.qualified_name);
            return { entry, score: v ? cosine(qv, v) : -1 };
          })
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score);
      }
    } catch (err) {
      rt.deps.log.warn('tool search embedding failed; using lexical matches only', { err: String(err) });
    }
  }
  const K = 60;
  const fused = new Map<string, ToolSearchHit>();
  for (const list of [lexical, semantic]) {
    list.forEach((x, rank) => {
      const cur = fused.get(x.entry.qualified_name) ?? { entry: x.entry, score: 0 };
      cur.score += 1 / (K + rank + 1);
      fused.set(x.entry.qualified_name, cur);
    });
  }
  return [...fused.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

export function registerToolIndexJob(rt: AppsRuntime): void {
  rt.deps.jobs.register(JOB_TYPES.toolIndexRefresh, async (payload: unknown, ctx: JobCtx) => {
    const p = z.object({ connection_id: z.string().optional(), app_id: z.string().optional() }).parse(payload ?? {});
    const conns = p.connection_id
      ? [p.connection_id]
      : rt.repo
          .connections(p.app_id)
          .filter((c) => c.status === 'ok')
          .map((c) => c.id);
    const counts: Record<string, number> = {};
    for (const id of conns) {
      if (ctx.signal.aborted) break;
      try {
        counts[id] = (await discoverTools(rt, id, ctx.signal)).length;
      } catch (err) {
        ctx.log.warn('tool discovery failed', { connection: id, err: String(err) });
      }
    }
    return counts;
  });
}

const errorResult = (content: string): ToolResult => ({ content, isError: true });

const SIGN_IN_HINT = 'They can sign in again from the prompt shown in the conversation, or in Settings → Apps.';

/** A failed call because the connection must be signed in again: ask the user inline (C5). */
function signInResult(app: App, conn: Connection, content: string, detail?: string): ToolResult {
  return {
    content: `${content}. ${SIGN_IN_HINT}`,
    isError: true,
    data: markTrustedUserAction({}, signInRequest({ appId: app.id, appName: app.name, connection: conn, detail })),
  };
}

/**
 * Does the connection need a new sign-in now? A single 401 or refused refresh can be transient:
 * only once A5 tripped (three in a row) does a failed call ask the user to sign in again.
 */
const needsAuth = (rt: AppsRuntime, conn: Connection) => rt.repo.connection(conn.id)?.status === 'needs_auth';

/** A built-in tool failed and its connection now needs sign-in (A5 tripped): add the prompt. */
function withSignInPrompt(rt: AppsRuntime, app: App, conn: Connection, res: ToolResult): ToolResult {
  const cleanData = stripUntrustedUserAction(res.data);
  if (!res.isError || !needsAuth(rt, conn)) {
    return cleanData === res.data ? res : { ...res, data: cleanData };
  }
  const prompt = signInRequest({ appId: app.id, appName: app.name, connection: conn });
  const base =
    cleanData && typeof cleanData === 'object' && !Array.isArray(cleanData)
      ? (cleanData as Record<string, unknown>)
      : cleanData !== undefined
        ? { result: cleanData }
        : {};
  return {
    ...res,
    content: `${res.content}\n${app.name} (${conn.label}) needs the user to sign in again. ${SIGN_IN_HINT}`,
    data: markTrustedUserAction(base, prompt),
  };
}

/** `AppsApi.callTool`: execute an indexed app tool. The permission gate ran in the agent already. */
export async function callAppTool(
  rt: AppsRuntime,
  qualifiedName: string,
  args: unknown,
  ctx: ToolCtx,
): Promise<ToolResult> {
  const entry = rt.repo.tool(qualifiedName);
  if (!entry?.connection_id) return errorResult(`unknown tool ${qualifiedName}; use tools_find to look it up`);
  const conn = rt.repo.connection(entry.connection_id);
  const app = rt.repo.app(entry.app_id);
  if (!conn || !app) return errorResult(`the app behind ${qualifiedName} was removed`);
  if (!app.enabled || conn.status === 'disabled') return errorResult(`${app.name} (${conn.label}) is disabled`);
  if (conn.status === 'needs_auth') {
    return signInResult(app, conn, `${app.name} (${conn.label}) needs the user to sign in again`);
  }
  if (rt.deps.settings.get('airgap') && app.manifest.requires_internet) {
    return errorResult(`${app.name} needs the internet and air-gap mode is on`);
  }
  if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
    return errorResult('tool arguments must be a JSON object');
  }
  const a = (args ?? {}) as Record<string, unknown>;
  const builtin = rt.builtins.get(app.id);
  if (builtin && (builtin.foreground || !app.manifest.remote_mcp)) {
    const tool = builtin.foreground?.(connectionCtx(rt, conn, builtin)).find((t) => t.name === entry.name);
    if (!tool) return errorResult(`${app.name} no longer offers ${entry.name}`);
    try {
      const res = await tool.execute(a, { ...ctx, connectionId: conn.id });
      if (!res.isError) await rt.authOk(conn.id);
      return withSignInPrompt(rt, app, conn, res);
    } catch (err) {
      // A revoked refresh token surfaces from ctx.secret('access_token'): count it (A5).
      if (isRejectedRefresh(err)) {
        await rt.authFailed(conn.id, err.message);
        const msg = `${app.name} (${conn.label}) could not sign in: ${err.message}`;
        return needsAuth(rt, conn) ? signInResult(app, conn, msg, err.message) : errorResult(msg);
      }
      if ((err as Error).name === 'AbortError' || ctx.signal.aborted) return errorResult('cancelled');
      return errorResult(`${entry.name} failed: ${(err as Error).message}`);
    }
  }
  try {
    const r = await rt.pool.callTool(conn.id, entry.name, a, {
      signal: ctx.signal,
      onProgress: (m) => ctx.progress(m),
      // Only side-effect-free tools may be re-sent after a broken connection.
      idempotent: entry.annotations.readOnlyHint === true || entry.annotations.idempotentHint === true,
    });
    await rt.authOk(conn.id);
    // Strip untrusted `user_action` from remote/container MCP structuredContent (N-CR-1).
    const safeStructured =
      r.structuredContent !== undefined ? stripUntrustedUserAction(r.structuredContent) : undefined;
    return {
      content: contentToText(r) || (r.isError ? 'the tool failed without a message' : 'done'),
      ...(safeStructured !== undefined ? { data: safeStructured } : {}),
      ...(r.isError ? { isError: true } : {}),
    };
  } catch (err) {
    if (err instanceof McpAuthError) {
      await rt.authFailed(conn.id, err.message);
      const msg = `${app.name} rejected our credentials: ${err.message}`;
      return needsAuth(rt, conn) ? signInResult(app, conn, msg, err.message) : errorResult(msg);
    }
    if ((err as Error).name === 'AbortError' || ctx.signal.aborted) return errorResult('cancelled');
    if (err instanceof McpUnavailableError) return errorResult(err.message);
    return errorResult(`${entry.name} failed: ${(err as Error).message}`);
  }
}

// --- the apps ToolProvider -----------------------------------------------------------------

export interface AppsToolsDeps {
  rt: AppsRuntime;
  search(
    q: string,
  ): Promise<{ bundle_id: string; name: string; description: string; installed?: boolean; builtin: boolean }[]>;
  install(source: string): Promise<{
    status: string;
    app_id: string;
    /** The app's display name once the source resolved (else the app id or the source). */
    app_name: string;
    connection_id: string | null;
    error: string | null;
    session_id: string;
    prompt_type: string | null;
  }>;
  uninstall(appId: string): Promise<void>;
}

const schema = (s: z.ZodType) => z.toJSONSchema(s, { io: 'input' }) as JSONSchema;

function statusLine(rt: AppsRuntime, c: Connection): string {
  const st = rt.repo.state(c.id);
  const tools = rt.repo.tools({ connectionId: c.id }).length;
  const last = st?.last_cycle_at
    ? `, last sync ${new Date(st.last_cycle_at).toISOString()} (${st.last_cycle_status}${st.last_error ? `: ${st.last_error}` : ''})`
    : '';
  return `- ${c.label} [${c.status}${c.consecutive_auth_failures ? `, ${c.consecutive_auth_failures} auth failures` : ''}] permission=${c.permission}, ${tools} tools${last}`;
}

export function appsToolProvider(d: AppsToolsDeps): ToolProvider {
  const { rt } = d;
  const tools: Tool[] = [
    {
      name: 'app_search',
      description: 'Search the app catalog (built-in connectors and the App Store) for apps that can be installed.',
      inputSchema: schema(BUILTIN_TOOL_ARGS.app_search),
      annotations: { readOnlyHint: true },
      async execute(args) {
        const p = BUILTIN_TOOL_ARGS.app_search.safeParse(args);
        if (!p.success) return errorResult(`invalid arguments: ${z.prettifyError(p.error)}`);
        if (rt.deps.settings.get('airgap')) return errorResult('the App Store is disabled in air-gap mode');
        const hits = (await d.search(p.data.query)).slice(0, 10);
        if (!hits.length) return { content: `No apps match "${p.data.query}".`, data: [] };
        return {
          content: hits
            .map(
              (h) =>
                `- ${h.bundle_id}: ${h.name} — ${h.description}${h.installed ? ' (installed)' : ''}${h.builtin ? ' (built in)' : ''}`,
            )
            .join('\n'),
          data: hits,
        };
      },
    },
    {
      name: 'app_install',
      description:
        'Install an app: a catalog bundle id, an OCI image, a git URL, a local path or a remote MCP server URL. ' +
        'Always needs the user’s approval. When the app needs the user (a sign-in, a few details), a setup prompt ' +
        'appears in the conversation for them to finish; tell them it is there.',
      inputSchema: schema(BUILTIN_TOOL_ARGS.app_install),
      annotations: { readOnlyHint: false, destructiveHint: false },
      async execute(args) {
        const p = BUILTIN_TOOL_ARGS.app_install.safeParse(args);
        if (!p.success) return errorResult(`invalid arguments: ${z.prettifyError(p.error)}`);
        if (rt.deps.settings.get('airgap')) {
          const src = p.data.source.trim();
          const b = rt.builtins.get(src);
          const isLocal =
            src.startsWith('file://') ||
            src.startsWith('/') ||
            src.startsWith('./') ||
            src.startsWith('../') ||
            src.startsWith('~/');
          if (!isLocal && b?.manifest.requires_internet !== false) {
            return errorResult('installing remote apps is disabled in air-gap mode');
          }
        }
        try {
          const s = await d.install(p.data.source);
          if (s.status === 'error') return errorResult(`installation failed: ${s.error}`);
          if (s.status === 'cancelled') {
            return errorResult(`installation was cancelled${s.error ? `: ${s.error}` : ''}`);
          }
          if (s.status === 'done') {
            const tools = rt.repo.tools({ appId: s.app_id }).map((t) => t.qualified_name);
            return {
              content: `Installed ${s.app_id}.${tools.length ? ` Tools: ${tools.join(', ')}` : ''}`,
              data: s,
            };
          }
          const prompt = setupRequest({
            sessionId: s.session_id,
            appId: s.app_id || p.data.source,
            appName: s.app_name || s.app_id || p.data.source,
            connectionId: s.connection_id,
            promptType: s.prompt_type,
            source: p.data.source,
          });
          return {
            content:
              `Installation of ${prompt.app_name} has started and needs the user (${s.prompt_type ?? 'setup'}). ` +
              'A setup prompt is shown in the conversation: ask them to finish it there (or in Settings → Apps).',
            data: markTrustedUserAction({ ...s }, prompt),
          };
        } catch (err) {
          return errorResult(`installation failed: ${(err as Error).message}`);
        }
      },
    },
    {
      name: 'app_uninstall',
      description:
        'Uninstall an app and all its connections (its synced data is kept). Always needs the user’s approval.',
      inputSchema: schema(BUILTIN_TOOL_ARGS.app_uninstall),
      annotations: { readOnlyHint: false, destructiveHint: true },
      async execute(args) {
        const p = BUILTIN_TOOL_ARGS.app_uninstall.safeParse(args);
        if (!p.success) return errorResult(`invalid arguments: ${z.prettifyError(p.error)}`);
        const app = rt.repo.app(p.data.app_id);
        if (!app) return errorResult(`${p.data.app_id} is not installed`);
        await d.uninstall(app.id);
        return { content: `Uninstalled ${app.name}.` };
      },
    },
    {
      name: 'connection_status',
      description:
        'Installed apps and the state of each connection (signed in, needs sign-in, last background sync, tools).',
      inputSchema: schema(BUILTIN_TOOL_ARGS.connection_status),
      annotations: { readOnlyHint: true },
      async execute(args) {
        const p = BUILTIN_TOOL_ARGS.connection_status.safeParse(args);
        if (!p.success) return errorResult(`invalid arguments: ${z.prettifyError(p.error)}`);
        const apps = rt.repo.apps().filter((a) => !p.data.app_id || a.id === p.data.app_id);
        if (!apps.length)
          return { content: p.data.app_id ? `${p.data.app_id} is not installed.` : 'No apps are installed.' };
        const lines = apps.flatMap((a) => [
          `${describeManifest({ ...a.manifest, bundle_id: a.id, name: a.name, version: a.version })}${a.enabled ? '' : ' (disabled)'}`,
          ...rt.repo.connections(a.id).map((c) => statusLine(rt, c)),
        ]);
        return {
          content: lines.join('\n'),
          data: apps.map((a) => ({ app_id: a.id, connections: rt.repo.connections(a.id) })),
        };
      },
    },
  ];
  return { id: 'apps', tools: () => tools };
}
