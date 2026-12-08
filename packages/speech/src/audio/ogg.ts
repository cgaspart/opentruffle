import { AudioDecodeError } from './errors.js';

/** Ogg (RFC 3533) page reader and writer, enough for single-stream Ogg Opus. */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    t[i] = r >>> 0;
  }
  return t;
})();

/** Ogg CRC-32 (polynomial 0x04c11db7, MSB first, no reflection, init 0). */
export function oggCrc(bytes: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < bytes.length; i++) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ bytes[i]!) & 0xff]!) >>> 0;
  return crc >>> 0;
}

export const isOgg = (b: Uint8Array): boolean =>
  b.length >= 4 && b[0] === 0x4f && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53;

export interface OggPacket {
  serial: number;
  data: Uint8Array;
  /** Granule of the page the packet completed on (-1 when not the page's last packet). */
  granule: bigint;
  bos: boolean;
  eos: boolean;
}

const HEADER = 27;
const MAX_PAGE = HEADER + 255 + 255 * 255;
/** Maximum bytes buffered for a single unfinished packet across continued pages (64 KiB). */
const MAX_BUFFERED_PACKET = 64 * 1024;
/** Maximum concurrent logical serials with unfinished packets. */
const MAX_PARTIAL_SERIALS = 8;
/** Abort after this many consecutive corrupted pages without a valid sync. */
const MAX_CONSECUTIVE_BAD_PAGES = 64;

/**
 * Incremental Ogg demuxer: push bytes as they arrive, get every packet completed so far. Pages with
 * a bad CRC are skipped (the reader resyncs on the next capture pattern).
 */
export class OggDemuxer {
  private buf = new Uint8Array(0);
  private readonly partial = new Map<number, { parts: Uint8Array[]; bytes: number; orphan: boolean }>();
  /** Pages skipped for a bad checksum. */
  badPages = 0;
  private consecutiveBadPages = 0;

  /**
   * Forget buffered bytes and unfinished packets: the next bytes are not contiguous with the
   * previous ones (a lost chunk, or a restarted recorder). Reading resumes at the next page.
   */
  reset(): void {
    this.buf = new Uint8Array(0);
    this.partial.clear();
    this.consecutiveBadPages = 0;
  }

  push(bytes: Uint8Array): OggPacket[] {
    if (bytes.length) {
      const merged = new Uint8Array(this.buf.length + bytes.length);
      merged.set(this.buf, 0);
      merged.set(bytes, this.buf.length);
      this.buf = merged;
    }
    const out: OggPacket[] = [];
    let off = 0;
    for (;;) {
      const sync = findCapture(this.buf, off);
      if (sync < 0) {
        // Keep the last 3 bytes: they may start a capture pattern.
        off = Math.max(off, this.buf.length - 3);
        break;
      }
      off = sync;
      if (this.buf.length - off < HEADER) break;
      const nsegs = this.buf[off + 26]!;
      const headerLen = HEADER + nsegs;
      if (this.buf.length - off < headerLen) break;
      let bodyLen = 0;
      for (let i = 0; i < nsegs; i++) bodyLen += this.buf[off + HEADER + i]!;
      if (this.buf.length - off < headerLen + bodyLen) break;
      const page = this.buf.subarray(off, off + headerLen + bodyLen);
      if (page[4] !== 0 || !crcOk(page)) {
        this.badPages++;
        this.consecutiveBadPages++;
        if (this.consecutiveBadPages >= MAX_CONSECUTIVE_BAD_PAGES) {
          this.buf = new Uint8Array(0);
          throw new AudioDecodeError('Ogg stream has too many consecutive corrupted pages');
        }
        off += 1;
        continue;
      }
      this.consecutiveBadPages = 0;
      this.readPage(page, nsegs, headerLen, out);
      off += headerLen + bodyLen;
    }
    this.buf = off >= this.buf.length ? new Uint8Array(0) : this.buf.slice(off);
    if (this.buf.length > MAX_PAGE * 2) throw new AudioDecodeError('Ogg stream has no valid pages');
    return out;
  }

  private readPage(page: Uint8Array, nsegs: number, headerLen: number, out: OggPacket[]): void {
    const view = new DataView(page.buffer, page.byteOffset, page.byteLength);
    const flags = page[5]!;
    const granule = view.getBigInt64(6, true);
    const serial = view.getUint32(14, true);
    const continued = (flags & 0x01) !== 0;
    const bos = (flags & 0x02) !== 0;
    const eos = (flags & 0x04) !== 0;
    let open = this.partial.get(serial);
    // A fresh page while a packet was open means its continuation was lost: drop the fragment.
    if (!continued) open = undefined;
    // A continuation of a packet we never saw the start of: discard it up to its end.
    else if (!open) open = { parts: [], bytes: 0, orphan: true };
    let parts = open?.parts ?? [];
    let bufferedBytes = open?.bytes ?? 0;
    let orphan = open?.orphan ?? false;
    const completed: Uint8Array[] = [];
    let pos = headerLen;
    let segStart = pos;
    for (let i = 0; i < nsegs; i++) {
      const lace = page[HEADER + i]!;
      pos += lace;
      if (lace < 255) {
        if (!orphan) {
          parts.push(page.subarray(segStart, pos));
          completed.push(concatBytes(parts));
        }
        parts = [];
        bufferedBytes = 0;
        orphan = false;
        segStart = pos;
      } else if (i === nsegs - 1) {
        if (!orphan) {
          const segLen = pos - segStart;
          if (bufferedBytes + segLen > MAX_BUFFERED_PACKET) {
            this.partial.delete(serial);
            throw new AudioDecodeError(`Ogg packet exceeds maximum buffered size of ${MAX_BUFFERED_PACKET} bytes`);
          }
          // Slice only the newly appended segment; earlier parts are already owned copies.
          parts.push(page.slice(segStart, pos));
          bufferedBytes += segLen;
        }
      }
    }
    if (parts.length || orphan) {
      if (!this.partial.has(serial) && this.partial.size >= MAX_PARTIAL_SERIALS) {
        throw new AudioDecodeError(`Ogg stream exceeds maximum of ${MAX_PARTIAL_SERIALS} concurrent partial streams`);
      }
      this.partial.set(
        serial,
        orphan ? { parts: [], bytes: 0, orphan: true } : { parts, bytes: bufferedBytes, orphan: false },
      );
    } else {
      this.partial.delete(serial);
    }
    completed.forEach((data, i) => {
      out.push({
        serial,
        data,
        granule: i === completed.length - 1 ? granule : -1n,
        bos: bos && i === 0,
        eos: eos && i === completed.length - 1,
      });
    });
  }
}

function findCapture(b: Uint8Array, from: number): number {
  for (let i = from; i + 3 < b.length; i++) {
    if (b[i] === 0x4f && b[i + 1] === 0x67 && b[i + 2] === 0x67 && b[i + 3] === 0x53) return i;
  }
  return -1;
}

function crcOk(page: Uint8Array): boolean {
  const stored = (page[22]! | (page[23]! << 8) | (page[24]! << 16) | (page[25]! << 24)) >>> 0;
  let crc = 0;
  for (let i = 0; i < page.length; i++) {
    const b = i >= 22 && i <= 25 ? 0 : page[i]!;
    crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ b) & 0xff]!) >>> 0;
  }
  return crc === stored;
}

export function concatBytes(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!.slice();
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

interface QueuedPacket {
  data: Uint8Array;
  /** Bytes already written to earlier pages. */
  offset: number;
  granule: bigint;
}

/** Lacing values a packet (from `offset`) still needs: one per 255 bytes plus a terminator. */
const lacingCount = (p: QueuedPacket): number => Math.floor((p.data.length - p.offset) / 255) + 1;

/**
 * Writes one logical Ogg stream. Packets are queued and laid out into pages of at most 255 lacing
 * values; a packet that does not fit continues on the next page.
 */
export class OggMuxer {
  private seq = 0;
  private queue: QueuedPacket[] = [];
  private started = false;

  constructor(readonly serial: number) {}

  /** Queue a packet (`granule` = stream position after it); returns pages that filled up. */
  packet(data: Uint8Array, granule: bigint): Uint8Array[] {
    this.queue.push({ data, offset: 0, granule });
    const pages: Uint8Array[] = [];
    while (this.queuedLacing() > 255) pages.push(this.page(false));
    return pages;
  }

  /** Write every queued packet out (`eos` marks the last page as the end of the stream). */
  flush(eos = false): Uint8Array[] {
    const pages: Uint8Array[] = [];
    while (this.queue.length) pages.push(this.page(eos && this.queuedLacing() <= 255));
    if (eos && !pages.length) pages.push(this.page(true));
    return pages;
  }

  /** Close the stream: the last packet's granule becomes `granule` (end trimming), with EOS. */
  finish(granule: bigint): Uint8Array[] {
    const last = this.queue.at(-1);
    if (last) last.granule = granule;
    return this.flush(true);
  }

  /** Packets queued but not yet completely written. */
  get queuedPackets(): number {
    return this.queue.length;
  }

  private queuedLacing(): number {
    let n = 0;
    for (const p of this.queue) n += lacingCount(p);
    return n;
  }

  private page(eos: boolean): Uint8Array {
    const lacing: number[] = [];
    const parts: Uint8Array[] = [];
    const continued = (this.queue[0]?.offset ?? 0) > 0;
    let granule = -1n; // no packet completes on this page
    while (this.queue.length && lacing.length < 255) {
      const p = this.queue[0]!;
      const room = 255 - lacing.length;
      const need = lacingCount(p);
      if (need <= room) {
        const rest = p.data.length - p.offset;
        for (let i = 0; i < need - 1; i++) lacing.push(255);
        lacing.push(rest % 255);
        parts.push(p.data.subarray(p.offset));
        granule = p.granule;
        this.queue.shift();
      } else {
        // Fill the page with 255-byte segments; the packet continues on the next page.
        for (let i = 0; i < room; i++) lacing.push(255);
        parts.push(p.data.subarray(p.offset, p.offset + room * 255));
        p.offset += room * 255;
      }
    }
    let bodyLen = 0;
    for (const p of parts) bodyLen += p.length;
    const page = new Uint8Array(HEADER + lacing.length + bodyLen);
    const view = new DataView(page.buffer);
    page.set([0x4f, 0x67, 0x67, 0x53], 0);
    page[4] = 0;
    page[5] = (continued ? 0x01 : 0) | (this.started ? 0 : 0x02) | (eos ? 0x04 : 0);
    view.setBigInt64(6, granule, true);
    view.setUint32(14, this.serial, true);
    view.setUint32(18, this.seq++, true);
    page[26] = lacing.length;
    page.set(lacing, HEADER);
    let off = HEADER + lacing.length;
    for (const p of parts) {
      page.set(p, off);
      off += p.length;
    }
    view.setUint32(22, oggCrc(page), true);
    this.started = true;
    return page;
  }
}
