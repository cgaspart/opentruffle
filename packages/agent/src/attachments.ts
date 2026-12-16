import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { inflateRawSync } from 'node:zlib';
import {
  type AttachmentMeta,
  type AttachmentPut,
  type AttachmentWriter,
  type Clock,
  JOB_TYPES,
  type JobQueue,
  type Logger,
  type Retriever,
  type SqlDb,
} from '@opentruffle/shared';
import type { AttachmentSource } from './context.js';
import { errorMessage, sha256 } from './util.js';

/** Max characters of extracted text stored per attachment. */
export const MAX_EXTRACT_CHARS = 400_000;
/** Max upload size accepted by POST /attachments. */
export const MAX_ATTACHMENT_BYTES = 64 * 1024 * 1024;
/** Max PDF pages extracted in a single pass. */
export const MAX_PDF_PAGES = 200;
/** Max single raster image bytes converted to a data: URL for vision. */
export const MAX_IMAGE_DATA_URL_BYTES = 16 * 1024 * 1024;
/** Max total bytes retained in the in-memory image data-URL cache. */
export const MAX_DATA_URL_CACHE_BYTES = 64 * 1024 * 1024;

const MAX_DOCX_ENTRIES = 1000;
const MAX_DOCX_ENTRY_UNCOMPRESSED = 32 * 1024 * 1024;
const MAX_DOCX_TOTAL_UNCOMPRESSED = 64 * 1024 * 1024;
const MAX_DOCX_RATIO = 100;
const SHA256_RE = /^[a-f0-9]{64}$/;

/** Raster image formats supported by vision models and captioning. */
export const VISION_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
/** Video formats captioned from keyframes and transcript. */
export const VIDEO_MIMES = new Set(['video/mp4', 'video/quicktime', 'video/webm', 'video/x-matroska', 'video/x-m4v']);

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const TEXT_MIMES = new Set([
  'application/json',
  'application/xml',
  'application/x-yaml',
  'application/yaml',
  'application/javascript',
  'application/x-sh',
  'application/sql',
  'image/svg+xml',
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

/** Verify that `bytes` starts with the `%PDF-` header magic. */
export function hasPdfMagic(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  );
}

const MP4_VIDEO_MIMES = new Set(['video/mp4', 'video/quicktime', 'video/x-m4v']);
const EBML_VIDEO_MIMES = new Set(['video/webm', 'video/x-matroska']);

/**
 * Validate video container magic bytes before queueing host ffprobe/ffmpeg analysis:
 * ISO BMFF `ftyp` at offset 4 for MP4/MOV/M4V; EBML `1A 45 DF A3` at offset 0 for WebM/MKV.
 */
export function hasVideoMagic(bytes: Uint8Array, mime: string): boolean {
  const base = mime.split(';')[0]!.trim().toLowerCase();
  if (MP4_VIDEO_MIMES.has(base)) {
    return bytes.byteLength >= 8 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70;
  }
  if (EBML_VIDEO_MIMES.has(base)) {
    return bytes.byteLength >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
  }
  return false;
}

/** Read at most `maxBytes` from the start of a file on disk without buffering the whole file. */
function readFileHead(path: string, maxBytes: number): Buffer {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

/** Magic-byte detection for raster image formats safe to pass to vision models. */
export function detectRasterImageMime(
  bytes: Uint8Array,
): 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | null {
  if (bytes.byteLength >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.byteLength >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif';
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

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
    svg: 'image/svg+xml',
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
    mp4: 'video/mp4',
    m4v: 'video/mp4',
    mov: 'video/quicktime',
    mkv: 'video/x-matroska',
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
    // Clamp before iterating: a model-supplied "1-99999999999" must not spin the event loop.
    const lo = Math.max(1, Math.min(a, b));
    const hi = Math.min(total, Math.max(a, b));
    for (let p = lo; p <= hi; p++) out.add(p);
  }
  return [...out].sort((x, y) => x - y);
}

/**
 * Inspect a DOCX ZIP archive's central directory, local headers, and compressed streams before
 * handing it to mammoth, rejecting ZIP bombs (excessive entry count, uncompressed size, or
 * compression ratio).
 */
export function inspectDocxZip(bytes: Uint8Array): void {
  if (bytes.byteLength < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new Error('invalid DOCX archive');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  const minPos = Math.max(0, bytes.byteLength - 22 - 65535);
  for (let i = bytes.byteLength - 22; i >= minPos; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      const commentLen = view.getUint16(i + 20, true);
      if (i + 22 + commentLen === bytes.byteLength) {
        eocd = i;
        break;
      }
    }
  }
  if (eocd < 0) throw new Error('invalid DOCX archive: missing ZIP central directory');
  const entryCount = view.getUint16(eocd + 10, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('DOCX archive rejected: ZIP64 is not supported');
  }
  if (entryCount > MAX_DOCX_ENTRIES) {
    throw new Error(`DOCX archive rejected: too many ZIP entries (${entryCount} > ${MAX_DOCX_ENTRIES})`);
  }
  const cdEnd = cdOffset + cdSize;
  if (cdEnd > eocd) throw new Error('invalid DOCX archive: corrupt central directory bounds');

  let pos = cdOffset;
  let declaredTotal = 0;
  let actualTotal = 0;
  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > cdEnd || view.getUint32(pos, true) !== 0x02014b50) {
      throw new Error('invalid DOCX archive: corrupt central directory entry');
    }
    const method = view.getUint16(pos + 10, true);
    const compSize = view.getUint32(pos + 20, true);
    const uncompSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error('DOCX archive rejected: ZIP64 entry is not supported');
    }
    if (uncompSize > MAX_DOCX_ENTRY_UNCOMPRESSED) {
      throw new Error('DOCX archive rejected: entry exceeds uncompressed size limit');
    }
    declaredTotal += uncompSize;
    if (declaredTotal > MAX_DOCX_TOTAL_UNCOMPRESSED) {
      throw new Error('DOCX archive rejected: total uncompressed size exceeds limit');
    }
    if (uncompSize > 1024 * 1024 && uncompSize / Math.max(1, compSize) > MAX_DOCX_RATIO) {
      throw new Error('DOCX archive rejected: compression ratio exceeds safety limit');
    }
    if (localOffset + 30 > bytes.byteLength || view.getUint32(localOffset, true) !== 0x04034b50) {
      throw new Error('invalid DOCX archive: corrupt local file header');
    }
    const localFlags = view.getUint16(localOffset + 6, true);
    const localUncomp = view.getUint32(localOffset + 22, true);
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    if ((localFlags & 0x08) === 0 && localUncomp > MAX_DOCX_ENTRY_UNCOMPRESSED) {
      throw new Error('DOCX archive rejected: local entry exceeds uncompressed size limit');
    }
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > bytes.byteLength) {
      throw new Error('invalid DOCX archive: entry extends past end of file');
    }
    if (method === 8 && compSize > 0) {
      const remaining = MAX_DOCX_TOTAL_UNCOMPRESSED - actualTotal;
      const limit = Math.min(MAX_DOCX_ENTRY_UNCOMPRESSED, remaining);
      if (limit <= 0) throw new Error('DOCX archive rejected: total uncompressed size exceeds limit');
      let inflated: Buffer;
      try {
        inflated = inflateRawSync(bytes.subarray(dataStart, dataStart + compSize), { maxOutputLength: limit });
      } catch {
        throw new Error('DOCX archive rejected: compressed stream exceeds safety limit');
      }
      if (inflated.byteLength > 1024 * 1024 && inflated.byteLength / Math.max(1, compSize) > MAX_DOCX_RATIO) {
        throw new Error('DOCX archive rejected: compression ratio exceeds safety limit');
      }
      actualTotal += inflated.byteLength;
    } else if (method === 0) {
      actualTotal += uncompSize;
    } else if (method !== 8) {
      throw new Error(`DOCX archive rejected: unsupported compression method ${method}`);
    }
    if (actualTotal > MAX_DOCX_TOTAL_UNCOMPRESSED) {
      throw new Error('DOCX archive rejected: total uncompressed size exceeds limit');
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }
  const effectiveTotal = Math.max(declaredTotal, actualTotal);
  if (effectiveTotal > 2 * 1024 * 1024 && effectiveTotal / Math.max(1, bytes.byteLength) > MAX_DOCX_RATIO) {
    throw new Error('DOCX archive rejected: archive compression ratio exceeds safety limit');
  }
}

async function pdfPages(
  bytes: Uint8Array,
  pages?: string,
  o: { maxChars?: number; maxPages?: number } = {},
): Promise<{ text: string; pages: number; truncated: boolean }> {
  if (!hasPdfMagic(bytes)) throw new Error('invalid PDF file');
  const maxChars = o.maxChars ?? MAX_EXTRACT_CHARS;
  const maxPages = o.maxPages ?? MAX_PDF_PAGES;
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    disableFontFace: true,
    useSystemFonts: false,
    verbosity: 0,
  });
  try {
    const doc = await task.promise;
    const selected = parsePages(pages, doc.numPages);
    const out: string[] = [];
    let totalChars = 0;
    let truncated = false;
    for (let idx = 0; idx < selected.length; idx++) {
      if (idx >= maxPages || totalChars >= maxChars) {
        truncated = true;
        break;
      }
      const n = selected[idx]!;
      const page = await doc.getPage(n);
      try {
        const content = await page.getTextContent();
        const text = content.items
          .map((it) => ('str' in it ? `${it.str}${it.hasEOL ? '\n' : ''}` : ''))
          .join('')
          .replace(/[ \t]+\n/g, '\n')
          .trim();
        const block = `--- page ${n} ---\n${text}`;
        const sep = out.length > 0 ? 2 : 0;
        if (totalChars + sep + block.length > maxChars) {
          const room = Math.max(0, maxChars - totalChars - sep);
          if (room > 0) out.push(block.slice(0, room));
          totalChars = maxChars;
          truncated = true;
          break;
        }
        out.push(block);
        totalChars += sep + block.length;
      } finally {
        page.cleanup();
      }
    }
    return { text: out.join('\n\n'), pages: doc.numPages, truncated };
  } finally {
    await task.destroy();
  }
}

async function docxText(bytes: Uint8Array): Promise<string> {
  inspectDocxZip(bytes);
  const mammoth = await import('mammoth');
  const res = await mammoth.extractRawText({ buffer: Buffer.from(bytes) });
  return res.value.replace(/\n{3,}/g, '\n\n').trim();
}

/** Priority of the image caption job (low: background vision work on slot 3, §4.6). */
export const CAPTION_JOB_PRIORITY = 20;

/** Where uploads are made findable (§4.6 Indexing); both optional so the store works standalone. */
export interface AttachmentIndexing {
  /** Extracted documents are chunked and indexed as `document` owners. */
  retriever?: Retriever;
  /** Images are captioned by memory's `memory.caption` job (the caption is indexed there). */
  jobs?: JobQueue;
}

/**
 * Content-addressed blob store (`blobs/sha256/ab/cd/<hash>`, §2.3) plus the `attachments` table.
 * PDF (pdf.js), DOCX (mammoth) and text files are extracted to text at upload (C11); extracted
 * text is indexed for retrieval and images are queued for captioning (§4.6).
 */
export class AttachmentStore implements AttachmentSource, AttachmentWriter {
  private readonly dataUrls = new Map<string, string>();
  private dataUrlBytes = 0;

  constructor(
    private readonly db: SqlDb,
    private readonly clock: Clock,
    private readonly blobsDir: string,
    private readonly log: Logger,
    private readonly indexing: AttachmentIndexing = {},
  ) {}

  path(id: string): string {
    if (!SHA256_RE.test(id)) throw new Error(`invalid attachment id "${id}"`);
    return join(this.blobsDir, id.slice(0, 2), id.slice(2, 4), id);
  }

  get(id: string): AttachmentMeta | undefined {
    const r = this.db.prepare<AttachmentRow>('SELECT * FROM attachments WHERE id = ?').get(id);
    return r ? { ...r } : undefined;
  }

  read(id: string, o?: { maxBytes?: number }): Buffer | null {
    const p = this.path(id);
    if (!existsSync(p)) return null;
    if (o?.maxBytes !== undefined) {
      const st = statSync(p);
      if (st.size > o.maxBytes) {
        throw new Error(`attachment ${id} is ${st.size} bytes, exceeding the ${o.maxBytes}-byte limit`);
      }
    }
    return readFileSync(p);
  }

  /** The `attachments` row for a stored blob (first writer wins; a generic mime is upgraded). */
  private register(id: string, size: number, o: AttachmentPut): AttachmentMeta {
    const mime = guessMime(o.filename, o.mime);
    const ins = this.db
      .prepare(
        'INSERT OR IGNORE INTO attachments(id, mime, bytes, filename, caption, thumb_id, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)',
      )
      .run(id, mime, size, o.filename ?? null, o.caption ?? null, this.clock.now());
    if (ins.changes === 0 && mime !== 'application/octet-stream') {
      this.db
        .prepare(
          "UPDATE attachments SET mime = ?, filename = COALESCE(filename, ?) WHERE id = ? AND mime = 'application/octet-stream'",
        )
        .run(mime, o.filename ?? null, id);
    }
    return this.get(id)!;
  }

  /**
   * Store a file without buffering it (AttachmentWriter.putFile): hashed while streaming, then
   * moved (`move`, same filesystem) or copied into the blob store. Files over the upload limit
   * are stored but not text-extracted or captioned.
   */
  async putFile(path: string, o: AttachmentPut & { move?: boolean } = {}): Promise<AttachmentMeta> {
    const st = statSync(path);
    if (!st.isFile()) throw new Error(`${path} is not a file`);
    const hash = createHash('sha256');
    await pipeline(createReadStream(path), hash);
    const id = hash.digest('hex');
    const p = this.path(id);
    if (existsSync(p)) {
      if (o.move) rmSync(path, { force: true });
    } else {
      mkdirSync(dirname(p), { recursive: true });
      const tmp = `${p}.${process.pid}.${Date.now()}.${randomBytes(8).toString('hex')}.tmp`;
      try {
        if (o.move) {
          try {
            renameSync(path, tmp);
          } catch (err) {
            // Another filesystem: copy, then drop the source.
            if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
            copyFileSync(path, tmp);
            rmSync(path, { force: true });
          }
        } else copyFileSync(path, tmp);
        renameSync(tmp, p);
      } catch (err) {
        rmSync(tmp, { force: true });
        throw err;
      }
    }
    const meta = this.register(id, st.size, o);
    const head = readFileHead(p, 16);
    if (st.size <= MAX_ATTACHMENT_BYTES) await this.afterStore(meta, head);
    else if (VIDEO_MIMES.has(meta.mime.split(';')[0]!.trim().toLowerCase()) && hasVideoMagic(head, meta.mime)) {
      // Long videos are captioned from the file on disk (keyframes and audio), never buffered;
      // like short ones, also when stored with a caption of their own (see afterStore).
      this.queueCaption(meta.id);
    }
    return this.get(id)!;
  }

  async put(bytes: Uint8Array, o: AttachmentPut = {}): Promise<AttachmentMeta> {
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new Error(`attachment exceeds ${MAX_ATTACHMENT_BYTES} bytes`);
    }
    const id = sha256(bytes);
    const p = this.path(id);
    if (!existsSync(p)) {
      mkdirSync(dirname(p), { recursive: true });
      const tmp = `${p}.${process.pid}.${Date.now()}.${randomBytes(8).toString('hex')}.tmp`;
      try {
        writeFileSync(tmp, bytes);
        renameSync(tmp, p);
      } catch (err) {
        try {
          unlinkSync(tmp);
        } catch {
          // best-effort cleanup
        }
        throw err;
      }
    }
    const meta = this.register(id, bytes.byteLength, o);
    await this.afterStore(meta, bytes);
    return this.get(id)!;
  }

  /** Text extraction + document indexing, and image captioning, for a newly stored blob. */
  private async afterStore(meta: AttachmentMeta, bytes: Uint8Array): Promise<void> {
    const id = meta.id;
    if (!this.extractedText(id) && (isTextMime(meta.mime) || isPdfMime(meta.mime) || isDocxMime(meta.mime))) {
      try {
        const extracted = await this.extract(id);
        const truncated = extracted.truncated === true || extracted.text.length > MAX_EXTRACT_CHARS;
        const stored =
          extracted.text.length > MAX_EXTRACT_CHARS ? extracted.text.slice(0, MAX_EXTRACT_CHARS) : extracted.text;
        this.db
          .prepare(
            'INSERT OR REPLACE INTO attachment_text(attachment_id, text, pages, truncated, created_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run(id, stored, extracted.pages, truncated ? 1 : 0, this.clock.now());
        this.indexDocument(meta, stored);
      } catch (err) {
        this.log.warn('attachment text extraction failed', { id, mime: meta.mime, err: errorMessage(err) });
      }
    }
    const baseMime = meta.mime.split(';')[0]!.trim().toLowerCase();
    if (VISION_IMAGE_MIMES.has(baseMime) && detectRasterImageMime(bytes) !== null && !meta.caption) {
      this.queueCaption(meta.id);
    }
    // Videos are captioned from keyframes and their transcript (memory's caption job, ffmpeg),
    // only after validating container magic bytes, also when stored with a caption.
    if (VIDEO_MIMES.has(baseMime) && hasVideoMagic(bytes, baseMime)) this.queueCaption(meta.id);
  }

  /** Chunk and index extracted text as a `document` owner (recall, history search, Map). */
  private indexDocument(meta: AttachmentMeta, text: string): void {
    const retriever = this.indexing.retriever;
    if (!retriever || !text.trim()) return;
    const body = meta.filename ? `${meta.filename}\n\n${text}` : text;
    try {
      retriever.index({ type: 'document', id: meta.id }, body, meta.created_at);
    } catch (err) {
      this.log.warn('indexing an attachment failed', { id: meta.id, err: errorMessage(err) });
    }
  }

  private queueCaption(id: string): void {
    const jobs = this.indexing.jobs;
    if (!jobs) return;
    try {
      jobs.enqueue(
        JOB_TYPES.captionImage,
        { attachment_id: id },
        { priority: CAPTION_JOB_PRIORITY, dedupeKey: `${JOB_TYPES.captionImage}:${id}` },
      );
    } catch (err) {
      this.log.warn('queueing an image caption failed', { id, err: errorMessage(err) });
    }
  }

  /**
   * Extract text now (optionally a page range for PDFs). Throws for unsupported types. PDFs, DOCX
   * and text enforce `limits.maxChars` (default: MAX_EXTRACT_CHARS for PDFs; bounded read for text)
   * and check file size via stat before reading into memory.
   */
  async extract(
    id: string,
    pages?: string,
    limits?: { maxChars?: number; maxPages?: number },
  ): Promise<{ text: string; pages: number | null; truncated?: boolean }> {
    const meta = this.get(id);
    if (!meta) throw new Error(`attachment ${id} not found`);
    const p = this.path(id);
    let size: number;
    try {
      const st = statSync(p);
      if (!st.isFile()) throw new Error('not a file');
      size = st.size;
    } catch {
      throw new Error(`attachment ${id} has no stored content`);
    }
    if (isTextMime(meta.mime)) {
      const maxChars = limits?.maxChars;
      if (maxChars !== undefined) {
        // Read at most enough UTF-8 bytes for maxChars code units (+ 1 extra code point to detect truncation).
        const maxBytes = Math.min(MAX_ATTACHMENT_BYTES, maxChars * 4 + 16);
        const bytes = size > maxBytes ? readFileHead(p, maxBytes) : readFileSync(p);
        const raw = bytes.toString('utf8');
        if (raw.length > maxChars || size > maxBytes) {
          return { text: raw.slice(0, maxChars), pages: null, truncated: true };
        }
        return { text: raw, pages: null, truncated: false };
      }
      if (size > MAX_ATTACHMENT_BYTES) {
        throw new Error(`attachment ${id} exceeds extraction size limit (${MAX_ATTACHMENT_BYTES} bytes)`);
      }
      return { text: readFileSync(p, 'utf8'), pages: null };
    }
    if (size > MAX_ATTACHMENT_BYTES) {
      throw new Error(`attachment ${id} exceeds extraction size limit (${MAX_ATTACHMENT_BYTES} bytes)`);
    }
    const bytes = readFileSync(p);
    if (isPdfMime(meta.mime)) return pdfPages(bytes, pages, limits);
    if (isDocxMime(meta.mime)) {
      const text = await docxText(bytes);
      const maxChars = limits?.maxChars;
      if (maxChars !== undefined && text.length > maxChars) {
        return { text: text.slice(0, maxChars), pages: null, truncated: true };
      }
      return { text, pages: null, ...(maxChars !== undefined ? { truncated: false } : {}) };
    }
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
    const baseMime = mime.split(';')[0]!.trim().toLowerCase();
    if (!VISION_IMAGE_MIMES.has(baseMime)) return null;
    const cached = this.dataUrls.get(id);
    if (cached) {
      // Touch LRU position
      this.dataUrls.delete(id);
      this.dataUrls.set(id, cached);
      return cached;
    }
    const p = this.path(id);
    try {
      const st = statSync(p);
      if (!st.isFile() || st.size > MAX_IMAGE_DATA_URL_BYTES) return null;
    } catch {
      return null;
    }
    const bytes = readFileSync(p);
    if (bytes.byteLength > MAX_IMAGE_DATA_URL_BYTES) return null;
    const detected = detectRasterImageMime(bytes);
    if (!detected) return null;
    const url = `data:${detected};base64,${bytes.toString('base64')}`;
    if (url.length <= MAX_DATA_URL_CACHE_BYTES) {
      while (
        this.dataUrls.size > 0 &&
        (this.dataUrlBytes + url.length > MAX_DATA_URL_CACHE_BYTES || this.dataUrls.size >= 64)
      ) {
        const oldestKey = this.dataUrls.keys().next().value as string;
        const oldestVal = this.dataUrls.get(oldestKey)!;
        this.dataUrls.delete(oldestKey);
        this.dataUrlBytes -= oldestVal.length;
      }
      this.dataUrls.set(id, url);
      this.dataUrlBytes += url.length;
    }
    return url;
  }
}
