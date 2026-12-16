import { BUILTIN_TOOL_ARGS, type JSONSchema, type Tool, type ToolProvider, type ToolResult } from '@opentruffle/shared';
import { z } from 'zod';
import type { SkillLibrary } from './skills.js';
import { SKILL_LIMITS } from './skills.js';

// ---------------------------------------------------------------------------
// `tool_create`, `tool_run` and `skill_read` (§4.2, provider 'sandbox'). The same three tools for
// every thread kind, with fixed descriptions, so the toolset (and the prompt-prefix cache) never
// changes when tools or skills are added.
// ---------------------------------------------------------------------------

const jsonSchemaOf = (s: z.ZodType): JSONSchema => {
  const { $schema: _drop, ...rest } = z.toJSONSchema(s, { io: 'input', unrepresentable: 'any' }) as Record<
    string,
    unknown
  >;
  return rest;
};

/** What the tools need from the sandbox module. */
export interface SandboxToolsHost {
  create(
    def: { name: string; description: string; schema: unknown; code: string },
    ctx: Parameters<Tool['execute']>[1],
  ): Promise<ToolResult>;
  run(name: string, args: unknown, ctx: Parameters<Tool['execute']>[1]): Promise<ToolResult>;
  skills: SkillLibrary;
}

const TOOL_CREATE_DESCRIPTION = [
  "Write (or replace) a reusable Python tool that runs in an isolated sandbox. Needs the user's approval.",
  'code must define `def run(args, ot):` returning a JSON-serialisable value; `args` is validated against `schema` (a JSON Schema object).',
  'Inside, compose existing tools instead of using credentials: `ot.call_tool(name, args)` calls any tool or app tool',
  '(e.g. "gmail.work.search") through the permission gate and returns a result with `.content` and `.json()`;',
  'it raises ot.ToolError on failure and ot.ApprovalRequired when the user must approve.',
  'Files persist across runs in the shared workspace (`os.getcwd()` / `ot.workspace()`, mounted at `/workspace`; `/tmp` and `/scratch` are ephemeral).',
  'Use `ot.get_attachment(attachment_id, dest=None)` to copy a user-uploaded or email attachment into the workspace and return its `{path, rel_path, filename, mime, bytes}`.',
  'Use `ot.attach_file(path, filename?, mime?, caption?)` (streams workspace files up to 64 MiB with no base64 overhead) or `ot.attach(data, filename, mime?, caption?)` to save a generated file as a chat attachment on your reply.',
  'Also: `ot.notify(title, body, urgency)`, `ot.submit_context(content, uris, priority)`, `ot.kv.get(key)` / `ot.kv.set(key, value)`,',
  '`ot.progress(msg)`. Network access is available (not in air-gap mode); 60 s, 1 GB limit.',
  'To use it as a schedule gate return {"wake": bool, "context": "..."}.',
].join(' ');

export function sandboxTools(host: SandboxToolsHost): Tool[] {
  return [
    {
      name: 'tool_create',
      description: TOOL_CREATE_DESCRIPTION,
      inputSchema: jsonSchemaOf(BUILTIN_TOOL_ARGS.tool_create),
      // §4.2: always requires approval (enforced by the gate through ALWAYS_APPROVE_TOOLS).
      annotations: { readOnlyHint: false, destructiveHint: false },
      async execute(args, ctx) {
        const p = BUILTIN_TOOL_ARGS.tool_create.safeParse(args);
        if (!p.success) return { content: `Invalid arguments: ${z.prettifyError(p.error)}`, isError: true };
        return host.create(p.data, ctx);
      },
    },
    {
      name: 'tool_run',
      description:
        'Run a self-authored tool (found with tools_find) by name with its arguments. Calls it makes to other tools go through the permission gate.',
      inputSchema: jsonSchemaOf(BUILTIN_TOOL_ARGS.tool_run),
      // The tool's own side effects go through ot.call_tool, which is gated call by call.
      annotations: { readOnlyHint: false, destructiveHint: false },
      async execute(args, ctx) {
        const p = BUILTIN_TOOL_ARGS.tool_run.safeParse(args);
        if (!p.success) return { content: `Invalid arguments: ${z.prettifyError(p.error)}`, isError: true };
        return host.run(p.data.name, p.data.args, ctx);
      },
    },
    {
      name: 'skill_read',
      description:
        'Read a skill: step-by-step instructions for a site or task (e.g. a browser flow for ordering from a shop). Pass "list" to see the available skills; "<skill>/<file>" reads another file in the skill.',
      inputSchema: jsonSchemaOf(BUILTIN_TOOL_ARGS.skill_read),
      annotations: { readOnlyHint: true },
      async execute(args) {
        const p = BUILTIN_TOOL_ARGS.skill_read.safeParse(args);
        if (!p.success) return { content: `Invalid arguments: ${z.prettifyError(p.error)}`, isError: true };
        return readSkill(host.skills, p.data.name);
      },
    },
  ];
}

/** Characters of a skill's description shown in the list. */
const LISTED_DESCRIPTION_CHARS = 300;

/**
 * A description as one short line. It is written by whoever wrote the skill (an installed app,
 * too), so it must not crowd the other skills out of the list or add lines that read like more
 * skills.
 */
function listedDescription(description: string): string {
  const line = description.replace(/\s+/g, ' ').trim();
  return line.length > LISTED_DESCRIPTION_CHARS ? `${line.slice(0, LISTED_DESCRIPTION_CHARS)}…` : line;
}

function listing(skills: SkillLibrary, lead: string): ToolResult {
  const all = skills.list();
  if (all.length === 0) return { content: `${lead}No skills are installed.`, data: { skills: [] } };
  const shown = all.slice(0, SKILL_LIMITS.maxListed);
  const lines = shown.map((s) => `- ${s.name}: ${listedDescription(s.description) || '(no description)'}`);
  if (all.length > shown.length) lines.push(`… and ${all.length - shown.length} more`);
  return {
    content: `${lead}Available skills:\n${lines.join('\n')}`,
    data: { skills: shown.map((s) => ({ name: s.name, description: s.description, source: s.source })) },
  };
}

export function readSkill(skills: SkillLibrary, name: string): ToolResult {
  const n = name.trim();
  if (!n || n.toLowerCase() === 'list' || n === '*') return listing(skills, '');
  const r = skills.read(n);
  if (!r) return { ...listing(skills, `No skill or skill file named "${n}". `), isError: true };
  const others = r.files.filter((f) => f !== r.file);
  const header = `Skill ${r.skill.name}${r.file === 'SKILL.md' ? '' : ` — ${r.file}`}`;
  const more = others.length
    ? `\n\nOther files in this skill (read with skill_read("${r.skill.name}/<file>")): ${others.join(', ')}`
    : '';
  return {
    content: `${header}\n\n${r.text}${r.truncated ? '\n\n(truncated)' : ''}${more}`,
    data: { name: r.skill.name, file: r.file, source: r.skill.source, files: r.files },
  };
}

export function sandboxToolProvider(host: SandboxToolsHost): ToolProvider {
  const list = sandboxTools(host);
  return { id: 'sandbox', tools: () => list };
}
