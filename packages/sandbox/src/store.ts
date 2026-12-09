import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { newId } from '@opentruffle/kernel';
import { BUILTIN_TOOL_ARGS, type Clock, type JSONSchema, type SqlDb, type UserTool } from '@opentruffle/shared';
import { z } from 'zod';

// ---------------------------------------------------------------------------
// Self-authored tools on disk and in `user_tools` (§2.3 `tools/<tool_name>/{tool.py, tool.json}`,
// §4.10). `tool.json` holds the schema and metadata; the row is what `tools_find` searches.
// ---------------------------------------------------------------------------

export const TOOL_NAME_RE = /^[a-z][a-z0-9_]*$/;
export const TOOL_LIMITS = {
  maxNameLength: 64,
  maxCodeBytes: 256 * 1024,
  maxDescriptionChars: 2000,
  maxSchemaBytes: 64 * 1024,
} as const;

/** Names that would shadow the agent's own built-in tools (MD-12). */
export const RESERVED_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...Object.keys(BUILTIN_TOOL_ARGS),
  'tool_create',
  'tool_run',
  'skill_read',
  'app_call',
  'tools_find',
  'meeting_start',
  'meeting_stop',
  'meeting_status',
  'long_context_job',
]);

export class ToolDefinitionError extends Error {
  override name = 'ToolDefinitionError';
}

interface UserToolRow {
  id: string;
  name: string;
  description: string;
  input_schema: string;
  path: string;
  version: number;
  created_by_node_id: number | null;
  enabled: number;
  created_at: number;
}

/** `tool.json` (§4.10). */
export interface ToolManifestFile {
  name: string;
  description: string;
  input_schema: JSONSchema;
  version: number;
  created_at: number;
  updated_at: number;
}

const rowToTool = (r: UserToolRow): UserTool => {
  let schema: JSONSchema = { type: 'object' };
  try {
    schema = JSON.parse(r.input_schema) as JSONSchema;
  } catch {
    // keep the permissive default
  }
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    input_schema: schema,
    path: r.path,
    version: r.version,
    created_by_node_id: r.created_by_node_id,
    enabled: r.enabled === 1,
    created_at: r.created_at,
  };
};

export function validateToolName(name: unknown): asserts name is string {
  if (typeof name !== 'string' || !TOOL_NAME_RE.test(name)) {
    throw new ToolDefinitionError('name must be snake_case: a lowercase letter, then lowercase letters, digits or _');
  }
  if (name.length > TOOL_LIMITS.maxNameLength) {
    throw new ToolDefinitionError(`name longer than ${TOOL_LIMITS.maxNameLength} characters`);
  }
  if (RESERVED_TOOL_NAMES.has(name)) throw new ToolDefinitionError(`"${name}" is reserved`);
}

/**
 * Normalise and check an input schema: a JSON Schema for an object of arguments that the
 * validator understands. A bare `{properties: …}` is accepted as an object schema.
 */
export function normaliseInputSchema(schema: unknown): JSONSchema {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new ToolDefinitionError('schema must be a JSON Schema object');
  }
  const s = { ...(schema as Record<string, unknown>) };
  if (s.type === undefined && (s.properties !== undefined || Object.keys(s).length === 0)) s.type = 'object';
  if (s.type !== 'object') throw new ToolDefinitionError('schema must describe an object ({"type": "object", …})');
  if (Buffer.byteLength(JSON.stringify(s)) > TOOL_LIMITS.maxSchemaBytes) {
    throw new ToolDefinitionError(`schema larger than ${TOOL_LIMITS.maxSchemaBytes} bytes`);
  }
  try {
    z.fromJSONSchema(s as Parameters<typeof z.fromJSONSchema>[0]);
  } catch (err) {
    throw new ToolDefinitionError(`schema is not a usable JSON Schema: ${(err as Error).message}`);
  }
  return s as JSONSchema;
}

/** Validate tool arguments against the tool's schema; returns the parsed arguments or an error message. */
export function validateToolArgs(
  schema: JSONSchema,
  args: unknown,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  let validator: z.ZodType;
  try {
    validator = z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
  } catch (err) {
    return { ok: false, error: `the tool's schema is unusable: ${(err as Error).message}` };
  }
  const r = validator.safeParse(args ?? {});
  if (!r.success) return { ok: false, error: z.prettifyError(r.error) };
  const v = r.data;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, error: 'arguments must be an object' };
  return { ok: true, value: v as Record<string, unknown> };
}

export interface ToolDefinition {
  name: string;
  description: string;
  schema: unknown;
  code: string;
}

export interface UserToolStore {
  readonly root: string;
  dir(name: string): string;
  /** Path to the tool's private KV store outside the container's `/tool` mount (`<root>/.kv/<name>.json`). */
  kvPath(name: string): string;
  get(name: string): UserTool | undefined;
  list(o?: { enabledOnly?: boolean }): UserTool[];
  /** Validate a definition (name, description, schema, code shape) without writing it. */
  validate(def: ToolDefinition): { name: string; description: string; schema: JSONSchema; code: string };
  /** Write tool.py and tool.json and upsert the row (a new version when the tool exists). */
  save(def: ToolDefinition, o?: { createdByNodeId?: number | null }): UserTool;
  setEnabled(name: string, enabled: boolean): UserTool | undefined;
  /** Delete the row, the tool's folder, and its kv store. */
  remove(name: string): boolean;
  code(name: string): string | null;
}

function writeAtomic(path: string, content: string, mode: number) {
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(tmp, content, { mode });
  renameSync(tmp, path);
}

export function createUserToolStore(db: SqlDb, clock: Clock, root: string): UserToolStore {
  const absRoot = resolve(root);
  const kvRoot = resolve(absRoot, '.kv');
  const dir = (name: string) => {
    validateToolName(name);
    const d = resolve(absRoot, name);
    if (!d.startsWith(absRoot + sep)) throw new ToolDefinitionError('invalid tool name');
    return d;
  };
  const kvPath = (name: string) => {
    validateToolName(name);
    const p = resolve(kvRoot, `${name}.json`);
    if (!p.startsWith(kvRoot + sep)) throw new ToolDefinitionError('invalid tool name');
    return p;
  };
  const getRow = (name: string) => db.prepare<UserToolRow>('SELECT * FROM user_tools WHERE name = ?').get(name);

  const validate: UserToolStore['validate'] = (def) => {
    validateToolName(def.name);
    const description = typeof def.description === 'string' ? def.description.trim() : '';
    if (!description) throw new ToolDefinitionError('description is required');
    if (description.length > TOOL_LIMITS.maxDescriptionChars) {
      throw new ToolDefinitionError(`description longer than ${TOOL_LIMITS.maxDescriptionChars} characters`);
    }
    const schema = normaliseInputSchema(def.schema);
    if (typeof def.code !== 'string' || !def.code.trim()) throw new ToolDefinitionError('code is required');
    if (Buffer.byteLength(def.code) > TOOL_LIMITS.maxCodeBytes) {
      throw new ToolDefinitionError(`code larger than ${TOOL_LIMITS.maxCodeBytes} bytes`);
    }
    if (!/^(async\s+)?def\s+run\s*\(/m.test(def.code)) {
      throw new ToolDefinitionError('code must define a top-level function: def run(args, ot): ...');
    }
    return { name: def.name, description, schema, code: def.code };
  };

  return {
    root: absRoot,
    dir,
    kvPath,
    get(name) {
      if (typeof name !== 'string' || !TOOL_NAME_RE.test(name)) return undefined;
      const r = getRow(name);
      return r ? rowToTool(r) : undefined;
    },
    list(o = {}) {
      const rows = db
        .prepare<UserToolRow>(
          `SELECT * FROM user_tools ${o.enabledOnly ? 'WHERE enabled = 1' : ''} ORDER BY name COLLATE NOCASE`,
        )
        .all();
      return rows.map(rowToTool);
    },
    validate,
    save(def, o = {}) {
      const v = validate(def);
      const d = dir(v.name);
      const toolPy = join(d, 'tool.py');
      const toolJson = join(d, 'tool.json');
      const dirExisted = existsSync(d);
      const prevPy = existsSync(toolPy) ? readFileSync(toolPy, 'utf8') : null;
      const prevJson = existsSync(toolJson) ? readFileSync(toolJson, 'utf8') : null;

      return db.transaction(() => {
        const now = clock.now();
        const existing = getRow(v.name);
        const version = existing ? existing.version + 1 : 1;
        const createdAt = existing?.created_at ?? now;
        const manifest: ToolManifestFile = {
          name: v.name,
          description: v.description,
          input_schema: v.schema,
          version,
          created_at: createdAt,
          updated_at: now,
        };
        const schemaText = JSON.stringify(v.schema);
        if (existing) {
          db.prepare(
            'UPDATE user_tools SET description = ?, input_schema = ?, path = ?, version = ?, enabled = 1 WHERE name = ?',
          ).run(v.description, schemaText, toolPy, version, v.name);
        } else {
          db.prepare(
            `INSERT INTO user_tools(id, name, description, input_schema, path, version, created_by_node_id, enabled, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
          ).run(newId(), v.name, v.description, schemaText, toolPy, version, o.createdByNodeId ?? null, createdAt);
        }
        try {
          mkdirSync(d, { recursive: true, mode: 0o755 });
          // Readable by the sandbox's unprivileged user through the read-only mount.
          writeAtomic(toolPy, v.code.endsWith('\n') ? v.code : `${v.code}\n`, 0o644);
          writeAtomic(toolJson, `${JSON.stringify(manifest, null, 2)}\n`, 0o644);
        } catch (err) {
          // Restore disk state before the transaction rolls back DB changes (MD-12).
          try {
            if (prevPy !== null) writeAtomic(toolPy, prevPy, 0o644);
            else rmSync(toolPy, { force: true });
            if (prevJson !== null) writeAtomic(toolJson, prevJson, 0o644);
            else rmSync(toolJson, { force: true });
            if (!dirExisted) rmSync(d, { recursive: true, force: true });
          } catch {
            // best-effort rollback
          }
          throw err;
        }
        return rowToTool(getRow(v.name)!);
      })();
    },
    setEnabled(name, enabled) {
      if (!getRow(name)) return undefined;
      db.prepare('UPDATE user_tools SET enabled = ? WHERE name = ?').run(enabled ? 1 : 0, name);
      const row = getRow(name);
      return row ? rowToTool(row) : undefined;
    },
    remove(name) {
      const r = getRow(name);
      if (!r) return false;
      db.prepare('DELETE FROM user_tools WHERE name = ?').run(name);
      const d = dir(name);
      if (existsSync(d)) rmSync(d, { recursive: true, force: true });
      const kv = kvPath(name);
      if (existsSync(kv)) rmSync(kv, { force: true });
      return true;
    },
    code(name) {
      const r = getRow(name);
      if (!r) return null;
      try {
        return readFileSync(r.path, 'utf8');
      } catch {
        return null;
      }
    },
  };
}
