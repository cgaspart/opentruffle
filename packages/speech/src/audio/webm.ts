import { AudioDecodeError } from './errors.js';

/**
 * Incremental WebM/Matroska audio demuxer, enough for MediaRecorder output (`audio/webm;codecs=opus`):
 * the Segment and Clusters usually have unknown sizes, so the parser walks elements flat, descending
 * into the containers it cares about and skipping everything else by size.
 */

const ID = {
  EBML: 0x1a45dfa3,
  Segment: 0x18538067,
  Cluster: 0x1f43b675,
  BlockGroup: 0xa0,
  Block: 0xa1,
  SimpleBlock: 0xa3,
  Tracks: 0x1654ae6b,
  TrackEntry: 0xae,
  TrackNumber: 0xd7,
  TrackType: 0x83,
  CodecID: 0x86,
  CodecPrivate: 0x63a2,
  CodecDelay: 0x56aa,
  Audio: 0xe1,
  SamplingFrequency: 0xb5,
  Channels: 0x9f,
} as const;

/** Containers descended into regardless of their (possibly unknown) size. */
const ENTER = new Set<number>([ID.Segment, ID.Cluster, ID.BlockGroup]);
/** Elements read whole and parsed. */
const READ = new Set<number>([ID.Tracks, ID.SimpleBlock, ID.Block]);
/** Upper bound for a buffered element (Tracks or one block). */
const MAX_ELEMENT = 8 * 1024 * 1024;

export const isWebm = (b: Uint8Array): boolean =>
  b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;

export interface WebmAudioTrack {
  number: number;
  codecId: string;
  codecPrivate: Uint8Array | null;
  codecDelayNs: number;
  channels: number;
  sampleRate: number;
}

interface Vint {
  value: number;
  length: number;
  unknown: boolean;
}

/** EBML variable-length integer. `keepMarker` for element IDs. Returns null when incomplete. */
function readVint(b: Uint8Array, at: number, keepMarker: boolean): Vint | null {
  if (at >= b.length) return null;
  const first = b[at]!;
  if (first === 0) throw new AudioDecodeError('invalid EBML variable-length integer');
  let length = 1;
  while (!(first & (0x80 >> (length - 1)))) length++;
  if (length > 8) throw new AudioDecodeError('invalid EBML variable-length integer');
  if (at + length > b.length) return null;
  let value = keepMarker ? first : first & (0xff >> length);
  let allOnes = (first & (0xff >> length)) === 0xff >> length;
  for (let i = 1; i < length; i++) {
    const byte = b[at + i]!;
    value = value * 256 + byte;
    if (byte !== 0xff) allOnes = false;
  }
  return { value, length, unknown: !keepMarker && allOnes };
}

function readUint(b: Uint8Array): number {
  let v = 0;
  for (const byte of b) v = v * 256 + byte;
  return v;
}

function readFloat(b: Uint8Array): number {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length === 4) return view.getFloat32(0, false);
  if (b.length === 8) return view.getFloat64(0, false);
  return 0;
}

/** Iterate the children of a fully buffered master element body. */
function* children(body: Uint8Array): Generator<{ id: number; data: Uint8Array }> {
  let off = 0;
  while (off < body.length) {
    const id = readVint(body, off, true);
    if (!id) break;
    const size = readVint(body, off + id.length, false);
    if (!size || size.unknown) break;
    const start = off + id.length + size.length;
    const end = Math.min(body.length, start + size.value);
    yield { id: id.value, data: body.subarray(start, end) };
    off = end;
  }
}

function parseTracks(body: Uint8Array): WebmAudioTrack | null {
  for (const entry of children(body)) {
    if (entry.id !== ID.TrackEntry) continue;
    const t: WebmAudioTrack = {
      number: 0,
      codecId: '',
      codecPrivate: null,
      codecDelayNs: 0,
      channels: 1,
      sampleRate: 48_000,
    };
    let type = 0;
    for (const el of children(entry.data)) {
      if (el.id === ID.TrackNumber) t.number = readUint(el.data);
      else if (el.id === ID.TrackType) type = readUint(el.data);
      else if (el.id === ID.CodecID) t.codecId = new TextDecoder().decode(el.data).replace(/\0+$/, '');
      else if (el.id === ID.CodecPrivate) t.codecPrivate = el.data.slice();
      else if (el.id === ID.CodecDelay) t.codecDelayNs = readUint(el.data);
      else if (el.id === ID.Audio) {
        for (const a of children(el.data)) {
          if (a.id === ID.Channels) t.channels = readUint(a.data) || 1;
          else if (a.id === ID.SamplingFrequency) t.sampleRate = readFloat(a.data) || t.sampleRate;
        }
      }
    }
    if (type === 2 || t.codecId.startsWith('A_')) return t;
  }
  return null;
}

/** Split a (Simple)Block body into its frames when it belongs to `track`. */
function blockFrames(block: Uint8Array, track: number): Uint8Array[] {
  const tn = readVint(block, 0, false);
  if (!tn) throw new AudioDecodeError('truncated WebM block');
  if (tn.value !== track) return [];
  let off = tn.length + 3; // int16 timecode + flags
  if (off > block.length) throw new AudioDecodeError('truncated WebM block');
  const flags = block[tn.length + 2]!;
  const lacing = (flags >> 1) & 0x03;
  if (lacing === 0) return [block.subarray(off)];
  if (off >= block.length) throw new AudioDecodeError('truncated WebM lacing');
  const count = block[off++]! + 1;
  const sizes: number[] = [];
  if (lacing === 1) {
    // Xiph lacing
    for (let i = 0; i < count - 1; i++) {
      let s = 0;
      let byte: number;
      do {
        if (off >= block.length) throw new AudioDecodeError('truncated Xiph lacing');
        byte = block[off++]!;
        s += byte;
      } while (byte === 255);
      sizes.push(s);
    }
  } else if (lacing === 3) {
    // EBML lacing: first size as a vint, the rest as signed differences.
    if (count > 1) {
      const first = readVint(block, off, false);
      if (!first) throw new AudioDecodeError('truncated EBML lacing');
      off += first.length;
      sizes.push(first.value);
      for (let i = 1; i < count - 1; i++) {
        const d = readVint(block, off, false);
        if (!d) throw new AudioDecodeError('truncated EBML lacing');
        off += d.length;
        const bias = 2 ** (7 * d.length - 1) - 1;
        sizes.push(sizes[i - 1]! + (d.value - bias));
      }
    }
  } else {
    // Fixed-size lacing
    const each = Math.floor((block.length - off) / count);
    for (let i = 0; i < count - 1; i++) sizes.push(each);
  }
  const used = sizes.reduce((a, b) => a + b, 0);
  sizes.push(block.length - off - used);
  const frames: Uint8Array[] = [];
  for (const s of sizes) {
    if (!Number.isFinite(s) || s < 0 || off + s > block.length) throw new AudioDecodeError('invalid WebM lacing');
    frames.push(block.subarray(off, off + s));
    off += s;
  }
  return frames;
}

/** A demuxed audio frame and the track header it belongs to. */
export interface WebmFrame {
  track: WebmAudioTrack;
  data: Uint8Array;
}

/** Index of the next Cluster or EBML header ID at or after `from` (-1 when none). */
function findResyncPoint(b: Uint8Array, from: number): number {
  for (let i = from; i + 3 < b.length; i++) {
    const b0 = b[i]!;
    if (b0 === 0x1f && b[i + 1] === 0x43 && b[i + 2] === 0xb6 && b[i + 3] === 0x75) return i; // Cluster
    if (b0 === 0x1a && b[i + 1] === 0x45 && b[i + 2] === 0xdf && b[i + 3] === 0xa3) return i; // EBML
  }
  return -1;
}

export class WebmDemuxer {
  private buf = new Uint8Array(0);
  private start = 0;
  private end = 0;
  /** Bytes of the current element still to skip. */
  private skip = 0;
  /** After a discontinuity: discard bytes until the next Cluster or EBML header. */
  private seeking = false;
  /** The current stream's audio track (null until its Tracks element, and after a new EBML header). */
  track: WebmAudioTrack | null = null;
  /** Blocks dropped because no track header had been seen for them. */
  orphanBlocks = 0;

  /**
   * The next bytes start a new stream (a restarted recorder): drop any partly read element. The
   * stream's own EBML header and Tracks then replace the track.
   */
  restart(): void {
    this.buf = new Uint8Array(0);
    this.start = 0;
    this.end = 0;
    this.skip = 0;
    this.seeking = false;
  }

  /**
   * The next bytes are not contiguous with the previous ones (a lost or corrupt chunk): drop any
   * partly read element and resume at the next Cluster (or new stream header). The track is kept.
   */
  resync(): void {
    this.restart();
    this.seeking = true;
  }

  private append(input: Uint8Array): void {
    if (!input.length) return;
    const len = this.end - this.start;
    if (this.end + input.length <= this.buf.length) {
      this.buf.set(input, this.end);
      this.end += input.length;
      return;
    }
    if (len + input.length <= this.buf.length && this.start >= this.buf.length >> 1) {
      this.buf.copyWithin(0, this.start, this.end);
      this.start = 0;
      this.end = len;
      this.buf.set(input, this.end);
      this.end += input.length;
      return;
    }
    const need = len + input.length;
    const cap = Math.max(need, Math.min(MAX_ELEMENT + 64, Math.max(4096, this.buf.length * 2)));
    const next = new Uint8Array(cap);
    if (len > 0) next.set(this.buf.subarray(this.start, this.end), 0);
    next.set(input, len);
    this.buf = next;
    this.start = 0;
    this.end = need;
  }

  private consume(n: number): void {
    this.start += n;
    if (this.start >= this.end) {
      this.start = 0;
      this.end = 0;
      if (this.buf.length > 64 * 1024) this.buf = new Uint8Array(0);
    }
  }

  /** Push bytes; returns the audio frames completed so far (copies, in stream order). */
  push(bytes: Uint8Array): Uint8Array[] {
    return this.pushFrames(bytes).map((f) => f.data);
  }

  /** Like push, with each frame's track (it changes when a new stream starts mid-way). */
  pushFrames(bytes: Uint8Array): WebmFrame[] {
    let input = bytes;
    if (this.skip > 0) {
      const n = Math.min(this.skip, input.length);
      this.skip -= n;
      input = input.subarray(n);
    }
    this.append(input);
    const frames: WebmFrame[] = [];
    let view = this.buf.subarray(this.start, this.end);
    if (this.seeking) {
      const at = findResyncPoint(view, 0);
      if (at < 0) {
        // Keep the last 3 bytes: they may start an ID.
        this.consume(Math.max(0, view.length - 3));
        return frames;
      }
      this.consume(at);
      view = this.buf.subarray(this.start, this.end);
      this.seeking = false;
    }
    let off = 0;
    while (off < view.length) {
      const id = readVint(view, off, true);
      if (!id) break;
      const size = readVint(view, off + id.length, false);
      if (!size) break;
      const headerLen = id.length + size.length;
      if (ENTER.has(id.value)) {
        off += headerLen;
        continue;
      }
      if (size.unknown) throw new AudioDecodeError(`unsupported unknown-size WebM element 0x${id.value.toString(16)}`);
      if (id.value === ID.EBML) this.track = null; // a new stream follows (concatenated or restarted recording)
      if (READ.has(id.value)) {
        if (size.value > MAX_ELEMENT) throw new AudioDecodeError('WebM element too large');
        if (off + headerLen + size.value > view.length) break;
        const body = view.subarray(off + headerLen, off + headerLen + size.value);
        if (id.value === ID.Tracks) {
          const t = parseTracks(body);
          if (t && !this.track) this.track = t;
        } else if (this.track) {
          const track = this.track;
          for (const f of blockFrames(body, track.number)) frames.push({ track, data: f.slice() });
        } else {
          this.orphanBlocks++;
        }
        off += headerLen + size.value;
        continue;
      }
      // Skip anything else (EBML header, SeekHead, Info, Cues, Tags, Void, Timecode, ...).
      const avail = view.length - off - headerLen;
      if (size.value <= avail) {
        off += headerLen + size.value;
      } else {
        this.skip = size.value - avail;
        off = view.length;
      }
    }
    this.consume(off);
    if (this.end - this.start > MAX_ELEMENT + 16) throw new AudioDecodeError('WebM stream could not be parsed');
    return frames;
  }
}
