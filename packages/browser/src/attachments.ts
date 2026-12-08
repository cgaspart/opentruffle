import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Clock, SqlDb } from '@opentruffle/shared';

// ---------------------------------------------------------------------------
// Screenshots become ordinary attachments: a content-addressed blob (`blobs/sha256/ab/cd/<hash>`,
// §2.3) plus an `attachments` row, so the PWA shows them with GET /attachments/:id. The composed
// box passes the shared AttachmentWriter (BrowserDeps.attachments) instead; this direct writer is
// the standalone fallback.
// ---------------------------------------------------------------------------

export interface StoredAttachment {
  id: string;
  mime: string;
  bytes: number;
}

export function storeAttachment(
  db: SqlDb,
  clock: Clock,
  blobsDir: string,
  data: Buffer,
  o: { mime: string; filename: string; caption?: string },
): StoredAttachment {
  const id = createHash('sha256').update(data).digest('hex');
  const path = join(blobsDir, id.slice(0, 2), id.slice(2, 4), id);
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, data);
    renameSync(tmp, path);
  }
  db.prepare(
    'INSERT OR IGNORE INTO attachments(id, mime, bytes, filename, caption, thumb_id, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)',
  ).run(id, o.mime, data.length, o.filename, o.caption ?? null, clock.now());
  return { id, mime: o.mime, bytes: data.length };
}
