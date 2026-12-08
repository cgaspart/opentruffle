import {
  AGENT_LIMITS,
  type AppsApi,
  BUILTIN_TOOL_ARGS,
  type Clock,
  type Connection,
  type JSONSchema,
  type Logger,
  type ResolvedToolCall,
  type SqlDb,
  type Tool,
  type ToolAnnotations,
  type ToolIndexEntry,
  type ToolSpec,
} from '@opentruffle/shared';
import { z } from 'zod';
import type { InlinedToolSource } from './context.js';
import { validateArgs } from './runtime/pi.js';
import type { Registry } from './tools/registry.js';
import { lexicalScore, parseJson, truncate } from './util.js';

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
  return qualified
    .replace(/\./g, '__')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 64);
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
  ) {}

  entry(qualified: string): ToolIndexEntry | undefined {
    const r = this.db.prepare<ToolIndexRow>('SELECT * FROM tool_index WHERE qualified_name = ?').get(qualified);
    return r ? rowToEntry(r) : undefined;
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
    const parts = ref.split('.');
    const all = this.entries();
    const matches =
      parts.length === 2
        ? all.filter((e) => e.app_id === parts[0] && e.name === parts[1])
        : parts.length === 1
          ? all.filter((e) => e.name === ref)
          : [];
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
      .filter((q) => this.entry(q) !== undefined)
      .slice(0, limit);
  }

  specs(qualifiedNames: readonly string[]): ToolSpec[] {
    const out: ToolSpec[] = [];
    for (const q of qualifiedNames) {
      const e = this.entry(q);
      if (!e) continue;
      out.push({
        type: 'function',
        function: {
          name: inlinedFunctionName(q),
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
    if (!tool) throw new ToolCallError(`Unknown tool "${name}".`);
    return { callId, name, args, annotations: { ...tool.annotations }, tool };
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
