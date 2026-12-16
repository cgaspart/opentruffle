import { type AttachmentMeta, type ConnectionCtx, Sha256, type ToolResult } from '@opentruffle/shared';
import { z } from 'zod';
import { ConnectorError, formatBytes, result, UserInputError } from './kit.js';
import type { ComposeAttachment, MailAttachment, MailMessage } from './mail.js';

// ---------------------------------------------------------------------------
// Inbound (`download_attachment`) and outbound (`send_email` / `save_draft` / `create_draft`)
// email attachment helpers shared by Gmail and IMAP through `ConnectionCtx.attachments`.
// ---------------------------------------------------------------------------

/** Largest attachment fetched (Gmail's own limit is 25 MB; IMAP servers vary). */
export const MAX_EMAIL_ATTACHMENT_BYTES = 50 * 1024 * 1024;

/** Maximum number of files attached to a single outbound email or draft. */
export const MAX_OUTBOUND_ATTACHMENTS = 20;
/** Maximum raw bytes for any single outbound attachment (20 MiB). */
export const MAX_OUTBOUND_ATTACHMENT_BYTES = 20 * 1024 * 1024;
/** Maximum aggregate raw bytes across all attachments in one outbound message (20 MiB). */
export const MAX_OUTBOUND_TOTAL_BYTES = 20 * 1024 * 1024;
/** Maximum final encoded RFC 5322 MIME message size (28 MiB; leaves headroom after base64 ~1.37x). */
export const MAX_OUTBOUND_MIME_BYTES = 28 * 1024 * 1024;

/** Arguments of `download_attachment`: the message id plus the attachment's name or position. */
export function downloadAttachmentArgs<I extends z.ZodType<string>>(id: I) {
  return z
    .object({
      id,
      filename: z.string().min(1).optional().describe('Attachment file name as listed by read_message'),
      index: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('0-based position in the message attachment list (when names repeat)'),
    })
    .refine((a) => a.filename !== undefined || a.index !== undefined, { message: 'give filename or index' });
}

export const DOWNLOAD_ATTACHMENT_DESCRIPTION =
  'Save one attachment of a message into opentruffle attachments (to read, summarize or forward it). Pick it by file name or by its position in read_message.';

/** The attachment a `download_attachment` call names. */
export function pickAttachment(
  m: MailMessage,
  a: { filename?: string | undefined; index?: number | undefined },
): {
  att: MailAttachment;
  index: number;
} {
  if (!m.attachments.length) throw new UserInputError(`message ${m.id} has no attachments`);
  const index = a.index !== undefined ? a.index : m.attachments.findIndex((x) => x.filename === a.filename);
  const att = m.attachments[index];
  if (!att || (a.filename !== undefined && att.filename !== a.filename)) {
    throw new UserInputError(
      `no attachment ${a.filename ?? `#${a.index}`} in message ${m.id} (it has: ${m.attachments.map((x) => x.filename).join(', ')})`,
    );
  }
  if (att.size > MAX_EMAIL_ATTACHMENT_BYTES) {
    throw new UserInputError(`${att.filename} is too large to download (${att.size} bytes)`);
  }
  return { att, index };
}

/** Store downloaded bytes and describe the stored attachment. */
export async function storeEmailAttachment(
  conn: ConnectionCtx,
  m: MailMessage,
  att: MailAttachment,
  bytes: Uint8Array,
): Promise<ToolResult> {
  if (!conn.attachments) {
    throw new ConnectorError('attachment storage is not available on this box', { status: 501 });
  }
  if (bytes.byteLength > MAX_EMAIL_ATTACHMENT_BYTES) {
    throw new UserInputError(`${att.filename} is too large to download (${bytes.byteLength} bytes)`);
  }
  const from = m.from ? (m.from.name ?? m.from.address) : 'unknown sender';
  const meta = await conn.attachments.put(bytes, {
    mime: att.mimeType || 'application/octet-stream',
    filename: att.filename,
    caption: `Email attachment from ${from}: ${m.subject || '(no subject)'}`,
  });
  return result(`Saved ${att.filename} (${meta.bytes} bytes, ${meta.mime}) as attachment ${meta.id}.`, {
    attachment_id: meta.id,
    filename: att.filename,
    mime: meta.mime,
    bytes: meta.bytes,
    message_id: m.id,
  });
}

// --- outbound attachments -------------------------------------------------------------------

const attachmentIdSchema = Sha256.describe('64-character hex SHA-256 attachment id');

export const OutboundAttachmentRef = z.union([
  attachmentIdSchema,
  z.object({
    attachment_id: attachmentIdSchema,
    filename: z
      .string()
      .min(1)
      .max(255)
      .optional()
      .describe('Optional filename override (defaults to the stored attachment filename)'),
  }),
]);
export type OutboundAttachmentRef = z.infer<typeof OutboundAttachmentRef>;

export const outboundAttachmentsArg = z
  .array(OutboundAttachmentRef)
  .max(MAX_OUTBOUND_ATTACHMENTS)
  .optional()
  .describe(
    'Optional files to attach (at most 20 files, 20 MiB total). Pass attachment_ids (64-char SHA-256) or { attachment_id, filename? } from user uploads, download_attachment, workspace_attach, attachment_create, or ot.attach_file.',
  );

export interface ResolvedOutboundAttachment {
  attachment_id: string;
  filename: string;
  mime: string;
  bytes: number;
}

const MIME_EXTENSIONS: Record<string, string> = {
  'application/pdf': '.pdf',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'text/plain': '.txt',
  'text/html': '.html',
  'text/csv': '.csv',
  'text/markdown': '.md',
  'text/calendar': '.ics',
  'application/json': '.json',
  'application/xml': '.xml',
  'text/xml': '.xml',
  'application/zip': '.zip',
  'application/gzip': '.gz',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/mp4': '.m4a',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'message/rfc822': '.eml',
};

const SAFE_MIME_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;

function sanitizeMimeType(mime: string | null | undefined): string {
  const base = (mime ?? '').split(';')[0]!.trim().toLowerCase();
  return SAFE_MIME_RE.test(base) ? base : 'application/octet-stream';
}

function extForMime(mime?: string): string {
  return MIME_EXTENSIONS[sanitizeMimeType(mime)] ?? '.bin';
}

function stripControlChars(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0x20 && c !== 0x7f) out += s[i];
  }
  return out;
}

/**
 * Normalize an attachment filename for RFC 5322 / RFC 2231 headers: strips directory components
 * (`/` and `\`), strips ASCII control characters (`\x00-\x1f`, `\x7f`), trims whitespace, and
 * falls back to `attachment-<index + 1><ext>` for empty or dots-only names.
 */
export function sanitizeAttachmentFilename(name: string | null | undefined, index: number, mime?: string): string {
  const leaf = stripControlChars(name ?? '')
    .split(/[/\\]/)
    .pop()
    ?.trim();
  if (!leaf || /^[.\s]+$/.test(leaf)) {
    return `attachment-${index + 1}${extForMime(mime)}`;
  }
  if (leaf.length <= 255) return leaf;
  const dot = leaf.lastIndexOf('.');
  const ext = dot > 0 && leaf.length - dot <= 16 ? leaf.slice(dot) : '';
  return `${leaf.slice(0, 255 - ext.length)}${ext}`;
}

function deduplicateFilename(filename: string, used: Set<string>): string {
  const key = filename.toLowerCase();
  if (!used.has(key)) {
    used.add(key);
    return filename;
  }
  const dot = filename.lastIndexOf('.');
  const hasExt = dot > 0 && dot < filename.length - 1;
  const stem = hasExt ? filename.slice(0, dot) : filename;
  const ext = hasExt ? filename.slice(dot) : '';
  for (let n = 2; ; n++) {
    const suffix = ` (${n})`;
    const maxStem = Math.max(1, 255 - suffix.length - ext.length);
    const candidate = `${stem.slice(0, maxStem)}${suffix}${ext}`;
    const ck = candidate.toLowerCase();
    if (!used.has(ck)) {
      used.add(ck);
      return candidate;
    }
  }
}

/**
 * Resolve outbound attachment references from the box's attachment store.
 *
 * Performs a metadata-only preflight pass before reading any bytes into RAM so oversized single
 * files or aggregates fail fast without loading blobs.
 */
export function resolveOutboundAttachments(
  conn: ConnectionCtx,
  specs?: readonly OutboundAttachmentRef[],
): {
  attachments: ComposeAttachment[];
  summary: ResolvedOutboundAttachment[];
} {
  if (!specs || specs.length === 0) return { attachments: [], summary: [] };
  if (specs.length > MAX_OUTBOUND_ATTACHMENTS) {
    throw new UserInputError(`too many attachments (${specs.length}; maximum is ${MAX_OUTBOUND_ATTACHMENTS})`);
  }
  if (!conn.attachments) {
    throw new ConnectorError('attachment storage is not available on this box', { status: 501 });
  }

  const normalized = specs.map((s) =>
    typeof s === 'string'
      ? { attachment_id: s, filename: undefined }
      : { attachment_id: s.attachment_id, filename: s.filename },
  );

  // Pass 1: metadata preflight BEFORE reading any bytes into RAM.
  const metas: AttachmentMeta[] = [];
  let plannedTotal = 0;
  for (const { attachment_id } of normalized) {
    const meta = conn.attachments.get(attachment_id);
    if (!meta) {
      throw new UserInputError(`attachment ${attachment_id} not found`);
    }
    if (meta.bytes > MAX_OUTBOUND_ATTACHMENT_BYTES) {
      throw new UserInputError(
        `attachment ${meta.filename ?? attachment_id} is too large (${formatBytes(meta.bytes)}; maximum per file is ${formatBytes(MAX_OUTBOUND_ATTACHMENT_BYTES)})`,
      );
    }
    plannedTotal += meta.bytes;
    if (plannedTotal > MAX_OUTBOUND_TOTAL_BYTES) {
      throw new UserInputError(
        `total attachment size exceeds the ${formatBytes(MAX_OUTBOUND_TOTAL_BYTES)} limit (${formatBytes(plannedTotal)} across ${normalized.length} file(s))`,
      );
    }
    metas.push(meta);
  }

  // Pass 2: read bytes, re-verify actual lengths against caps, and sanitize filenames.
  const attachments: ComposeAttachment[] = [];
  const summary: ResolvedOutboundAttachment[] = [];
  const usedNames = new Set<string>();
  let actualTotal = 0;
  for (let i = 0; i < normalized.length; i++) {
    const { attachment_id, filename: overrideName } = normalized[i]!;
    const meta = metas[i]!;
    let bytes: Uint8Array | null;
    try {
      bytes = conn.attachments.read(attachment_id, { maxBytes: MAX_OUTBOUND_ATTACHMENT_BYTES });
    } catch (err) {
      throw new UserInputError(
        `attachment ${meta.filename ?? attachment_id} could not be read: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (bytes === null) {
      throw new ConnectorError(
        `attachment ${meta.filename ?? attachment_id} (${attachment_id}) is missing from storage`,
        {
          status: 404,
        },
      );
    }
    if (bytes.byteLength > MAX_OUTBOUND_ATTACHMENT_BYTES) {
      throw new UserInputError(
        `attachment ${meta.filename ?? attachment_id} is too large (${formatBytes(bytes.byteLength)}; maximum per file is ${formatBytes(MAX_OUTBOUND_ATTACHMENT_BYTES)})`,
      );
    }
    actualTotal += bytes.byteLength;
    if (actualTotal > MAX_OUTBOUND_TOTAL_BYTES) {
      throw new UserInputError(
        `total attachment size exceeds the ${formatBytes(MAX_OUTBOUND_TOTAL_BYTES)} limit (${formatBytes(actualTotal)})`,
      );
    }
    const mime = sanitizeMimeType(meta.mime);
    const filename = deduplicateFilename(sanitizeAttachmentFilename(overrideName ?? meta.filename, i, mime), usedNames);
    const content = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    attachments.push({ filename, content, contentType: mime });
    summary.push({ attachment_id, filename, mime, bytes: bytes.byteLength });
  }

  return { attachments, summary };
}

/** Reject final encoded MIME messages over MAX_OUTBOUND_MIME_BYTES before sending or appending. */
export function assertOutboundMimeSize(raw: Buffer): void {
  if (raw.byteLength > MAX_OUTBOUND_MIME_BYTES) {
    throw new ConnectorError(
      `encoded email exceeds the ${formatBytes(MAX_OUTBOUND_MIME_BYTES)} size limit (${formatBytes(raw.byteLength)})`,
      { code: 'message_too_large' },
    );
  }
}

/** Human-readable attachment clause for send_email / save_draft / create_draft tool output. */
export function formatOutboundAttachments(summary: readonly ResolvedOutboundAttachment[]): string {
  if (!summary.length) return '';
  return ` with ${summary.length} attachment(s): ${summary.map((a) => a.filename).join(', ')}`;
}
