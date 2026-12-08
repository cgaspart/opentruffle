/**
 * References from context items to stored attachments. Apps that save a picture (a Telegram
 * photo, a Slack upload) store the bytes through `ConnectionCtx.attachments` and name the stored
 * blob in the context item's `uris` as `attachment:<sha256>`. A link to the box's own attachment
 * route (`…/api/attachments/<sha256>`) counts too. The Map turns such pictures into image items
 * (with the message as their text) and mood boards can collect them.
 */

export const ATTACHMENT_URI_SCHEME = 'attachment:';

const SHA256 = /^[a-f0-9]{64}$/;
const API_PATH = /\/api\/attachments\/([a-f0-9]{64})(?:[/?#]|$)/;

export const isSha256 = (s: string): boolean => SHA256.test(s);

/** The `uris` entry that names a stored attachment. */
export const attachmentUri = (sha256: string): string => `${ATTACHMENT_URI_SCHEME}${sha256}`;

/** Attachment ids (sha256) named by a context item's uris, in order, without repeats. */
export function attachmentRefs(uris: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of uris) {
    const u = raw.trim();
    let id: string | undefined;
    if (u.toLowerCase().startsWith(ATTACHMENT_URI_SCHEME)) {
      const rest = u.slice(ATTACHMENT_URI_SCHEME.length).replace(/^\/\//, '').toLowerCase();
      if (SHA256.test(rest)) id = rest;
    } else {
      id = API_PATH.exec(u)?.[1];
    }
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}
