import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { dominantFrequency } from '../src/fake.js';
import {
  AudioDecodeError,
  AudioTooLongError,
  buildOpusHead,
  concatFloat,
  createStreamDecoder,
  decodeAudio,
  decodeWav,
  detectContainer,
  encodeWav,
  ffmpegDecoder,
  OggDemuxer,
  OggMuxer,
  OggOpusEncoder,
  oggCrc,
  resample,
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

  it('rejects non-Opus WebM natively', () => {
    const tracks = el(
      0x1654ae6b,
      el(0xae, Buffer.concat([el(0xd7, [1]), el(0x83, [2]), el(0x86, Buffer.from('A_VORBIS'))])),
    );
    const file = Buffer.concat([el(0x1a45dfa3, []), el(0x18538067, tracks, true)]);
    expect(() => createStreamDecoder('webm').push(file)).toThrow(UnsupportedAudioError);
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
});
