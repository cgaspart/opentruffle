import { ALWAYS_WRITE_PATTERNS, type SqlDb, type ToolAnnotations } from '@opentruffle/shared';
import { parseJson } from './util.js';

/**
 * Read-only view of the apps package's `tool_index` (§3.3): qualified app tools
 * (`<app>.<connection>.<tool>`) with their annotations. Proactive uses it to find a connection's
 * read-only tools (calendar events, onboarding research) and to refuse write tools where only
 * reads are acceptable (live cards). Built-in tools are not indexed.
 */

export interface IndexedTool {
  qualified_name: string;
  app_id: string;
  connection_id: string | null;
  name: string;
  description: string;
  annotations: ToolAnnotations;
}

interface Row {
  qualified_name: string;
  app_id: string;
  connection_id: string | null;
  name: string;
  description: string;
  annotations: string;
}

const COLS = 'qualified_name, app_id, connection_id, name, description, annotations';
const T_COLS = COLS.split(', ')
  .map((c) => `t.${c}`)
  .join(', ');

const toTool = (r: Row): IndexedTool => ({
  qualified_name: r.qualified_name,
  app_id: r.app_id,
  connection_id: r.connection_id,
  name: r.name,
  description: r.description,
  annotations: parseJson<ToolAnnotations>(r.annotations, {}),
});

/** The bare tool name of a qualified `<app>.<connection>.<tool>` (or the name itself). */
export function bareName(name: string): string {
  const parts = name.split('.');
  return parts.length >= 3 ? parts.slice(2).join('.') : name;
}

/**
 * Local, side-effect-free read-only built-in tools safe for unattended polling (`live.tool`) and
 * schedule gates (`gate_tool`). Excludes mutating built-ins (`notify_user`, `schedule_*`,
 * `memory_write`, `profile_set`, `home_card_*`, `browser_*`, `long_context_job`, `tool_run`, etc.),
 * outbound-network built-ins (`web_fetch`, `web_search`), and self-authored `user_tools` (CR-1, MD-4, N-MD-12).
 */
export const READ_ONLY_BUILTIN_TOOLS: ReadonlySet<string> = new Set([
  'schedule_list',
  'connection_status',
  'threads_list',
  'memory_search',
  'history_search',
  'history_read',
  'history_expand',
  'map_query',
  'tools_find',
  'skill_read',
  'attachment_read',
  'doc_extract',
]);

/** Whether an app tool only reads (mirrors the permission gate's `isWrite`, §4.3). */
export function isReadOnlyTool(t: Pick<IndexedTool, 'name' | 'annotations'>): boolean {
  const a = t.annotations;
  return (
    a.readOnlyHint === true &&
    a.destructiveHint !== true &&
    a.payment !== true &&
    !ALWAYS_WRITE_PATTERNS.some((re) => re.test(bareName(t.name)))
  );
}

/**
 * Fail-closed check for read-only tools used unattended (live-card polling, schedule gates,
 * card-action read classification): requires EITHER an indexed app tool with `isReadOnlyTool(t)`
 * OR explicit membership in `READ_ONLY_BUILTIN_TOOLS`.
 */
export function isAllowedReadOnlyTool(db: SqlDb, toolName: string): boolean {
  if (READ_ONLY_BUILTIN_TOOLS.has(toolName)) return true;
  const t = indexedTool(db, toolName);
  return t !== undefined && isReadOnlyTool(t);
}

/** One indexed tool by qualified name (undefined for built-ins and unknown names). */
export function indexedTool(db: SqlDb, qualifiedName: string): IndexedTool | undefined {
  try {
    const r = db.prepare<Row>(`SELECT ${COLS} FROM tool_index WHERE qualified_name = ?`).get(qualifiedName);
    return r ? toTool(r) : undefined;
  } catch {
    return undefined; // tool_index unavailable
  }
}

/**
 * Read-only indexed tools, optionally of one connection and/or with one bare name, whose
 * connection is usable (status ok, app enabled).
 */
export function readOnlyTools(db: SqlDb, o: { connectionId?: string; name?: string } = {}): IndexedTool[] {
  const where: string[] = [];
  const vals: string[] = [];
  if (o.connectionId !== undefined) {
    where.push('t.connection_id = ?');
    vals.push(o.connectionId);
  }
  if (o.name !== undefined) {
    where.push('t.name = ?');
    vals.push(o.name);
  }
  let rows: Row[];
  try {
    rows = db
      .prepare<Row>(
        `SELECT ${T_COLS}
         FROM tool_index t
         LEFT JOIN connections c ON c.id = t.connection_id
         LEFT JOIN apps a ON a.id = t.app_id
         WHERE COALESCE(c.status, 'ok') = 'ok' AND COALESCE(a.enabled, 1) = 1
           ${where.length ? `AND ${where.join(' AND ')}` : ''}
         ORDER BY t.qualified_name`,
      )
      .all(...vals);
  } catch {
    return [];
  }
  return rows.map(toTool).filter(isReadOnlyTool);
}
