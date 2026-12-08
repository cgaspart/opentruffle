import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { NonRetryableError } from '@opentruffle/kernel';
import { DATA_SUBDIRS, type JobCtx } from '@opentruffle/shared';
import { z } from 'zod';
import type { MemoryContext } from './context.js';
import type { Indexer } from './indexer.js';
import { WORKER_SLOT } from './llm.js';
import { truncate } from './util.js';

/**
 * Image captions (§4.6 Indexing): the core model with vision (slot 3, low priority) captions
 * an image attachment; the caption is stored on `attachments.caption` and indexed as a
 * `caption` owner so recall and the Map can find images by content.
 */

export const CaptionJobPayload = z.object({ attachment_id: z.string().regex(/^[a-f0-9]{64}$/) });
export type CaptionJobPayload = z.infer<typeof CaptionJobPayload>;

/** Images larger than this are not sent to the model (the PWA uploads thumbnails alongside). */
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

/** Content-addressed blob path (§2.3): `blobs/sha256/ab/cd/<hash>`. */
export function blobPath(dataDir: string, sha256: string): string {
  return join(dataDir, DATA_SUBDIRS.blobs, sha256.slice(0, 2), sha256.slice(2, 4), sha256);
}

export interface Captioner {
  job(payload: unknown, jctx: JobCtx): Promise<{ caption: string | null }>;
  caption(attachmentId: string, signal?: AbortSignal): Promise<string | null>;
}

export function createCaptioner(
  ctx: MemoryContext,
  indexer: Indexer,
  readBlob: (sha256: string) => Promise<Buffer> = (sha) => readFile(blobPath(ctx.config.data_dir, sha)),
): Captioner {
  const api: Captioner = {
    async caption(attachmentId, signal) {
      const row = ctx.db
        .prepare<{
          id: string;
          mime: string;
          bytes: number;
          filename: string | null;
          caption: string | null;
          created_at: number;
          thumb_id: string | null;
        }>('SELECT id, mime, bytes, filename, caption, created_at, thumb_id FROM attachments WHERE id = ?')
        .get(attachmentId);
      if (!row) throw new NonRetryableError(`attachment ${attachmentId} not found`);
      if (!row.mime.startsWith('image/')) return null;
      if (row.caption) {
        indexer.index({ type: 'caption', id: row.id }, row.caption, row.created_at);
        return row.caption;
      }
      // Prefer the thumbnail for large originals.
      const source = row.bytes > MAX_IMAGE_BYTES && row.thumb_id ? row.thumb_id : row.id;
      const bytes = await readBlob(source);
      if (bytes.length > MAX_IMAGE_BYTES) throw new NonRetryableError(`image ${source} too large to caption`);
      const mime = source === row.id ? row.mime : 'image/jpeg';
      const res = await ctx.chat.complete(
        {
          messages: [
            { role: 'system', content: ctx.prompts.caption },
            {
              role: 'user',
              content: [
                { type: 'text', text: row.filename ? `File name: ${row.filename}` : 'Describe this image.' },
                { type: 'image_url', image_url: { url: `data:${mime};base64,${bytes.toString('base64')}` } },
              ],
            },
          ],
          temperature: 0,
          max_tokens: 300,
          reasoning: { effort: 'off' },
        },
        { slot: WORKER_SLOT, ...(signal ? { signal } : {}) },
      );
      const caption = truncate(res.text.trim(), 1200);
      if (!caption) return null;
      ctx.db.prepare('UPDATE attachments SET caption = ? WHERE id = ?').run(caption, row.id);
      indexer.index({ type: 'caption', id: row.id }, caption, row.created_at);
      return caption;
    },
    async job(payload, jctx) {
      const p = CaptionJobPayload.parse(payload);
      return { caption: await api.caption(p.attachment_id, jctx.signal) };
    },
  };
  return api;
}
