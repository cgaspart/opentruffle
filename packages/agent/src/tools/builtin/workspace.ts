import { API_PREFIX, BUILTIN_TOOL_ARGS, THREAD_IDS, type Tool, type WorkspacePort } from '@opentruffle/shared';
import { jsonSchemaOf } from '../../dynamic-tools.js';
import { errorMessage } from '../../util.js';

/** Max UTF-8 characters returned in one `workspace_read` call (64 KiB). */
export const WORKSPACE_READ_MAX_CHARS = 64 * 1024;
/** Max file bytes inspected inline by `workspace_read` before directing the model to Python/sandbox. */
export const WORKSPACE_READ_MAX_FILE_BYTES = 8 * 1024 * 1024;

const BASE64_RE = /^[A-Za-z0-9+/=\s]*$/;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

function looksBinary(bytes: Uint8Array): boolean {
  const sampleLen = Math.min(bytes.byteLength, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (bytes[i] === 0) return true;
  }
  try {
    utf8Decoder.decode(bytes);
    return false;
  } catch {
    return true;
  }
}

function normalizeDisplayPath(p: string): string {
  let s = p.replace(/\\/g, '/').replace(/\/+/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  return s.replace(/\/+$/, '');
}

const PRIVATE_REFUSAL = {
  content: 'Private chats cannot access the persistent workspace.',
  isError: true,
} as const;

/** Built-in persistent workspace tools (`workspace_list`, `workspace_read`, `workspace_write`, `workspace_delete`, `workspace_import`, `workspace_attach`). */
export function workspaceTools(workspace: WorkspacePort): Tool[] {
  return [
    {
      name: 'workspace_list',
      description: 'List files in the persistent shared workspace (/workspace in sandbox tools).',
      inputSchema: jsonSchemaOf(BUILTIN_TOOL_ARGS.workspace_list),
      annotations: { readOnlyHint: true },
      execute: async (args, ctx) => {
        if (ctx.threadId === THREAD_IDS.private) return PRIVATE_REFUSAL;
        const a = BUILTIN_TOOL_ARGS.workspace_list.parse(args);
        try {
          const entries = workspace.list(a.path, {
            ...(a.recursive !== undefined ? { recursive: a.recursive } : {}),
          });
          const label = a.path ? normalizeDisplayPath(a.path) : '.';
          if (entries.length === 0) {
            return {
              content: `Workspace directory "${label}" is empty.`,
              data: { path: a.path ?? '', entries: [] },
            };
          }
          const lines = entries.map((e) =>
            e.kind === 'dir' ? `dir   ${e.path}/` : `file  ${e.path} (${e.bytes} bytes)`,
          );
          return {
            content: `Workspace "${label}" (${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}):\n${lines.join('\n')}`,
            data: { path: a.path ?? '', entries },
          };
        } catch (err) {
          return { content: `Failed to list workspace: ${errorMessage(err)}`, isError: true };
        }
      },
    },
    {
      name: 'workspace_read',
      description:
        'Read a UTF-8 text file in the workspace (offset/limit, max 64 KiB); returns metadata for binary files.',
      inputSchema: jsonSchemaOf(BUILTIN_TOOL_ARGS.workspace_read),
      annotations: { readOnlyHint: true },
      execute: async (args, ctx) => {
        if (ctx.threadId === THREAD_IDS.private) return PRIVATE_REFUSAL;
        const a = BUILTIN_TOOL_ARGS.workspace_read.parse(args);
        const rel = normalizeDisplayPath(a.path);
        try {
          const bytes = workspace.readBytes(a.path, { maxBytes: WORKSPACE_READ_MAX_FILE_BYTES });
          if (looksBinary(bytes)) {
            return {
              content: `"${rel}" is a binary file (${bytes.byteLength} bytes). Inspect or process it with a Python sandbox tool at /workspace/${rel}, or share it with the user via workspace_attach.`,
              data: {
                path: rel,
                workspace_path: `/workspace/${rel}`,
                bytes: bytes.byteLength,
                binary: true,
              },
            };
          }
          const text = utf8Decoder.decode(bytes);
          const offset = a.offset ?? 0;
          const limit = Math.min(a.limit ?? WORKSPACE_READ_MAX_CHARS, WORKSPACE_READ_MAX_CHARS);
          const slice = text.slice(offset, offset + limit);
          const end = offset + slice.length;
          const truncated = end < text.length;
          return {
            content: `${slice}${truncated ? `\n… (truncated at ${end} of ${text.length} chars; pass offset=${end} to read more)` : ''}`,
            data: {
              path: rel,
              workspace_path: `/workspace/${rel}`,
              bytes: bytes.byteLength,
              total_chars: text.length,
              offset,
              returned_chars: slice.length,
              truncated,
            },
          };
        } catch (err) {
          const msg = errorMessage(err);
          if (msg.includes('exceeding the') || msg.includes('exceeds the')) {
            return {
              content: `"${rel}" is too large for inline reading (${msg}). Inspect or process it with a Python sandbox tool at /workspace/${rel}, or share it via workspace_attach.`,
              isError: true,
            };
          }
          return { content: `Failed to read "${rel}": ${msg}`, isError: true };
        }
      },
    },
    {
      name: 'workspace_write',
      description: 'Write a UTF-8 or base64 file in the workspace (/workspace/<path> in sandbox tools).',
      inputSchema: jsonSchemaOf(BUILTIN_TOOL_ARGS.workspace_write),
      annotations: { readOnlyHint: false, destructiveHint: false },
      execute: async (args, ctx) => {
        if (ctx.threadId === THREAD_IDS.private) return PRIVATE_REFUSAL;
        const a = BUILTIN_TOOL_ARGS.workspace_write.parse(args);
        if (a.encoding === 'base64' && !BASE64_RE.test(a.content)) {
          return { content: 'content is not valid base64.', isError: true };
        }
        const bytes = Buffer.from(a.content, a.encoding === 'base64' ? 'base64' : 'utf8');
        try {
          const entry = workspace.writeBytes(a.path, bytes);
          return {
            content: `Wrote "${entry.path}" (${entry.bytes} bytes, sandbox path: /workspace/${entry.path}).`,
            data: {
              path: entry.path,
              workspace_path: `/workspace/${entry.path}`,
              bytes: entry.bytes,
              mtime: entry.mtime,
            },
          };
        } catch (err) {
          return { content: `Failed to write "${a.path}": ${errorMessage(err)}`, isError: true };
        }
      },
    },
    {
      name: 'workspace_delete',
      description: 'Delete a workspace file or directory (recursive: true for non-empty directories).',
      inputSchema: jsonSchemaOf(BUILTIN_TOOL_ARGS.workspace_delete),
      annotations: { readOnlyHint: false, destructiveHint: true },
      execute: async (args, ctx) => {
        if (ctx.threadId === THREAD_IDS.private) return PRIVATE_REFUSAL;
        const a = BUILTIN_TOOL_ARGS.workspace_delete.parse(args);
        try {
          const removed = workspace.remove(a.path, {
            ...(a.recursive !== undefined ? { recursive: a.recursive } : {}),
          });
          if (!removed) {
            return {
              content: `"${a.path}" did not exist in the workspace.`,
              data: { path: a.path, removed: false },
            };
          }
          return {
            content: `Deleted "${a.path}" from the workspace.`,
            data: { path: a.path, removed: true },
          };
        } catch (err) {
          return { content: `Failed to delete "${a.path}": ${errorMessage(err)}`, isError: true };
        }
      },
    },
    {
      name: 'workspace_import',
      description: 'Copy an attachment by id into the workspace for tools or sandbox code (/workspace/<path>).',
      inputSchema: jsonSchemaOf(BUILTIN_TOOL_ARGS.workspace_import),
      annotations: { readOnlyHint: false, destructiveHint: false },
      execute: async (args, ctx) => {
        if (ctx.threadId === THREAD_IDS.private) return PRIVATE_REFUSAL;
        const a = BUILTIN_TOOL_ARGS.workspace_import.parse(args);
        try {
          const { entry, meta } = workspace.stageAttachment(a.attachment_id, a.path);
          return {
            content: `Imported attachment ${meta.id} ("${meta.filename ?? entry.path}", ${meta.mime}, ${entry.bytes} bytes) to "${entry.path}" (sandbox path: /workspace/${entry.path}).`,
            data: {
              id: meta.id,
              path: entry.path,
              workspace_path: `/workspace/${entry.path}`,
              bytes: entry.bytes,
              filename: meta.filename,
              mime: meta.mime,
            },
          };
        } catch (err) {
          return { content: `Failed to import attachment ${a.attachment_id}: ${errorMessage(err)}`, isError: true };
        }
      },
    },
    {
      name: 'workspace_attach',
      description: 'Attach a workspace file to your reply (up to 64 MiB) and return its attachment_id.',
      inputSchema: jsonSchemaOf(BUILTIN_TOOL_ARGS.workspace_attach),
      annotations: { readOnlyHint: false, destructiveHint: false },
      execute: async (args, ctx) => {
        if (ctx.threadId === THREAD_IDS.private) return PRIVATE_REFUSAL;
        const a = BUILTIN_TOOL_ARGS.workspace_attach.parse(args);
        try {
          const meta = await workspace.exportAttachment(a.path, {
            ...(a.filename ? { filename: a.filename } : {}),
            ...(a.mime ? { mime: a.mime } : {}),
            ...(a.caption ? { caption: a.caption } : {}),
          });
          const url = `${API_PREFIX}/attachments/${meta.id}`;
          return {
            content: `Attached "${meta.filename ?? a.path}" (${meta.mime}, ${meta.bytes} bytes, attachment_id: ${meta.id}). It will be attached to your reply (link: ${url}).`,
            data: {
              id: meta.id,
              filename: meta.filename,
              mime: meta.mime,
              bytes: meta.bytes,
              url,
            },
            attachment_ids: [meta.id],
          };
        } catch (err) {
          return { content: `Failed to attach "${a.path}": ${errorMessage(err)}`, isError: true };
        }
      },
    },
  ];
}
