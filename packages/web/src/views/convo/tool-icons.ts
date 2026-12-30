/**
 * Which icon a tool call shows in the Convo trace (A10, pure and unit-tested). App tools carry the
 * icon discovery stored for them (`GET /api/tools/icons`: a manifest `phosphor_icon` name or a
 * safe MCP icon URL), looked up by the qualified name (`app_call`'s `tool` argument) or by the
 * inlined function name the engine called. Built-in tools map to a fixed Phosphor name.
 */

export type ToolIconSpec =
  /** A Phosphor icon by name (rendered through the curated set in ToolIcon.tsx). */
  | { kind: 'phosphor'; name: string }
  /** An image URL from an MCP server's tool `icons` (https or data:image only). */
  | { kind: 'image'; src: string };

/** Built-in tool name (or `prefix*`) → Phosphor icon name. First match wins. */
const BUILTIN: [string, string][] = [
  ['web_search', 'MagnifyingGlass'],
  ['web_fetch', 'Globe'],
  ['browser_screenshot', 'Camera'],
  ['browser_*', 'Browser'],
  ['tools_find', 'MagnifyingGlass'],
  ['app_search', 'MagnifyingGlass'],
  ['app_*', 'PlugsConnected'],
  ['connection_status', 'PlugsConnected'],
  ['tool_create', 'Code'],
  ['tool_run', 'Code'],
  ['skill_read', 'BookOpen'],
  ['history_*', 'ClockCounterClockwise'],
  ['memory_*', 'Brain'],
  ['profile_set', 'UserCircle'],
  ['insight_*', 'Lightbulb'],
  ['reminder_create', 'Bell'],
  ['notify_user', 'Bell'],
  ['schedule_*', 'CalendarDots'],
  ['home_card_*', 'Cards'],
  ['context_message', 'ChatCircleText'],
  ['threads_list', 'ChatCircleText'],
  ['attachment_read', 'FileText'],
  ['attachment_create', 'FileText'],
  ['doc_extract', 'FileText'],
  ['workspace_list', 'FolderOpen'],
  ['workspace_read', 'FileText'],
  ['workspace_write', 'Notebook'],
  ['workspace_delete', 'Archive'],
  ['workspace_import', 'Folder'],
  ['workspace_attach', 'FileText'],
  ['map_query', 'Graph'],
  ['project_create', 'Folder'],
  ['ambient_set', 'Lightbulb'],
  ['ask_frontier', 'Sparkle'],
  ['server_task_*', 'Cpu'],
];

export function builtinToolIcon(name: string): string | null {
  for (const [pat, icon] of BUILTIN) {
    if (pat.endsWith('*') ? name.startsWith(pat.slice(0, -1)) : name === pat) return icon;
  }
  return null;
}

/** The name to look the call up by: `app_call`'s target tool, else the called name. */
export function toolCallKey(name: string, args: unknown): string {
  if (name === 'app_call' && args && typeof args === 'object') {
    const t = (args as { tool?: unknown }).tool;
    if (typeof t === 'string' && t.trim()) return t.trim();
  }
  return name;
}

/** An icon string from the box: a Phosphor name, or an image URL safe to load. */
export function parseIcon(icon: string | null | undefined): ToolIconSpec | null {
  const s = icon?.trim();
  if (!s) return null;
  if (/^[A-Z][A-Za-z0-9]{1,48}$/.test(s)) return { kind: 'phosphor', name: s };
  if (/^https:\/\/[^\s"'<>]+$/i.test(s) || /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/i.test(s)) {
    return { kind: 'image', src: s };
  }
  return null;
}

/**
 * The browser sign-in link a tool result carries (`browser_open` returns `login_url`, A16): the
 * box's own `/api/browser/vnc?…` page, relative or absolute on this origin (the public URL). Any
 * other link is ignored, so a steered result cannot plant an outside link here. Returns a path.
 */
export function signInLinkOf(result: unknown, origin?: string): string | null {
  if (!result || typeof result !== 'object') return null;
  const raw = (result as { login_url?: unknown }).login_url;
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (/^\/api\/browser\/vnc\?[^\s"'<>\\]*$/.test(s)) return s;
  if (!origin) return null;
  try {
    const u = new URL(s);
    if (u.origin === new URL(origin).origin && u.pathname === '/api/browser/vnc') return `${u.pathname}${u.search}`;
  } catch {
    // not a URL
  }
  return null;
}

/** The icon of one call: the indexed app tool's, else a built-in's, else null (generic). */
export function toolIconFor(
  name: string,
  args: unknown,
  icons: Readonly<Record<string, string>> | undefined,
): ToolIconSpec | null {
  const key = toolCallKey(name, args);
  const indexed = parseIcon(icons?.[key] ?? icons?.[name]);
  if (indexed) return indexed;
  const builtin = builtinToolIcon(key) ?? builtinToolIcon(name);
  return builtin ? { kind: 'phosphor', name: builtin } : null;
}
