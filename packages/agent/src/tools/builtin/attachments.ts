import { API_PREFIX, BUILTIN_TOOL_ARGS, THREAD_IDS, type Tool } from '@opentruffle/shared';
import type { AttachmentStore } from '../../attachments.js';
import { isDocxMime, isPdfMime, isTextMime, MAX_ATTACHMENT_BYTES } from '../../attachments.js';
import { jsonSchemaOf } from '../../dynamic-tools.js';
import { errorMessage, truncate } from '../../util.js';

/** Characters attachment_read returns. */
export const READ_CHARS = 20_000;
/** Characters doc_extract returns. */
export const EXTRACT_CHARS = 60_000;

const BASE64_RE = /^[A-Za-z0-9+/=\s]*$/;

function safeFilename(raw: string): string {
  const leaf = raw.replace(/\\/g, '/').split('/').pop() ?? '';
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ASCII control chars from filenames
  return leaf.replace(/[\x00-\x1f\x7f]/g, '').trim();
}

/** `attachment_read`, `attachment_create` and `doc_extract` (§4.2; PDF via pdf.js, DOCX via mammoth). */
export function attachmentTools(store: AttachmentStore): Tool[] {
  return [
    {
      name: 'attachment_read',
      description:
        'Read an attachment the user sent: its metadata and the text extracted from it (PDF, DOCX, text files). For long documents use doc_extract with a page range.',
      inputSchema: jsonSchemaOf(BUILTIN_TOOL_ARGS.attachment_read),
      annotations: { readOnlyHint: true },
      execute: async (args) => {
        const a = BUILTIN_TOOL_ARGS.attachment_read.parse(args);
        const meta = store.get(a.id);
        if (!meta) return { content: `Attachment ${a.id} not found.`, isError: true };
        const head = `${meta.filename ?? '(unnamed)'} — ${meta.mime}, ${meta.bytes} bytes`;
        const citation = {
          owner_type: 'attachment',
          owner_id: meta.id,
          ...(meta.filename ? { title: meta.filename } : {}),
        };
        const ex = store.extractedText(meta.id);
        if (ex) {
          const long = ex.text.length > READ_CHARS || ex.truncated;
          return {
            content: `${head}${ex.pages ? `, ${ex.pages} pages` : ''}\n\n${truncate(ex.text, READ_CHARS)}${long ? '\n(Use doc_extract with pages to read the rest.)' : ''}`,
            data: { id: meta.id, mime: meta.mime, pages: ex.pages },
            citations: [citation],
          };
        }
        if (meta.mime.startsWith('image/')) {
          return {
            content: `${head}. Image attachment${meta.caption ? `: ${meta.caption}` : ' (no caption yet). The image itself is part of the user message it was sent with.'}`,
            data: { id: meta.id, mime: meta.mime },
            citations: [citation],
          };
        }
        return {
          content: `${head}. No text could be extracted from this file type.`,
          data: { id: meta.id, mime: meta.mime },
        };
      },
    },
    {
      name: 'attachment_create',
      description:
        'Save a file (text, Markdown, CSV, JSON, HTML, SVG, or base64-encoded binary such as PDF or PNG) as a chat attachment and attach it to your reply so the user can download or view it directly in chat. For binary files generated in a self-authored Python tool, use `ot.attach(data, filename, mime?)` inside the tool instead.',
      inputSchema: jsonSchemaOf(BUILTIN_TOOL_ARGS.attachment_create),
      annotations: { readOnlyHint: false, destructiveHint: false },
      execute: async (args, ctx) => {
        if (ctx.threadId === THREAD_IDS.private) {
          return { content: 'Private chats cannot store attachments.', isError: true };
        }
        const a = BUILTIN_TOOL_ARGS.attachment_create.parse(args);
        const filename = safeFilename(a.filename);
        if (!filename) return { content: 'filename must be a valid file name.', isError: true };
        if (a.encoding === 'base64' && !BASE64_RE.test(a.content)) {
          return { content: 'content is not valid base64.', isError: true };
        }
        const bytes = Buffer.from(a.content, a.encoding === 'base64' ? 'base64' : 'utf8');
        if (bytes.byteLength === 0) return { content: 'content cannot be empty.', isError: true };
        if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
          return {
            content: `Attachment is too large (${bytes.byteLength} bytes, limit ${MAX_ATTACHMENT_BYTES} bytes).`,
            isError: true,
          };
        }
        try {
          const meta = await store.put(bytes, {
            filename,
            ...(a.mime ? { mime: a.mime } : {}),
            ...(a.caption ? { caption: a.caption } : {}),
          });
          const url = `${API_PREFIX}/attachments/${meta.id}`;
          return {
            content: `Saved attachment "${meta.filename ?? filename}" (${meta.mime}, ${meta.bytes} bytes, id: ${meta.id}). It will be attached to your reply (link: ${url}).`,
            data: { id: meta.id, filename: meta.filename, mime: meta.mime, bytes: meta.bytes, url },
            attachment_ids: [meta.id],
          };
        } catch (err) {
          return { content: `Failed to save attachment: ${errorMessage(err)}`, isError: true };
        }
      },
    },
    {
      name: 'doc_extract',
      description: 'Extract the text of a PDF, DOCX or text attachment, optionally only some pages of a PDF ("1-3,5").',
      inputSchema: jsonSchemaOf(BUILTIN_TOOL_ARGS.doc_extract),
      annotations: { readOnlyHint: true },
      execute: async (args) => {
        const a = BUILTIN_TOOL_ARGS.doc_extract.parse(args);
        const meta = store.get(a.id);
        if (!meta) return { content: `Attachment ${a.id} not found.`, isError: true };
        if (!isPdfMime(meta.mime) && !isDocxMime(meta.mime) && !isTextMime(meta.mime)) {
          return { content: `Cannot extract text from ${meta.mime}.`, isError: true };
        }
        try {
          const { text, pages } = await store.extract(meta.id, a.pages);
          return {
            content: `${meta.filename ?? meta.id}${pages ? ` (${pages} pages${a.pages ? `, pages ${a.pages}` : ''})` : ''}:\n\n${truncate(text, EXTRACT_CHARS)}`,
            data: { id: meta.id, pages },
            citations: [
              { owner_type: 'attachment', owner_id: meta.id, ...(meta.filename ? { title: meta.filename } : {}) },
            ],
          };
        } catch (err) {
          return { content: `Extraction failed: ${errorMessage(err)}`, isError: true };
        }
      },
    },
  ];
}
