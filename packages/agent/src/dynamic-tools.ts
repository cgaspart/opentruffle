import {
  AGENT_LIMITS,
  type AppsApi,
  BUILTIN_TOOL_ARGS,
  type Clock,
  type Connection,
  type JSONSchema,
  type Logger,
  type ResolvedToolCall,
  type SettingsRepo,
  type SqlDb,
  type Tool,
  type ToolAnnotations,
  type ToolIndexEntry,
  type ToolSpec,
} from '@opentruffle/shared';
import { z } from 'zod';
import type { InlinedToolSource } from './context.js';
import { validateArgs } from './runtime/pi.js';
import { callAnnotations } from './tools/gate.js';
import type { Registry } from './tools/registry.js';
import { lexicalScore, parseJson, parseJsonObject, sha256, truncate } from './util.js';

interface ToolIndexRow {
  qualified_name: string;
  app_id: string;
  connection_id: string | null;
  name: string;
  description: string;
  input_schema: string;
  annotations: string;
  icon: string | null;
  updated_at: number;
}

interface UserToolRow {
  name: string;
  description: string;
  input_schema: string;
  enabled: number;
}

type ConnectionGateInfo = Pick<Connection, 'id' | 'permission' | 'allow_proactive_writes' | 'review_notes'>;

const rowToEntry = (r: ToolIndexRow): ToolIndexEntry => ({
  qualified_name: r.qualified_name,
  app_id: r.app_id,
  connection_id: r.connection_id,
  name: r.name,
  description: r.description,
  input_schema: parseJson<JSONSchema>(r.input_schema, { type: 'object' }),
  annotations: parseJson<ToolAnnotations>(r.annotations, {}),
  icon: r.icon,
  updated_at: r.updated_at,
});

/** Engine function name of an inlined app tool: `gmail.work.search` → `gmail__work__search`. */
export function inlinedFunctionName(qualified: string): string {
  const clean = qualified.replace(/\./g, '__').replace(/[^a-zA-Z0-9_-]/g, '_');
  if (clean.length <= 64) return clean;
  return `${clean.slice(0, 55)}_${sha256(qualified).slice(0, 8)}`;
}

/** JSON Schema (input mode, so defaulted fields stay optional) for a zod schema. */
export const jsonSchemaOf = (s: z.ZodType): JSONSchema => {
  const { $schema: _drop, ...rest } = z.toJSONSchema(s, { io: 'input', unrepresentable: 'any' }) as Record<
    string,
    unknown
  >;
  return rest;
};

export class ToolCallError extends Error {
  override name = 'ToolCallError';
}

/**
 * App tools behind the stable toolset (§4.2): `tools_find` searches `tool_index` and
 * `user_tools`; `app_call` runs an indexed tool by qualified name; the user's most used app
 * tools are inlined per thread. Every app call is resolved to its indexed tool and connection
 * here, so the permission gate sees the real tool, never the `app_call` wrapper.
 */
export class DynamicTools implements InlinedToolSource {
  constructor(
    private readonly db: SqlDb,
    private readonly clock: Clock,
    private readonly log: Logger,
    private readonly registry: Registry,
    private readonly apps: () => AppsApi | undefined,
    private readonly settings?: SettingsRepo,
  ) {}

  private isAirgap(): boolean {
    if (this.settings) return this.settings.get('airgap');
    const row = this.db.prepare<{ value: string }>("SELECT value FROM settings WHERE key = 'airgap'").get();
    return row?.value === 'true';
  }

  private unavailableReason(e: ToolIndexEntry): string | null {
    const app = this.db
      .prepare<{ enabled: number; source: string; manifest: string }>(
        'SELECT enabled, source, manifest FROM apps WHERE id = ?',
      )
      .get(e.app_id);
    if (app) {
      if (app.enabled === 0) return `App "${e.app_id}" is disabled.`;
      if (this.isAirgap()) {
        const manifest = parseJsonObject(app.manifest);
        if (app.source === 'remote_mcp' || manifest?.requires_internet === true) {
          return `App "${e.app_id}" requires the internet and air-gap mode is on.`;
        }
      }
    }
    if (e.connection_id) {
      const conn = this.db
        .prepare<{ status: string }>('SELECT status FROM connections WHERE id = ?')
        .get(e.connection_id);
      if (conn && conn.status === 'disabled') return `Connection "${e.connection_id}" is disabled.`;
    }
    return null;
  }

  private isAvailable(e: ToolIndexEntry): boolean {
    return this.unavailableReason(e) === null;
  }

  entry(qualified: string): ToolIndexEntry | undefined {
    const r = this.db.prepare<ToolIndexRow>('SELECT * FROM tool_index WHERE qualified_name = ?').get(qualified);
    return r ? rowToEntry(r) : undefined;
  }

  /**
   * Icons of indexed app tools (A10: a manifest `phosphor_icon` name or a safe MCP icon URL), keyed
   * by qualified name and by the engine function name an inlined tool is called with, so a client
   * can show the icon of any tool call it sees (`app_call` carries the qualified name in its args).
   */
  toolIcons(): Record<string, string> {
    const out: Record<string, string> = {};
    const rows = this.db
      .prepare<{ qualified_name: string; icon: string | null }>(
        "SELECT qualified_name, icon FROM tool_index WHERE icon IS NOT NULL AND icon <> '' ORDER BY qualified_name",
      )
      .all();
    for (const r of rows) {
      if (!r.icon) continue;
      out[r.qualified_name] = r.icon;
      out[inlinedFunctionName(r.qualified_name)] = r.icon;
    }
    return out;
  }

  private entries(): ToolIndexEntry[] {
    return this.db.prepare<ToolIndexRow>('SELECT * FROM tool_index ORDER BY qualified_name').all().map(rowToEntry);
  }

  /**
   * Resolve a model-supplied tool reference: the exact qualified name, or `app.tool` /
   * `tool` when that identifies exactly one indexed tool.
   */
  resolveAppTool(ref: string): ToolIndexEntry | undefined {
    const exact = this.entry(ref);
    if (exact) return exact;
    const all = this.entries();
    const lastDot = ref.lastIndexOf('.');
    let matches: ToolIndexEntry[];
    if (lastDot < 0) {
      matches = all.filter((e) => e.name === ref);
    } else {
      const appRef = ref.slice(0, lastDot);
      const toolRef = ref.slice(lastDot + 1);
      matches = all.filter(
        (e) =>
          e.name === toolRef &&
          (e.app_id === appRef || e.qualified_name.split('.')[0] === appRef || e.app_id.split('.').at(-1) === appRef),
      );
    }
    return matches.length === 1 ? matches[0] : undefined;
  }

  connection(id: string | null): ConnectionGateInfo | undefined {
    if (!id) return undefined;
    const r = this.db
      .prepare<{
        id: string;
        permission: Connection['permission'];
        allow_proactive_writes: number;
        review_notes: string | null;
      }>('SELECT id, permission, allow_proactive_writes, review_notes FROM connections WHERE id = ?')
      .get(id);
    return r ? { ...r, allow_proactive_writes: r.allow_proactive_writes === 1 } : undefined;
  }

  // --- inlined top tools ----------------------------------------------------------------

  /** Top app tools by recent usage (§4.2: inlined at thread creation, refreshed at compaction). */
  topTools(limit: number = AGENT_LIMITS.inlinedTopTools, sinceMs = 30 * 86_400_000): string[] {
    const rows = this.db
      .prepare<{ q: string; c: number }>(
        `SELECT json_extract(data, '$.qualified') AS q, COUNT(*) AS c FROM nodes
         WHERE kind = 'tool_call' AND created_at > ? AND json_extract(data, '$.qualified') IS NOT NULL
         GROUP BY q ORDER BY c DESC, q ASC LIMIT ?`,
      )
      .all(this.clock.now() - sinceMs, limit * 2);
    return rows
      .map((r) => r.q)
      .filter((q) => {
        const e = this.entry(q);
        return e !== undefined && this.isAvailable(e);
      })
      .slice(0, limit);
  }

  specs(qualifiedNames: readonly string[]): ToolSpec[] {
    const out: ToolSpec[] = [];
    const seen = new Set<string>();
    for (const q of qualifiedNames) {
      const e = this.entry(q);
      if (!e) continue;
      const fnName = inlinedFunctionName(q);
      if (seen.has(fnName)) continue;
      seen.add(fnName);
      out.push({
        type: 'function',
        function: {
          name: fnName,
          description: `[${e.qualified_name}] ${e.description}`,
          parameters: e.input_schema,
        },
      });
    }
    return out;
  }

  // --- resolution -----------------------------------------------------------------------

  /** A Tool that runs an indexed app tool through AppsApi (args validated against its schema). */
  appTool(e: ToolIndexEntry): Tool {
    return {
      name: e.qualified_name,
      description: e.description,
      inputSchema: e.input_schema,
      annotations: {
        readOnlyHint: e.annotations.readOnlyHint,
        destructiveHint: e.annotations.destructiveHint,
        payment: e.annotations.payment,
      },
      execute: async (args, ctx) => {
        const apps = this.apps();
        if (!apps) {
          this.log.warn('app tool called but the apps module is not wired', { tool: e.qualified_name });
          return { content: 'Apps are not available on this box right now.', isError: true };
        }
        let valid: unknown;
        try {
          valid = validateArgs(e.qualified_name, e.input_schema, args);
        } catch (err) {
          return { content: `Invalid arguments for ${e.qualified_name}: ${(err as Error).message}`, isError: true };
        }
        return apps.callTool(e.qualified_name, valid, {
          ...ctx,
          ...(e.connection_id ? { connectionId: e.connection_id } : {}),
        });
      },
    };
  }

  private resolvedApp(callId: string, e: ToolIndexEntry, args: unknown): ResolvedToolCall {
    const why = this.unavailableReason(e);
    if (why) throw new ToolCallError(why);
    const conn = this.connection(e.connection_id);
    return {
      callId,
      name: e.qualified_name,
      args,
      annotations: e.annotations,
      appId: e.app_id,
      ...(conn ? { connection: conn } : {}),
      tool: this.appTool(e),
    };
  }

  /**
   * Resolve a call by engine function name: `app_call` and inlined app tools resolve to the
   * indexed app tool (with its connection); anything else to the registered built-in.
   * Throws ToolCallError when the reference cannot be resolved.
   */
  resolve(callId: string, name: string, args: unknown, inlined: readonly string[] = []): ResolvedToolCall {
    if (name === 'app_call') {
      const parsed = BUILTIN_TOOL_ARGS.app_call.safeParse(args);
      if (!parsed.success)
        throw new ToolCallError('app_call needs {"tool": "<app>.<connection>.<tool>", "args": {...}}');
      const e = this.resolveAppTool(parsed.data.tool);
      if (!e) {
        throw new ToolCallError(
          `No installed tool named "${parsed.data.tool}". Use tools_find to look up the exact qualified name.`,
        );
      }
      return this.resolvedApp(callId, e, parsed.data.args);
    }
    for (const q of inlined) {
      if (inlinedFunctionName(q) === name) {
        const e = this.entry(q);
        if (e) return this.resolvedApp(callId, e, args);
      }
    }
    if (name.includes('.')) {
      const e = this.resolveAppTool(name);
      if (e) return this.resolvedApp(callId, e, args);
    }
    const tool = this.registry.resolve(name);
    if (tool) return { callId, name, args, annotations: callAnnotations(tool, args), tool };
    const user = this.resolveUserTool(callId, name, args);
    if (user) return user;
    throw new ToolCallError(`Unknown tool "${name}".`);
  }

  /**
   * A self-authored tool called by its own name (§4.10 "tools can be scheduled": a schedule's
   * `gate_tool` or `{type: "tool"}` action, or the model calling it directly) runs as
   * `tool_run({name, args})`, so it gets the same validation, sandbox and per-call gating of its
   * `ot.call_tool` calls. Only enabled tools resolve, and only while the sandbox provides tool_run.
   */
  private resolveUserTool(callId: string, name: string, args: unknown): ResolvedToolCall | null {
    if (!/^[a-z][a-z0-9_]*$/.test(name)) return null;
    const runner = this.registry.resolve('tool_run');
    if (!runner) return null;
    let row: { enabled: number } | undefined;
    try {
      row = this.db.prepare<{ enabled: number }>('SELECT enabled FROM user_tools WHERE name = ?').get(name);
    } catch {
      return null;
    }
    if (!row) return null;
    if (row.enabled !== 1)
      throw new ToolCallError(`The tool "${name}" is disabled. The user can enable it in Settings → Tools.`);
    const runArgs = { name, args: args && typeof args === 'object' && !Array.isArray(args) ? args : {} };
    return { callId, name: 'tool_run', args: runArgs, annotations: callAnnotations(runner, runArgs), tool: runner };
  }

  /**
   * §4.2 app_call order: validate the arguments against the indexed schema *before* the
   * permission gate, so invalid calls never create an approval. Returns the call with validated
   * (coerced) arguments; throws ToolCallError with the validation message. Built-ins pass
   * through (the runtime validates them against the toolset before the gate).
   */
  validated(r: ResolvedToolCall): ResolvedToolCall {
    if (!r.appId || !r.tool) return r;
    try {
      return { ...r, args: validateArgs(r.name, r.tool.inputSchema, r.args) };
    } catch (err) {
      throw new ToolCallError(`Invalid arguments for ${r.name}: ${(err as Error).message}`);
    }
  }

  // --- meta tools -----------------------------------------------------------------------

  find(query: string, app?: string, limit = 8): string {
    const q = query.trim();
    const appFilter = app?.trim().toLowerCase();
    const candidates: { score: number; text: string }[] = [];
    for (const e of this.entries()) {
      if (!this.isAvailable(e)) continue;
      if (
        appFilter &&
        !e.app_id.toLowerCase().startsWith(appFilter) &&
        !e.qualified_name.toLowerCase().startsWith(appFilter)
      ) {
        continue;
      }
      const score = q
        ? lexicalScore(q, `${e.qualified_name.replace(/[._]/g, ' ')} ${e.name.replace(/_/g, ' ')} ${e.description}`)
        : 0.01;
      if (score <= 0) continue;
      const mode = e.annotations.readOnlyHint
        ? 'read-only'
        : e.annotations.payment
          ? 'payment, needs approval'
          : 'writes';
      candidates.push({
        score,
        text: `${e.qualified_name} — ${truncate(e.description, 400)} (${mode})\n   Call: app_call({"tool": "${e.qualified_name}", "args": {…}})\n   Args schema: ${truncate(JSON.stringify(e.input_schema), 2000)}`,
      });
    }
    if (!appFilter) {
      const users = this.db
        .prepare<UserToolRow>(
          'SELECT name, description, input_schema, enabled FROM user_tools WHERE enabled = 1 ORDER BY name',
        )
        .all();
      for (const u of users) {
        const score = q ? lexicalScore(q, `${u.name.replace(/_/g, ' ')} ${u.description}`) : 0.01;
        if (score <= 0) continue;
        candidates.push({
          score,
          text: `${u.name} — ${truncate(u.description, 400)} (self-authored tool)\n   Call: tool_run({"name": "${u.name}", "args": {…}})\n   Args schema: ${truncate(u.input_schema, 2000)}`,
        });
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    const top = candidates.slice(0, limit);
    if (top.length === 0) {
      return `No installed tools match "${q}"${appFilter ? ` in app "${app}"` : ''}. Try other words, or app_search to find an app to install.`;
    }
    return `Tools matching "${q}":\n${top.map((t, i) => `${i + 1}. ${t.text}`).join('\n')}`;
  }

  /** `tools_find` and `app_call` (provider 'agent'). */
  metaTools(): Tool[] {
    return [
      {
        name: 'tools_find',
        description:
          'Search the tools of every installed app and your self-authored tools. Returns qualified names, descriptions and argument schemas. Use it before app_call.',
        inputSchema: jsonSchemaOf(BUILTIN_TOOL_ARGS.tools_find),
        annotations: { readOnlyHint: true },
        execute: async (args) => {
          const a = BUILTIN_TOOL_ARGS.tools_find.parse(args);
          return { content: this.find(a.query, a.app) };
        },
      },
      {
        name: 'app_call',
        description:
          'Run an installed app tool by its qualified name (<app>.<connection>.<tool>, from tools_find) with arguments matching its schema. Writes go through the permission system and may need approval.',
        inputSchema: jsonSchemaOf(BUILTIN_TOOL_ARGS.app_call),
        // The gate classifies the resolved app tool, not this wrapper.
        annotations: { readOnlyHint: true },
        execute: async (args, ctx) => {
          const resolved = this.resolve(`app_call:${ctx.runId}`, 'app_call', args);
          return resolved.tool!.execute(resolved.args, ctx);
        },
      },
    ];
  }
}
