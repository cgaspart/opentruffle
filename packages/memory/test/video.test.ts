import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NonRetryableError } from '@opentruffle/kernel';
import { type AttachmentMeta, type AttachmentPut, JOB_TYPES } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import {
  ANALYSED_VIDEO_CAPTION,
  ffmpegVideoAnalyzer,
  formatDuration,
  frameTimes,
  type ProcessRun,
  parseDuration,
  type VideoAnalyzer,
} from '../src/index.js';
import { harness } from './helpers.js';

const VIDEO = 'd'.repeat(64);
const POSTER = 'e'.repeat(64);
const jpeg = (tag: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(tag)]);

function fakeWriter() {
  const puts: { bytes: Uint8Array; o: AttachmentPut | undefined }[] = [];
  return {
    puts,
    async put(bytes: Uint8Array, o?: AttachmentPut): Promise<AttachmentMeta> {
      puts.push({ bytes, o });
      return {
        id: POSTER,
        mime: o?.mime ?? 'image/jpeg',
        bytes: bytes.byteLength,
        filename: o?.filename ?? null,
        caption: o?.caption ?? null,
        thumb_id: null,
        created_at: 0,
      };
    },
    async putFile(): Promise<AttachmentMeta> {
      throw new Error('not used');
    },
    get: () => undefined,
  };
}

function insertVideo(h: ReturnType<typeof harness>, filename = 'IMG_0042.MOV', caption: string | null = null) {
  h.db
    .prepare(
      "INSERT INTO attachments(id, mime, bytes, filename, caption, created_at) VALUES (?, 'video/quicktime', 9, ?, ?, ?)",
    )
    .run(VIDEO, filename, caption, h.clock.now());
}

describe('video captions', () => {
  it('captions keyframes, transcribes the audio, stores a poster and indexes the transcript', async () => {
    const analyzed: { path: string; frames: number; audio: number }[] = [];
    const analyzer: VideoAnalyzer = {
      async analyze(path, o) {
        analyzed.push({ path, frames: o.frames, audio: o.maxAudioSeconds });
        return { frames: [jpeg('f1'), jpeg('f2'), jpeg('f3')], audio: Buffer.from('RIFFwav'), durationMs: 62_400 };
      },
    };
    const heard: string[] = [];
    const writer = fakeWriter();
    const h = harness({
      video: {
        analyzer,
        transcribe: async (audio, mime) => {
          heard.push(`${mime}:${audio.toString()}`);
          return '  Okay everyone, this is the lighthouse at Cabo da Roca —  the wind is unreal today. ';
        },
        attachments: () => writer,
        blobFile: (sha) => `/blobs/${sha}`,
      },
    });
    insertVideo(h);
    h.chat.on(
      (c) => c.system.includes('caption videos'),
      (c) => {
        expect(c.user).toContain('File name: IMG_0042.MOV');
        expect(c.user).toContain('Length: 1:02');
        expect(c.user).toContain('3 stills from the video');
        return 'A windy clifftop with a red-and-white lighthouse; a person films the waves below.';
      },
    );
    h.jobs.enqueue(JOB_TYPES.captionImage, { attachment_id: VIDEO });
    await h.jobs.drain();

    expect(analyzed).toEqual([{ path: `/blobs/${VIDEO}`, frames: 4, audio: 900 }]);
    expect(heard).toEqual(['audio/wav:RIFFwav']);
    const images = (h.chat.calls[0]!.req.messages[1]!.content as { type: string }[]).filter(
      (p) => p.type === 'image_url',
    );
    expect(images).toHaveLength(3);
    const row = h.db.prepare('SELECT caption, thumb_id FROM attachments WHERE id = ?').get(VIDEO) as {
      caption: string;
      thumb_id: string;
    };
    expect(row.caption).toBe(
      'Video (1:02): A windy clifftop with a red-and-white lighthouse; a person films the waves below.\n' +
        'Speech: “Okay everyone, this is the lighthouse at Cabo da Roca — the wind is unreal today.”',
    );
    expect(row.thumb_id).toBe(POSTER);
    expect(writer.puts).toHaveLength(1);
    expect(Buffer.from(writer.puts[0]!.bytes).toString('latin1')).toContain('f1');
    expect(writer.puts[0]!.o).toMatchObject({ mime: 'image/jpeg', filename: 'IMG_0042-poster.jpg' });
    expect(writer.puts[0]!.o?.caption).toMatch(/^Poster frame: /);
    // The whole transcript is searchable, not just the stored caption.
    const chunks = h.db.prepare("SELECT text FROM chunks WHERE owner_type = 'caption' AND owner_id = ?").all(VIDEO) as {
      text: string;
    }[];
    const text = chunks.map((c) => c.text).join('\n');
    expect(text).toContain('Transcript:');
    expect(text).toContain('Cabo da Roca');
    expect(text).toContain('lighthouse');
  });

  it('captions from frames alone without speech-to-text, and from speech alone without frames', async () => {
    const h = harness({
      video: {
        analyzer: {
          analyze: async (_p, o) => ({ frames: [jpeg('a')], audio: null, durationMs: o.frames ? 5000 : null }),
        },
        blobFile: (sha) => sha,
      },
    });
    insertVideo(h, 'clip.mp4');
    h.chat.on(
      (c) => c.system.includes('caption videos'),
      () => 'A cat on a sofa.',
    );
    expect(await h.memory.captioner.caption(VIDEO)).toBe('Video (0:05): A cat on a sofa.');

    const h2 = harness({
      video: {
        analyzer: { analyze: async () => ({ frames: [], audio: Buffer.from('wav'), durationMs: null }) },
        transcribe: async () => 'remember to buy oat milk',
        blobFile: (sha) => sha,
      },
    });
    insertVideo(h2);
    expect(await h2.memory.captioner.caption(VIDEO)).toBe('Video with speech.\nSpeech: “remember to buy oat milk”');
    expect(h2.chat.calls).toHaveLength(0);
  });

  it('analyses a video stored with a caption of its own and merges that caption in, once', async () => {
    let analyses = 0;
    const writer = fakeWriter();
    const h = harness({
      video: {
        analyzer: {
          analyze: async () => {
            analyses++;
            return { frames: [jpeg('a')], audio: Buffer.from('wav'), durationMs: 12_000 };
          },
        },
        transcribe: async () => 'here is the new box, recycled cardboard',
        attachments: () => writer,
        blobFile: (sha) => sha,
      },
    });
    insertVideo(h, 'packaging.mp4', 'Email attachment from Evino: new packaging');
    h.chat.on(
      (c) => c.system.includes('caption videos'),
      () => 'Hands unboxing a green wine carton.',
    );
    const caption = await h.memory.captioner.caption(VIDEO);
    expect(caption).toBe(
      'Video (0:12): Hands unboxing a green wine carton.\n' +
        'Speech: “here is the new box, recycled cardboard”\n' +
        'Email attachment from Evino: new packaging',
    );
    expect(ANALYSED_VIDEO_CAPTION.test(caption!)).toBe(true);
    expect(writer.puts).toHaveLength(1);
    const text = (
      h.db.prepare("SELECT text FROM chunks WHERE owner_type = 'caption' AND owner_id = ?").all(VIDEO) as {
        text: string;
      }[]
    )
      .map((c) => c.text)
      .join('\n');
    expect(text).toContain('Evino');
    expect(text).toContain('green wine carton');
    expect(text).toContain('recycled cardboard');
    // Already analysed: a second run (a re-queued job) does not analyse again.
    expect(await h.memory.captioner.caption(VIDEO)).toBe(caption);
    expect(analyses).toBe(1);

    // Without an analyser the supplied caption is kept and indexed.
    const off = harness({ video: { analyzer: null } });
    insertVideo(off, 'packaging.mp4', 'Email attachment from Evino: new packaging');
    expect(await off.memory.captioner.caption(VIDEO)).toBe('Email attachment from Evino: new packaging');
    expect(
      off.db.prepare("SELECT COUNT(*) AS n FROM chunks WHERE owner_type = 'caption' AND owner_id = ?").get(VIDEO),
    ).toEqual({ n: 1 });
  });

  it('keeps the frames caption when transcription fails, and skips videos when turned off', async () => {
    const h = harness({
      video: {
        analyzer: { analyze: async () => ({ frames: [jpeg('a')], audio: Buffer.from('wav'), durationMs: 1000 }) },
        transcribe: async () => {
          throw new Error('speech engine down');
        },
        blobFile: (sha) => sha,
      },
    });
    insertVideo(h);
    h.chat.on(
      (c) => c.system.includes('caption videos'),
      () => 'A dog on a beach.',
    );
    expect(await h.memory.captioner.caption(VIDEO)).toBe('Video (0:01): A dog on a beach.');
    expect(h.logs.some((l) => String(l.msg).includes('transcribing a video failed'))).toBe(true);

    const off = harness({ video: { analyzer: null } });
    insertVideo(off);
    expect(await off.memory.captioner.caption(VIDEO)).toBeNull();
  });
});

describe('ffmpeg video analyzer', () => {
  it('probes the duration, grabs evenly spaced frames and the audio track', async () => {
    const calls: { cmd: string; args: readonly string[] }[] = [];
    const run: ProcessRun = async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === 'ffprobe') return { code: 0, stdout: Buffer.from('8.000000\n'), stderr: '' };
      if (args.includes('-frames:v'))
        return { code: 0, stdout: jpeg(String(args[args.indexOf('-ss') + 1])), stderr: '' };
      return { code: 0, stdout: Buffer.alloc(44 + 32_000), stderr: '' };
    };
    const a = await ffmpegVideoAnalyzer({ run }).analyze('/v.mp4', { frames: 4, maxAudioSeconds: 60 });
    expect(a.durationMs).toBe(8000);
    expect(a.frames.map((f) => f.subarray(3).toString())).toEqual(['1', '3', '5', '7']);
    expect(a.audio).not.toBeNull();
    const audioCall = calls.find((c) => c.args.includes('-vn'))!;
    expect(audioCall.args).toEqual(expect.arrayContaining(['-ar', '16000', '-ac', '1', '-t', '60']));
  });

  it('falls back to ffmpeg for the duration, treats a bare WAV header as no audio, and reports a missing ffmpeg', async () => {
    const enoent = Object.assign(new Error('spawn ffprobe ENOENT'), { code: 'ENOENT' });
    const run: ProcessRun = async (cmd, args) => {
      if (cmd === 'ffprobe') throw enoent;
      if (args.includes('-hide_banner'))
        return { code: 1, stdout: Buffer.alloc(0), stderr: '  Duration: 00:01:02.50, start' };
      if (args.includes('-frames:v')) return { code: 0, stdout: jpeg('x'), stderr: '' };
      return { code: 0, stdout: Buffer.alloc(44), stderr: '' };
    };
    const a = await ffmpegVideoAnalyzer({ run }).analyze('/v.mp4', { frames: 2, maxAudioSeconds: 60 });
    expect(a.durationMs).toBe(62_500);
    expect(a.frames).toHaveLength(2);
    expect(a.audio).toBeNull();

    const none: ProcessRun = async () => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };
    await expect(
      ffmpegVideoAnalyzer({ run: none }).analyze('/v.mp4', { frames: 1, maxAudioSeconds: 0 }),
    ).rejects.toBeInstanceOf(NonRetryableError);
  });

  it('helpers', () => {
    expect(parseDuration('12.5\n')).toBe(12.5);
    expect(parseDuration('Duration: 01:00:01.00,')).toBe(3601);
    expect(parseDuration('nothing')).toBeNull();
    expect(frameTimes(null, 4)).toEqual([0]);
    expect(frameTimes(10, 2)).toEqual([2.5, 7.5]);
    expect(formatDuration(3_723_000)).toBe('1:02:03');
    expect(formatDuration(59_400)).toBe('0:59');
  });

  const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
  it.skipIf(!hasFfmpeg)('analyses a real clip with ffmpeg', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ot-video-'));
    try {
      const file = join(dir, 'clip.mp4');
      execFileSync('ffmpeg', [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=2:size=320x240:rate=10',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=2',
        '-shortest',
        '-pix_fmt',
        'yuv420p',
        file,
      ]);
      const a = await ffmpegVideoAnalyzer().analyze(file, { frames: 3, maxAudioSeconds: 30, frameSize: 160 });
      expect(a.durationMs).toBeGreaterThan(1500);
      expect(a.frames).toHaveLength(3);
      for (const f of a.frames) expect([...f.subarray(0, 2)]).toEqual([0xff, 0xd8]);
      expect(a.audio?.subarray(0, 4).toString('latin1')).toBe('RIFF');
      expect(a.audio!.length).toBeGreaterThan(44 + 32_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
