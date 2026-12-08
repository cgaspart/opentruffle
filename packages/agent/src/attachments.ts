import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AttachmentMeta, Clock, Logger, SqlDb } from '@opentruffle/shared';
import type { AttachmentSource } from './context.js';
import { errorMessage, sha256 } from './util.js';

/** Max characters of extracted text stored per attachment. */
export const MAX_EXTRACT_CHARS = 400_000;
/** Max upload size accepted by POST /attachments. */
export const MAX_ATTACHMENT_BYTES = 64 * 1024 * 1024;

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const TEXT_MIMES = new Set([
  'application/json',
  'application/xml',
  'application/x-yaml',
  'application/yaml',
  'application/javascript',
  'application/x-sh',
  'application/sql',
]);

interface AttachmentRow {
  id: string;
  mime: string;
  bytes: number;
  filename: string | null;
  caption: string | null;
  thumb_id: string | null;
  created_at: number;
}

export const isTextMime = (mime: string): boolean => mime.startsWith('text/') || TEXT_MIMES.has(mime);
export const isPdfMime = (mime: string): boolean => mime === 'application/pdf';
export const isDocxMime = (mime: string): boolean => mime === DOCX_MIME;

/** Guess a MIME type from a file name when the client sent none (or octet-stream). */
export function guessMime(filename: string | null | undefined, given?: string): string {
  const g = (given ?? '').split(';')[0]!.trim().toLowerCase();
  if (g && g !== 'application/octet-stream') return g;
  const ext = (filename ?? '').toLowerCase().split('.').pop() ?? '';
  const map: Record<string, string> = {
    pdf: 'application/pdf',
    docx: DOCX_MIME,
    txt: 'text/plain',
    md: 'text/markdown',
    csv: 'text/csv',
    json: 'application/json',
    html: 'text/html',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    heic: 'image/heic',
    webm: 'audio/webm',
    ogg: 'audio/ogg',
    wav: 'audio/wav',
    mp3: 'audio/mpeg',
  };
  return map[ext] ?? (g || 'application/octet-stream');
}

/** Parse a page selection like "1-3,5" (1-based, inclusive) into sorted unique page numbers. */
export function parsePages(spec: string | undefined, total: number): number[] {
  if (!spec?.trim()) return Array.from({ length: total }, (_, i) => i + 1);
  const out = new Set<number>();
  for (const part of spec.split(',')) {
    const m = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(part);
    if (!m) throw new Error(`invalid page range "${part.trim()}" (expected e.g. "1-3,5")`);
    const a = Number(m[1]);
    const b = m[2] === undefined ? a : Number(m[2]);
    for (let p = Math.min(a, b); p <= Math.max(a, b); p++) if (p >= 1 && p <= total) out.add(p);
  }
  return [...out].sort((x, y) => x - y);
}

async function pdfPages(bytes: Uint8Array, pages?: string): Promise<{ text: string; pages: number }> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    disableFontFace: true,
    useSystemFonts: false,
    verbosity: 0,
  });
  try {
    const doc = await task.promise;
    const out: string[] = [];
    for (const n of parsePages(pages, doc.numPages)) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      const text = content.items
        .map((it) => ('str' in it ? `${it.str}${it.hasEOL ? '\n' : ''}` : ''))
        .join('')
        .replace(/[ \t]+\n/g, '\n')
        .trim();
      out.push(`--- page ${n} ---\n${text}`);
    }
    return { text: out.join('\n\n'), pages: doc.numPages };
  } finally {
    await task.destroy();
  }
}

async function docxText(bytes: Uint8Array): Promise<string> {
  const mammoth = await import('mammoth');
  const res = await mammoth.extractRawText({ buffer: Buffer.from(bytes) });
  return res.value.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Content-addressed blob store (`blobs/sha256/ab/cd/<hash>`, §2.3) plus the `attachments` table.
 * PDF (pdf.js), DOCX (mammoth) and text files are extracted to text at upload (C11).
 */
export class AttachmentStore implements AttachmentSource {
  private readonly dataUrls = new Map<string, string>();

  constructor(
    private readonly db: SqlDb,
    private readonly clock: Clock,
    private readonly blobsDir: string,
    private readonly log: Logger,
  ) {}

  path(id: string): string {
    return join(this.blobsDir, id.slice(0, 2), id.slice(2, 4), id);
  }

  get(id: string): AttachmentMeta | undefined {
    const r = this.db.prepare<AttachmentRow>('SELECT * FROM attachments WHERE id = ?').get(id);
    return r ? { ...r } : undefined;
  }

  read(id: string): Buffer | null {
    const p = this.path(id);
    return existsSync(p) ? readFileSync(p) : null;
  }

  async put(bytes: Uint8Array, o: { mime?: string; filename?: string | null } = {}): Promise<AttachmentMeta> {
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new Error(`attachment exceeds ${MAX_ATTACHMENT_BYTES} bytes`);
    }
    const id = sha256(bytes);
    const mime = guessMime(o.filename, o.mime);
    const p = this.path(id);
    if (!existsSync(p)) {
      mkdirSync(dirname(p), { recursive: true });
      const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, bytes);
      renameSync(tmp, p);
    }
    this.db
      .prepare(
        'INSERT OR IGNORE INTO attachments(id, mime, bytes, filename, caption, thumb_id, created_at) VALUES (?, ?, ?, ?, NULL, NULL, ?)',
      )
      .run(id, mime, bytes.byteLength, o.filename ?? null, this.clock.now());
    if (!this.extractedText(id) && (isTextMime(mime) || isPdfMime(mime) || isDocxMime(mime))) {
      try {
        const { text, pages } = await this.extract(id);
        const truncated = text.length > MAX_EXTRACT_CHARS;
        this.db
          .prepare(
            'INSERT OR REPLACE INTO attachment_text(attachment_id, text, pages, truncated, created_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run(id, truncated ? text.slice(0, MAX_EXTRACT_CHARS) : text, pages, truncated ? 1 : 0, this.clock.now());
      } catch (err) {
        this.log.warn('attachment text extraction failed', { id, mime, err: errorMessage(err) });
      }
    }
    return this.get(id)!;
  }

  /** Extract text now (optionally a page range for PDFs). Throws for unsupported types. */
  async extract(id: string, pages?: string): Promise<{ text: string; pages: number | null }> {
    const meta = this.get(id);
    if (!meta) throw new Error(`attachment ${id} not found`);
    const bytes = this.read(id);
    if (!bytes) throw new Error(`attachment ${id} has no stored content`);
    if (isPdfMime(meta.mime)) return pdfPages(bytes, pages);
    if (isDocxMime(meta.mime)) return { text: await docxText(bytes), pages: null };
    if (isTextMime(meta.mime)) return { text: bytes.toString('utf8'), pages: null };
    throw new Error(`cannot extract text from ${meta.mime}`);
  }

  extractedText(id: string): { text: string; truncated: boolean; pages: number | null } | null {
    const r = this.db
      .prepare<{ text: string; truncated: number; pages: number | null }>(
        'SELECT text, truncated, pages FROM attachment_text WHERE attachment_id = ?',
      )
      .get(id);
    return r ? { text: r.text, truncated: r.truncated === 1, pages: r.pages } : null;
  }

  imageDataUrl(id: string, mime: string): string | null {
    const cached = this.dataUrls.get(id);
    if (cached) return cached;
    const bytes = this.read(id);
    if (!bytes) return null;
    const url = `data:${mime};base64,${bytes.toString('base64')}`;
    this.dataUrls.set(id, url);
    if (this.dataUrls.size > 64) this.dataUrls.delete(this.dataUrls.keys().next().value as string);
    return url;
  }
}
