import type { ConnectionCtx, ToolResult } from '@opentruffle/shared';
import { z } from 'zod';
import { ConnectorError, result, UserInputError } from './kit.js';
import type { MailAttachment, MailMessage } from './mail.js';

// ---------------------------------------------------------------------------
// `download_attachment` (Gmail and IMAP): an email attachment's bytes into the box's attachment
// store through `ConnectionCtx.attachments` (shared AttachmentWriter), so the agent can open,
// read or forward it like any upload. Read-only on the mailbox.
// ---------------------------------------------------------------------------

/** Largest attachment fetched (Gmail's own limit is 25 MB; IMAP servers vary). */
export const MAX_EMAIL_ATTACHMENT_BYTES = 50 * 1024 * 1024;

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
