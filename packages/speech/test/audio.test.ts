import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { dominantFrequency } from '../src/fake.js';
import {
  AudioDecodeError,
  type AudioStreamDecoder,
  AudioTooLongError,
  buildOpusHead,
  concatFloat,
  createStreamDecoder,
  decodeAudio,
  decodeBounded,
  decodeWav,
  detectContainer,
  encodeWav,
  ffmpegDecoder,
  findFfmpeg,
  OggDemuxer,
  OggMuxer,
  OggOpusEncoder,
  OpusStreamDecoder,
  oggCrc,
  parseOpusHead,
  resample,
  resamplerCacheSize,
  StreamResampler,
  sniffContainer,
  UnsupportedAudioError,
  WebmDemuxer,
} from '../src/index.js';
import { concat, fixture, rms, silence, slices, tone } from './helpers.js';

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

function wavBytes(o: {
  rate: number;
  channels: number;
  bits: number;
  float?: boolean;
  extensible?: boolean;
  frames: number[][];
  dataSize?: number;
}): Buffer {
  const bps = o.bits / 8;
  const data = Buffer.alloc(o.frames.length * o.channels * bps);
  o.frames.forEach((frame, i) => {
    frame.forEach((v, c) => {
      const at = (i * o.channels + c) * bps;
      if (o.float) {
        if (o.bits === 32) data.writeFloatLE(v, at);
        else data.writeDoubleLE(v, at);
      } else if (o.bits === 8) data.writeUInt8(Math.round(v * 127 + 128), at);
      else if (o.bits === 16) data.writeInt16LE(Math.round(v * 32767), at);
      else if (o.bits === 24) data.writeIntLE(Math.round(v * 8388607), at, 3);
      else data.writeInt32LE(Math.round(v * 2147483647), at);
    });
  });
  const fmtLen = o.extensible ? 40 : 16;
  const fmt = Buffer.alloc(fmtLen);
  fmt.writeUInt16LE(o.extensible ? 0xfffe : o.float ? 3 : 1, 0);
  fmt.writeUInt16LE(o.channels, 2);
  fmt.writeUInt32LE(o.rate, 4);
  fmt.writeUInt32LE(o.rate * o.channels * bps, 8);
  fmt.writeUInt16LE(o.channels * bps, 12);
  fmt.writeUInt16LE(o.bits, 14);
  if (o.extensible) {
    fmt.writeUInt16LE(22, 16);
    fmt.writeUInt16LE(o.bits, 18);
    fmt.writeUInt16LE(o.float ? 3 : 1, 24);
  }
  const list = Buffer.concat([Buffer.from('LIST'), Buffer.from([3, 0, 0, 0]), Buffer.from('abc\0')]); // odd chunk + pad
  const chunks = Buffer.concat([
    Buffer.from('fmt '),
    u32(fmtLen),
    fmt,
    list,
    Buffer.from('data'),
    u32(o.dataSize ?? data.length),
    data,
  ]);
  return Buffer.concat([Buffer.from('RIFF'), u32(4 + chunks.length), Buffer.from('WAVE'), chunks]);
}
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n, 0);
  return b;
};

describe('WAV', () => {
  it('decodes integer and float PCM, extensible headers and downmixes channels', () => {
    const frames = [
      [0.5, -0.5],
      [0.25, 0.25],
      [-1, -1],
    ];
    for (const bits of [8, 16, 24, 32]) {
      const w = decodeWav(wavBytes({ rate: 8000, channels: 2, bits, frames }));
      expect(w.sampleRate).toBe(8000);
      expect(w.samples.length).toBe(3);
      const tol = bits === 8 ? 0.02 : 1e-3;
      expect(Math.abs(w.samples[0]! - 0)).toBeLessThan(tol);
      expect(Math.abs(w.samples[1]! - 0.25)).toBeLessThan(tol);
      expect(Math.abs(w.samples[2]! + 1)).toBeLessThan(tol);
    }
    for (const bits of [32, 64]) {
      const w = decodeWav(wavBytes({ rate: 44100, channels: 1, bits, float: true, frames: [[0.125], [-0.75]] }));
      expect(Array.from(w.samples)).toEqual([0.125, -0.75]);
    }
    const ext = decodeWav(wavBytes({ rate: 16000, channels: 1, bits: 16, extensible: true, frames: [[0.5]] }));
    expect(ext.format.encoding).toBe('pcm');
    expect(ext.samples[0]).toBeCloseTo(0.5, 3);
  });

  it('treats a 0 / 0xFFFFFFFF data size as "to the end" (streaming writers)', () => {
    for (const dataSize of [0, 0xffffffff]) {
      const w = decodeWav(wavBytes({ rate: 16000, channels: 1, bits: 16, frames: [[0.1], [0.2], [0.3]], dataSize }));
      expect(w.samples.length).toBe(3);
    }
  });

  it('rejects broken files', () => {
    expect(() => decodeWav(Buffer.from('nope'))).toThrow(AudioDecodeError);
    const adpcm = wavBytes({ rate: 8000, channels: 1, bits: 16, frames: [[0]] });
    adpcm.writeUInt16LE(2, 20); // MS ADPCM
    expect(() => decodeWav(adpcm)).toThrow(/unsupported WAV encoding/);
  });

  it('round-trips through encodeWav', () => {
    const pcm = tone(0.1, 440);
    const back = decodeWav(encodeWav(pcm, 16000));
    expect(back.sampleRate).toBe(16000);
    expect(back.samples.length).toBe(pcm.length);
    for (let i = 0; i < pcm.length; i += 97) expect(back.samples[i]).toBeCloseTo(pcm[i]!, 3);
  });

  it('reads the bundled fixture', () => {
    const w = decodeWav(fixture('hello-16k.wav'));
    expect(w.sampleRate).toBe(16000);
    expect(w.samples.length / 16000).toBeGreaterThan(2.5);
    expect(rms(w.samples)).toBeGreaterThan(0.01);
  });

  it('sanitizes NaN/Infinity and out-of-range IEEE float WAV samples into [-1, 1] (CR-12)', () => {
    for (const bits of [32, 64]) {
      const w = decodeWav(
        wavBytes({
          rate: 16000,
          channels: 1,
          bits,
          float: true,
          frames: [[Number.NaN], [Number.POSITIVE_INFINITY], [Number.NEGATIVE_INFINITY], [2.5], [-3.2], [0.5]],
        }),
      );
      expect(Array.from(w.samples)).toEqual([0, 0, 0, 1, -1, 0.5]);
    }
  });

  it('rejects out-of-range WAV sample rates and channel counts (HI-27)', () => {
    expect(() => decodeWav(wavBytes({ rate: 100, channels: 1, bits: 16, frames: [[0]] }))).toThrow(AudioDecodeError);
    expect(() => decodeWav(wavBytes({ rate: 500_000, channels: 1, bits: 16, frames: [[0]] }))).toThrow(
      AudioDecodeError,
    );
    expect(() => decodeWav(wavBytes({ rate: 16_000, channels: 32, bits: 16, frames: [Array(32).fill(0)] }))).toThrow(
      AudioDecodeError,
    );
  });
});

describe('resampling', () => {
  it('preserves frequency and duration', () => {
    const src = tone(1, 1000, 0.5, 48000);
    const out = resample(src, 48000, 16000);
    expect(Math.abs(out.length - 16000)).toBeLessThanOrEqual(1);
    expect(dominantFrequency(out.subarray(200, out.length - 200))).toBeCloseTo(1000, -1);
    expect(rms(out.subarray(200, out.length - 200))).toBeCloseTo(0.5 / Math.SQRT2, 2);
  });

  it('removes content above the new Nyquist frequency', () => {
    const out = resample(tone(1, 12000, 0.5, 48000), 48000, 16000);
    expect(rms(out.subarray(200, out.length - 200))).toBeLessThan(0.01);
  });

  it('upsamples and handles non-integer ratios', () => {
    const out = resample(tone(1, 300, 0.5, 11025), 11025, 16000);
    expect(Math.abs(out.length - 16000)).toBeLessThanOrEqual(1);
    expect(dominantFrequency(out.subarray(200, out.length - 200))).toBeCloseTo(300, -1);
  });

  it('streams without seams (chunked output equals one-shot output)', () => {
    const src = tone(0.5, 700, 0.4, 44100);
    const whole = resample(src, 44100, 16000);
    const r = new StreamResampler(44100, 16000);
    const parts: Float32Array[] = [];
    for (let off = 0; off < src.length; off += 777) parts.push(r.push(src.subarray(off, off + 777)));
    parts.push(r.flush());
    const chunked = concatFloat(parts);
    expect(chunked.length).toBe(whole.length);
    let maxDiff = 0;
    for (let i = 0; i < whole.length; i++) maxDiff = Math.max(maxDiff, Math.abs(whole[i]! - chunked[i]!));
    expect(maxDiff).toBeLessThan(1e-6);
  });

  it('bounds the resampling kernel LRU cache at 32 entries (HI-27)', () => {
    for (let rate = 16_001; rate <= 16_050; rate++) {
      new StreamResampler(rate, 16_000);
    }
    expect(resamplerCacheSize()).toBeLessThanOrEqual(32);
  });
});

describe('Ogg', () => {
  it('computes the Ogg CRC', () => {
    expect(oggCrc(new Uint8Array(0))).toBe(0);
    expect(oggCrc(Buffer.from('123456789'))).toBe(0x89a1897f);
  });

  it('muxes and demuxes packets across page boundaries, incremental input', () => {
    const mux = new OggMuxer(1234);
    const packets = [3, 255, 256, 600, 70_000, 1, 0, 510].map((n, i) =>
      Uint8Array.from({ length: n }, (_, j) => (i * 31 + j) & 0xff),
    );
    const pages: Uint8Array[] = [];
    packets.forEach((p, i) => {
      pages.push(...mux.packet(p, BigInt(i + 1)));
    });
    pages.push(...mux.finish(99n));
    const bytes = Buffer.concat(pages);
    const demux = new OggDemuxer();
    const got = slices(bytes, 37).flatMap((s) => demux.push(s));
    expect(got.map((p) => p.data.length)).toEqual(packets.map((p) => p.length));
    for (const [i, p] of got.entries()) expect(Buffer.from(p.data).equals(Buffer.from(packets[i]!))).toBe(true);
    expect(got[0]!.bos).toBe(true);
    expect(got.at(-1)!.eos).toBe(true);
    expect(got.at(-1)!.granule).toBe(99n);
    expect(got.every((p) => p.serial === 1234)).toBe(true);
  });

  it('skips a corrupted page and resynchronises', () => {
    const mux = new OggMuxer(7);
    const a = mux.packet(Uint8Array.of(1, 2, 3), 1n).concat(mux.flush());
    const b = mux.packet(Uint8Array.of(4, 5, 6), 2n).concat(mux.flush());
    const c = mux.packet(Uint8Array.of(7, 8, 9), 3n).concat(mux.finish(3n));
    const broken = Buffer.from(b[0]!);
    broken.writeUInt8(broken.readUInt8(broken.length - 1) ^ 0xff, broken.length - 1);
    const demux = new OggDemuxer();
    const got = demux.push(Buffer.concat([...a, broken, ...c]));
    expect(got.map((p) => Array.from(p.data))).toEqual([
      [1, 2, 3],
      [7, 8, 9],
    ]);
    expect(demux.badPages).toBe(1);
  });

  it('bounds buffered packet size, orphan fragments, concurrent serials, and consecutive bad pages (CR-13)', () => {
    const buildPage = (o: { serial: number; seq: number; flags: number; lacing: number[]; body?: Uint8Array }) => {
      const body = o.body ?? new Uint8Array(o.lacing.reduce((a, b) => a + b, 0));
      const page = new Uint8Array(27 + o.lacing.length + body.length);
      const dv = new DataView(page.buffer);
      page.set([0x4f, 0x67, 0x67, 0x53], 0);
      page[4] = 0;
      page[5] = o.flags;
      dv.setBigInt64(6, -1n, true);
      dv.setUint32(14, o.serial, true);
      dv.setUint32(18, o.seq, true);
      page[26] = o.lacing.length;
      page.set(o.lacing, 27);
      page.set(body, 27 + o.lacing.length);
      dv.setUint32(22, oggCrc(page), true);
      return page;
    };

    // 1. Orphan continued pages store zero bytes and run in linear time.
    const orphanDemux = new OggDemuxer();
    const orphanPage = buildPage({ serial: 1, seq: 0, flags: 0x01, lacing: Array(255).fill(255) });
    const t0 = Date.now();
    for (let i = 0; i < 40; i++) expect(orphanDemux.push(orphanPage)).toEqual([]);
    expect(Date.now() - t0).toBeLessThan(500);

    // 2. Non-orphan continued packet exceeding 64 KiB throws AudioDecodeError.
    const bigDemux = new OggDemuxer();
    const p1 = buildPage({ serial: 2, seq: 0, flags: 0x02, lacing: Array(255).fill(255) }); // 65,025 bytes (<= 64 KiB)
    const p2 = buildPage({ serial: 2, seq: 1, flags: 0x01, lacing: Array(10).fill(255) }); // +2,550 -> > 64 KiB
    expect(bigDemux.push(p1)).toEqual([]);
    expect(() => bigDemux.push(p2)).toThrow(AudioDecodeError);

    // 3. More than 8 concurrent partial serials throws AudioDecodeError.
    const serialDemux = new OggDemuxer();
    for (let s = 1; s <= 8; s++) {
      serialDemux.push(buildPage({ serial: s, seq: 0, flags: 0x02, lacing: [255] }));
    }
    expect(() => serialDemux.push(buildPage({ serial: 9, seq: 0, flags: 0x02, lacing: [255] }))).toThrow(
      AudioDecodeError,
    );

    // 4. 64 consecutive bad-CRC pages abort quickly with AudioDecodeError.
    const badDemux = new OggDemuxer();
    const badPage = buildPage({ serial: 3, seq: 0, flags: 0, lacing: [4], body: Uint8Array.of(1, 2, 3, 4) });
    badPage[22]! ^= 0xff; // corrupt CRC
    const badStream = Buffer.concat(Array.from({ length: 80 }, () => badPage));
    const tBad = Date.now();
    expect(() => badDemux.push(badStream)).toThrow(/corrupted pages/);
    expect(Date.now() - tBad).toBeLessThan(500);
  });
});

describe('Opus', () => {
  it('encodes Ogg Opus that decodes back to the same tone and length', () => {
    for (const rate of [16000, 24000, 48000]) {
      const pcm = tone(1.2345, 440, 0.4, rate);
      const enc = new OggOpusEncoder({ sampleRate: rate, bitrate: 32000 });
      enc.push(pcm.subarray(0, 1000));
      enc.push(pcm.subarray(1000));
      const ogg = enc.finish();
      expect(sniffContainer(ogg)).toBe('ogg');
      const dec = createStreamDecoder('ogg');
      const out = dec.push(ogg);
      dec.close();
      // Decoded at 16 kHz; length within one frame of the input duration (end trimming is advisory).
      expect(Math.abs(out.length - 1.2345 * 16000)).toBeLessThan(400 + 320);
      expect(dominantFrequency(out.subarray(1600, out.length - 1600))).toBeCloseTo(440, -1);
      expect(rms(out.subarray(1600, 16000))).toBeGreaterThan(0.2);
    }
  });

  it('decodes the Ogg Opus fixture (48 kHz stereo) to 16 kHz mono, also in arbitrary slices', () => {
    const bytes = fixture('meeting.ogg');
    const whole = createStreamDecoder('ogg');
    const a = whole.push(bytes);
    whole.close();
    expect(a.length / 16000).toBeGreaterThan(5);
    expect(a.length / 16000).toBeLessThan(10);
    const sliced = createStreamDecoder('ogg');
    const b = concatFloat(slices(bytes, 13).map((s) => sliced.push(s)));
    sliced.close();
    expect(b.length).toBe(a.length);
  });

  it('rejects Ogg streams that are not Opus', async () => {
    const mux = new OggMuxer(1);
    const vorbis = Buffer.concat([...mux.packet(Buffer.from('\x01vorbis-header-bytes'), 0n), ...mux.finish(0n)]);
    const d = createStreamDecoder('ogg');
    d.push(vorbis);
    expect(() => d.finish()).toThrow(UnsupportedAudioError);
    await expect(decodeAudio(vorbis, 'audio/ogg', { fallback: null })).rejects.toThrow(UnsupportedAudioError);
  });

  it('clamps decoded Opus samples to [-1, 1] even with extreme positive outputGain (L20)', () => {
    const packets = opusPackets(tone(0.1, 440, 0.5, 48000));
    const headBytes = buildOpusHead({ channels: 1, preSkip: 0, inputSampleRate: 48000 });
    new DataView(headBytes.buffer).setInt16(16, 30 * 256, true); // +30 dB gain
    const dec = new OpusStreamDecoder(parseOpusHead(headBytes), 16000);
    try {
      const pcm = concatFloat(packets.map((p) => dec.decode(p)));
      expect(pcm.length).toBeGreaterThan(0);
      for (let i = 0; i < pcm.length; i++) {
        expect(Number.isFinite(pcm[i])).toBe(true);
        expect(pcm[i]!).toBeGreaterThanOrEqual(-1);
        expect(pcm[i]!).toBeLessThanOrEqual(1);
      }
    } finally {
      dec.close();
    }
  });
});

describe('Ogg Opus streams over time', () => {
  const oggOf = (pcm: Float32Array) => {
    // Short pages, as a recorder streaming in timeslices writes them.
    const enc = new OggOpusEncoder({ sampleRate: 16000, bitrate: 24000, packetsPerPage: 10 });
    enc.push(pcm);
    return enc.finish();
  };

  it('follows chained streams (a restarted recorder appends a new logical stream)', () => {
    const a = oggOf(tone(1, 440));
    const b = oggOf(tone(2, 880));
    const d = createStreamDecoder('ogg');
    const out = concatFloat(slices(Buffer.concat([a, b]), 11).map((x) => d.push(x)));
    d.close();
    expect(Math.abs(out.length - 3 * 16000)).toBeLessThan(16000 * 0.05);
    expect(Math.round(dominantFrequency(out.subarray(2 * 16000)) / 10) * 10).toBe(880);
  });

  it('starts over at a chunk that begins a new stream after a truncated one', () => {
    const a = oggOf(tone(2, 440));
    const b = oggOf(tone(1, 880));
    const d = createStreamDecoder('ogg');
    const first = d.push(a.subarray(0, a.length - 700)); // cut mid-page
    const second = d.push(b, { boundary: true });
    d.close();
    expect(first.length).toBeGreaterThan(16000);
    expect(Math.abs(second.length - 16000)).toBeLessThan(16000 * 0.05);
  });

  it('resyncs at the next page after a lost chunk, keeping the stream header', () => {
    const bytes = oggOf(concat(tone(1, 440), tone(1, 660), tone(1, 880)));
    const parts = slices(bytes, 6);
    const d = createStreamDecoder('ogg');
    const before = concatFloat(parts.slice(0, 2).map((p) => d.push(p)));
    d.resync(); // part 2 never arrived
    const after = concatFloat(parts.slice(3).map((p) => d.push(p)));
    d.close();
    expect(before.length).toBeGreaterThan(0);
    expect(after.length / 16000).toBeGreaterThan(1);
    expect(Math.round(dominantFrequency(after.subarray(after.length - 8000)) / 10) * 10).toBe(880);
  });

  it('reports audio that arrives before any stream header as undecodable', () => {
    const bytes = oggOf(tone(1, 440));
    const pages = new OggDemuxer().push(bytes);
    expect(pages.length).toBeGreaterThan(2);
    const d = createStreamDecoder('ogg');
    expect(() => d.push(bytes.subarray(bytes.length - 2000))).toThrow(AudioDecodeError);
  });
});

/** Minimal EBML writer for hand-built WebM files. */
function el(id: number, body: Uint8Array | number[], unknownSize = false): Buffer {
  const idBytes: number[] = [];
  for (let v = id; v > 0; v = Math.floor(v / 256)) idBytes.unshift(v & 0xff);
  const data = Buffer.from(body);
  const size = unknownSize
    ? Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])
    : Buffer.from([0x10, (data.length >> 16) & 0xff, (data.length >> 8) & 0xff, data.length & 0xff]);
  return Buffer.concat([Buffer.from(idBytes), size, data]);
}

function opusPackets(pcm48: Float32Array): Uint8Array[] {
  const enc = new OggOpusEncoder({ sampleRate: 48000, packetsPerPage: 1 });
  enc.push(pcm48);
  const ogg = enc.finish();
  return new OggDemuxer()
    .push(ogg)
    .slice(2)
    .map((p) => p.data);
}

describe('WebM', () => {
  it('decodes the MediaRecorder-style fixture (unknown-size segment and clusters), in any slicing', () => {
    const bytes = fixture('meeting.webm');
    expect(sniffContainer(bytes)).toBe('webm');
    const whole = createStreamDecoder('webm');
    const a = whole.push(bytes);
    whole.close();
    expect(a.length / 16000).toBeGreaterThan(5);
    const ogg = createStreamDecoder('ogg');
    const fromOgg = ogg.push(fixture('meeting.ogg'));
    ogg.close();
    // Same source audio, same codec settings: same length within a frame.
    expect(Math.abs(a.length - fromOgg.length)).toBeLessThanOrEqual(320);
    for (const n of [2, 7, 50]) {
      const d = createStreamDecoder('webm');
      const b = concatFloat(slices(bytes, n).map((s) => d.push(s)));
      d.close();
      expect(b.length).toBe(a.length);
    }
  });

  it('handles Xiph, EBML and fixed lacing in hand-built files', () => {
    const packets = opusPackets(tone(0.2, 500, 0.4, 48000));
    expect(packets.length).toBeGreaterThanOrEqual(10);
    const head = buildOpusHead({ channels: 1, preSkip: 312, inputSampleRate: 48000 });
    const tracks = el(
      0x1654ae6b,
      el(0xae, Buffer.concat([el(0xd7, [1]), el(0x83, [2]), el(0x86, Buffer.from('A_OPUS')), el(0x63a2, head)])),
    );
    const block = (frames: Uint8Array[], lacing: 'xiph' | 'ebml' | 'fixed' | 'none') => {
      const flagBits = { none: 0, xiph: 1, fixed: 2, ebml: 3 }[lacing] << 1;
      const headerBytes: number[] = [0x81, 0, 0, 0x80 | flagBits];
      if (lacing !== 'none') {
        headerBytes.push(frames.length - 1);
        if (lacing === 'xiph') {
          for (const f of frames.slice(0, -1)) {
            let n = f.length;
            while (n >= 255) {
              headerBytes.push(255);
              n -= 255;
            }
            headerBytes.push(n);
          }
        } else if (lacing === 'ebml') {
          const first = frames[0]!.length;
          headerBytes.push(0x40 | (first >> 8), first & 0xff); // 2-byte vint
          for (let i = 1; i < frames.length - 1; i++) {
            const diff = frames[i]!.length - frames[i - 1]!.length + 8191; // 2-byte signed bias
            headerBytes.push(0x40 | (diff >> 8), diff & 0xff);
          }
        }
      }
      return el(0xa3, Buffer.concat([Buffer.from(headerBytes), ...frames.map((f) => Buffer.from(f))]));
    };
    const same = packets.slice(0, 3).map(() => packets[0]!); // fixed lacing needs equal sizes
    const cluster = el(
      0x1f43b675,
      Buffer.concat([
        el(0xe7, [0]),
        block(packets.slice(0, 3), 'xiph'),
        block(packets.slice(3, 6), 'ebml'),
        block(same, 'fixed'),
        el(0xa0, Buffer.concat([el(0xa1, block(packets.slice(6, 7), 'none').subarray(5)), el(0x9b, [20])])),
        el(0xec, Buffer.alloc(10)), // Void
      ]),
      true,
    );
    const file = Buffer.concat([
      el(0x1a45dfa3, el(0x4282, Buffer.from('webm'))),
      el(0x18538067, Buffer.concat([el(0x1549a966, el(0x2ad7b1, [0x0f, 0x42, 0x40])), tracks, cluster]), true),
    ]);
    const demux = new WebmDemuxer();
    const frames = slices(file, 9).flatMap((s) => demux.push(s));
    expect(demux.track?.codecId).toBe('A_OPUS');
    expect(frames.map((f) => f.length)).toEqual([...packets.slice(0, 6), ...same, packets[6]!].map((p) => p.length));
    expect(Buffer.from(frames[4]!).equals(Buffer.from(packets[4]!))).toBe(true);
    const pcm = createStreamDecoder('webm').push(file);
    expect(pcm.length).toBeGreaterThan(0);
  });

  it('starts a new track at a new EBML header (concatenated or restarted recordings)', () => {
    const file = fixture('meeting.webm');
    const one = createStreamDecoder('webm');
    const n = one.push(file).length;
    one.close();
    const d = createStreamDecoder('webm');
    const both = concatFloat(slices(Buffer.concat([file, file]), 9).map((x) => d.push(x)));
    d.close();
    expect(both.length).toBe(2 * n);
    // After a cut mid-element, a chunk starting a new stream is not swallowed by the old element.
    const cut = file.subarray(0, Math.floor(file.length * 0.6));
    const part = createStreamDecoder('webm');
    const partLen = part.push(cut).length;
    part.close();
    const r = createStreamDecoder('webm');
    const total = r.push(cut).length + r.push(file, { boundary: true }).length;
    r.close();
    expect(total).toBe(partLen + n);
  });

  it('resyncs at the next Cluster after a lost chunk, keeping the track', () => {
    const file = fixture('meeting.webm');
    const whole = createStreamDecoder('webm');
    const n = whole.push(file).length;
    whole.close();
    const parts = slices(file, 8);
    const d = createStreamDecoder('webm');
    let out = 0;
    for (const [i, p] of parts.entries()) {
      if (i === 3) {
        d.resync(); // part 3 lost
        continue;
      }
      out += d.push(p).length;
    }
    d.close();
    expect(out).toBeLessThan(n);
    expect(out).toBeGreaterThan(n * 0.6);
  });

  it('reports blocks without a track header instead of dropping them silently', () => {
    const file = fixture('meeting.webm');
    const cluster = file.indexOf(Buffer.from([0x1f, 0x43, 0xb6, 0x75]), 1000);
    expect(cluster).toBeGreaterThan(0);
    expect(() => createStreamDecoder('webm').push(file.subarray(cluster))).toThrow(AudioDecodeError);
  });

  it('rejects non-Opus WebM natively', () => {
    const tracks = el(
      0x1654ae6b,
      el(0xae, Buffer.concat([el(0xd7, [1]), el(0x83, [2]), el(0x86, Buffer.from('A_VORBIS'))])),
    );
    const file = Buffer.concat([el(0x1a45dfa3, []), el(0x18538067, tracks, true)]);
    expect(() => createStreamDecoder('webm').push(file)).toThrow(UnsupportedAudioError);
  });

  it('rejects truncated Xiph/header lacing and handles single-frame EBML lacing cleanly (M31)', () => {
    const head = buildOpusHead({ channels: 1, preSkip: 0, inputSampleRate: 48000 });
    const tracks = el(
      0x1654ae6b,
      el(0xae, Buffer.concat([el(0xd7, [1]), el(0x83, [2]), el(0x86, Buffer.from('A_OPUS')), el(0x63a2, head)])),
    );
    const wrapBlock = (blockBody: Uint8Array) =>
      Buffer.concat([
        el(0x1a45dfa3, el(0x4282, Buffer.from('webm'))),
        el(0x18538067, Buffer.concat([tracks, el(0x1f43b675, el(0xa3, blockBody), true)]), true),
      ]);

    // 1. Lacing flag set but missing count byte.
    const noCount = Uint8Array.of(0x81, 0, 0, 0x02); // track 1, tc 0, Xiph lacing, truncated before count
    expect(() => new WebmDemuxer().push(wrapBlock(noCount))).toThrow(AudioDecodeError);

    // 2. Xiph lacing claiming 3 frames (count=2) with truncated size bytes (would yield NaN without bounds check).
    const truncXiph = Uint8Array.of(0x81, 0, 0, 0x02, 2, 255);
    expect(() => new WebmDemuxer().push(wrapBlock(truncXiph))).toThrow(AudioDecodeError);

    // 3. EBML lacing with count === 1 (byte 0x00 -> 1 frame): payload must not be consumed as a vint!
    const payload = Uint8Array.of(0xaa, 0xbb, 0xcc, 0xdd);
    const ebmlOne = Buffer.concat([Buffer.from([0x81, 0, 0, 0x06, 0x00]), Buffer.from(payload)]);
    const got = new WebmDemuxer().push(wrapBlock(ebmlOne));
    expect(got.length).toBe(1);
    expect(Array.from(got[0]!)).toEqual([0xaa, 0xbb, 0xcc, 0xdd]);
  });
});

describe('decodeAudio', () => {
  it('sniffs containers regardless of the declared type', () => {
    expect(detectContainer(fixture('meeting.webm'), 'audio/ogg')).toBe('webm');
    expect(detectContainer(Buffer.from('????'), 'audio/mp4;codecs=mp4a')).toBe('mp4');
    expect(detectContainer(Buffer.from('????'), 'text/plain')).toBeNull();
  });

  it('decodes WAV at any rate to 16 kHz', async () => {
    const pcm = concat(tone(0.5, 300, 0.3, 44100), silence(0.5, 44100));
    const out = await decodeAudio(encodeWav(pcm, 44100), 'audio/wav');
    expect(Math.abs(out.length - 16000)).toBeLessThanOrEqual(1);
  });

  it('uses the fallback for formats without a native decoder, and for unsupported codecs', async () => {
    const calls: string[] = [];
    const fallback = async (_b: Uint8Array, mime: string) => {
      calls.push(mime);
      return tone(1, 200);
    };
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A '), Buffer.alloc(32)]);
    expect((await decodeAudio(mp4, 'audio/mp4', { fallback })).length).toBe(16000);
    const tracks = el(
      0x1654ae6b,
      el(0xae, Buffer.concat([el(0xd7, [1]), el(0x83, [2]), el(0x86, Buffer.from('A_VORBIS'))])),
    );
    const vorbisWebm = Buffer.concat([el(0x1a45dfa3, []), el(0x18538067, tracks, true)]);
    await decodeAudio(vorbisWebm, 'audio/webm;codecs=vorbis', { fallback });
    expect(calls).toEqual(['audio/mp4', 'audio/webm']);
    await expect(decodeAudio(mp4, 'audio/mp4', { fallback: null })).rejects.toThrow(UnsupportedAudioError);
  });

  it('enforces the length limit and rejects empty bodies', async () => {
    const wav = encodeWav(tone(3, 200), 16000);
    await expect(decodeAudio(wav, 'audio/wav', { maxSeconds: 2 })).rejects.toThrow(AudioTooLongError);
    await expect(decodeAudio(new Uint8Array(0), 'audio/wav')).rejects.toThrow(AudioDecodeError);
  });

  it('stops decoding compressed audio as soon as it exceeds the limit (no unbounded expansion)', async () => {
    // 2 min of near-silence at a low bitrate: a few KB that expand to ~7.7 MB of float samples.
    const enc = new OggOpusEncoder({ sampleRate: 16000, bitrate: 6000 });
    enc.push(silence(120));
    const ogg = enc.finish();
    const counted = (d: AudioStreamDecoder) => {
      let produced = 0;
      const push = d.push.bind(d);
      d.push = (b, o) => {
        const pcm = push(b, o);
        produced += pcm.length;
        return pcm;
      };
      return { d, produced: () => produced };
    };
    const c = counted(createStreamDecoder('ogg'));
    expect(() => decodeBounded(c.d, ogg, 5 * 16000)).toThrow(AudioTooLongError);
    expect(c.produced()).toBeLessThan(60 * 16000);
    c.d.close();
    await expect(decodeAudio(ogg, 'audio/ogg', { maxSeconds: 5 })).rejects.toThrow(/longer than 5 s/);
    expect((await decodeAudio(ogg, 'audio/ogg', { maxSeconds: 200 })).length).toBeGreaterThan(119 * 16000);

    // WAV: the header's duration is checked before any sample is decoded.
    const lowRate = encodeWav(tone(10, 200, 0.3, 8000), 8000);
    const w = counted(createStreamDecoder('wav'));
    let pushed = false;
    const push = w.d.push;
    w.d.push = (b, o) => {
      pushed = true;
      return push(b, o);
    };
    expect(() => decodeBounded(w.d, lowRate, 5 * 16000)).toThrow(AudioTooLongError);
    expect(pushed).toBe(false);
  });

  it('finds ffmpeg on PATH or at an explicit path', () => {
    expect(findFfmpeg('/nonexistent/ffmpeg-binary')).toBeNull();
    expect(findFfmpeg('ffmpeg', '/nonexistent-dir')).toBeNull();
    if (hasFfmpeg) expect(findFfmpeg()).toMatch(/ffmpeg$/);
  });

  it.skipIf(!hasFfmpeg)('decodes through a real ffmpeg (MP4/AAC)', async () => {
    const m4a = execFileSync(
      'ffmpeg',
      // Fragmented MP4, as Safari's MediaRecorder produces.
      [
        '-loglevel',
        'error',
        '-i',
        '-',
        '-c:a',
        'aac',
        '-b:a',
        '48k',
        '-f',
        'mp4',
        '-movflags',
        'frag_keyframe+empty_moov',
        '-',
      ],
      { input: fixture('hello-16k.wav') },
    );
    const out = await decodeAudio(m4a, 'audio/mp4', { fallback: ffmpegDecoder() });
    const ref = decodeWav(fixture('hello-16k.wav')).samples;
    expect(Math.abs(out.length - ref.length)).toBeLessThan(16000 * 0.1);
  });

  it('reports a missing ffmpeg as unsupported audio', async () => {
    const decode = ffmpegDecoder({ path: '/nonexistent/ffmpeg-binary' });
    await expect(decode(Buffer.from('x'), 'audio/mp4', { maxSeconds: 10 })).rejects.toThrow(UnsupportedAudioError);
  });

  it.skipIf(!hasFfmpeg)('strips temp file paths from ffmpeg decode error messages (L22)', async () => {
    const decode = ffmpegDecoder();
    let msg = '';
    try {
      await decode(Buffer.from('not-valid-media-bytes'), 'audio/mp4', { maxSeconds: 10 });
    } catch (err) {
      expect(err).toBeInstanceOf(AudioDecodeError);
      msg = (err as Error).message;
    }
    expect(msg).toContain('ffmpeg could not decode the audio');
    expect(msg).not.toMatch(/ot-speech-|\/var\/folders|\/tmp\//);
  });
});
