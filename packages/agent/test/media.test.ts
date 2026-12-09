import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { nullLogger } from '@opentruffle/kernel';
import { JOB_TYPES, OtConfig } from '@opentruffle/shared';
import type { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_ATTACHMENT_BYTES } from '../src/attachments.js';
import { blobServePolicy, guessMime, http, MAX_OPEN_RANGE_BYTES, parseByteRange } from '../src/index.js';
import { type Harness, harness } from './helpers.js';

let h: Harness | undefined;
let app: Hono;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function setup() {
  h = await harness();
  app = http({
    db: h.db,
    bus: h.bus,
    jobs: h.jobs,
    clock: h.clock,
    log: nullLogger,
    settings: h.settings,
    config: OtConfig.parse({}),
    chat: h.chat,
    blobsDir: h.blobsDir,
  });
  return h;
}

describe('videos', () => {
  it('queues a caption (keyframes + transcript) for uploaded videos, once', async () => {
    const h = await setup();
    const clip = await h.agent.attachments.put(new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]), {
      filename: 'IMG_0042.MOV',
    });
    expect(clip.mime).toBe('video/quicktime');
    const jobs = h.jobs.list({ type: JOB_TYPES.captionImage });
    expect(jobs.map((j) => j.payload)).toEqual([{ attachment_id: clip.id }]);
    // Stored again: the job is deduplicated.
    await h.agent.attachments.put(new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]), { filename: 'again.mov' });
    expect(h.jobs.list({ type: JOB_TYPES.captionImage })).toHaveLength(1);
    expect(guessMime('clip.mp4')).toBe('video/mp4');
    expect(guessMime('clip.mkv')).toBe('video/x-matroska');
    expect(blobServePolicy('video/quicktime')).toMatchObject({ inline: true, contentType: 'video/quicktime' });
  });

  it('still analyses videos stored with a caption of their own (apps, mail)', async () => {
    const h = await setup();
    const mp4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
    const mailed = await h.agent.attachments.put(mp4, {
      mime: 'video/mp4',
      filename: 'packaging.mp4',
      caption: 'Email attachment from Evino: new packaging',
    });
    expect(mailed.caption).toBe('Email attachment from Evino: new packaging');
    expect(h.jobs.list({ type: JOB_TYPES.captionImage }).map((j) => j.payload)).toEqual([{ attachment_id: mailed.id }]);
  });

  it('rejects video files without valid MP4/MOV or WebM/MKV magic bytes before queueing ffmpeg captioning (N-CR-2)', async () => {
    const h = await setup();
    const hls = new TextEncoder().encode('#EXTM3U\n#EXT-X-VERSION:3\nhttp://127.0.0.1:7300/secret\n');
    await h.agent.attachments.put(hls, { mime: 'video/mp4', filename: 'evil.mp4' });
    await h.agent.attachments.put(new TextEncoder().encode('ffconcat version 1.0\nfile /etc/passwd\n'), {
      mime: 'video/webm',
      filename: 'evil.webm',
    });
    // Cross-container mismatch: EBML header claiming video/mp4 is also rejected.
    await h.agent.attachments.put(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02, 0x03, 0x04]), {
      mime: 'video/mp4',
      filename: 'mismatch.mp4',
    });
    expect(h.jobs.list({ type: JOB_TYPES.captionImage })).toEqual([]);
  });

  it('queues long videos stored from disk without reading them into memory', async () => {
    const h = await setup();
    const dir = mkdtempSync(join(tmpdir(), 'ot-video-'));
    try {
      const src = join(dir, 'talk.webm');
      writeFileSync(src, Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]));
      const meta = await h.agent.attachments.putFile(src, { mime: 'video/webm' });
      expect(h.jobs.list({ type: JOB_TYPES.captionImage }).map((j) => j.payload)).toEqual([{ attachment_id: meta.id }]);

      // Disguised non-EBML file via putFile does not queue captioning.
      const fake = join(dir, 'fake.webm');
      writeFileSync(fake, Buffer.from('#EXTM3U\nhttp://127.0.0.1:7300/\n'));
      await h.agent.attachments.putFile(fake, { mime: 'video/webm' });
      expect(h.jobs.list({ type: JOB_TYPES.captionImage })).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serves byte ranges so Safari can play attachments', async () => {
    const h = await setup();
    const bytes = new TextEncoder().encode('0123456789');
    const meta = await h.agent.attachments.put(bytes, { mime: 'video/mp4', caption: 'x' });
    const full = await app.request(`/attachments/${meta.id}`);
    expect(full.status).toBe(200);
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    const part = await app.request(`/attachments/${meta.id}`, { headers: { range: 'bytes=2-5' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe('bytes 2-5/10');
    expect(part.headers.get('content-length')).toBe('4');
    expect(part.headers.get('content-type')).toBe('video/mp4');
    expect(await part.text()).toBe('2345');
    const tail = await app.request(`/attachments/${meta.id}`, { headers: { range: 'bytes=-3' } });
    expect(await tail.text()).toBe('789');
    const open = await app.request(`/attachments/${meta.id}`, { headers: { range: 'bytes=7-' } });
    expect(await open.text()).toBe('789');
    const bad = await app.request(`/attachments/${meta.id}`, { headers: { range: 'bytes=20-30' } });
    expect(bad.status).toBe(416);
    expect(bad.headers.get('content-range')).toBe('bytes */10');
    expect(bad.headers.get('cache-control')).toBe('no-store');
    const multi = await app.request(`/attachments/${meta.id}`, { headers: { range: 'bytes=0-1,4-5' } });
    expect(multi.status).toBe(200);
  });

  it('serves huge blobs from disk: HEAD reads nothing, ranges read only their span', async () => {
    const h = await setup();
    // A sparse 3 GiB video (past MAX_ATTACHMENT_BYTES and readFileSync's 2 GiB limit).
    const size = 3 * 1024 ** 3;
    expect(size).toBeGreaterThan(MAX_ATTACHMENT_BYTES);
    const id = 'f'.repeat(64);
    const path = h.agent.attachments.path(id);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, Buffer.from('ftyp'));
    truncateSync(path, size);
    h.db
      .prepare(
        "INSERT INTO attachments(id, mime, bytes, filename, created_at) VALUES (?, 'video/mp4', ?, 'big.mp4', 0)",
      )
      .run(id, size);
    const before = process.memoryUsage().arrayBuffers;

    const probe = await app.request(`/attachments/${id}`, { method: 'HEAD' });
    expect(probe.status).toBe(200);
    expect(probe.headers.get('content-type')).toBe('video/mp4');
    expect(probe.headers.get('content-length')).toBe(String(size));
    expect(probe.body).toBeNull();

    // Open-ended ranges are cut so the player pages through the file.
    const first = await app.request(`/attachments/${id}`, { headers: { range: 'bytes=0-' } });
    expect(first.status).toBe(206);
    expect(first.headers.get('content-range')).toBe(`bytes 0-${MAX_OPEN_RANGE_BYTES - 1}/${size}`);
    const firstBytes = new Uint8Array(await first.arrayBuffer());
    expect(firstBytes.byteLength).toBe(MAX_OPEN_RANGE_BYTES);
    expect(Buffer.from(firstBytes.subarray(0, 4)).toString()).toBe('ftyp');

    const tail = await app.request(`/attachments/${id}`, { headers: { range: `bytes=${size - 2}-${size + 10}` } });
    expect(tail.status).toBe(206);
    expect(tail.headers.get('content-range')).toBe(`bytes ${size - 2}-${size - 1}/${size}`);
    expect(new Uint8Array(await tail.arrayBuffer())).toEqual(new Uint8Array([0, 0]));

    // The full body is a stream: answering does not read the file.
    const full = await app.request(`/attachments/${id}`);
    expect(full.status).toBe(200);
    expect(full.headers.get('content-length')).toBe(String(size));
    expect(full.body).toBeInstanceOf(ReadableStream);
    await full.body!.cancel();
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(MAX_ATTACHMENT_BYTES);

    rmSync(path, { force: true });
    const gone = await app.request(`/attachments/${id}`);
    expect(gone.status).toBe(404);
  });

  it('parses byte ranges', () => {
    expect(parseByteRange('bytes=0-', 100, 10)).toEqual({ start: 0, end: 9 });
    expect(parseByteRange('bytes=95-', 100, 10)).toEqual({ start: 95, end: 99 });
    expect(parseByteRange('bytes=0-50', 100, 10)).toEqual({ start: 0, end: 50 });
    expect(parseByteRange('bytes=0-0', 5)).toEqual({ start: 0, end: 0 });
    expect(parseByteRange('bytes=3-99', 5)).toEqual({ start: 3, end: 4 });
    expect(parseByteRange('bytes=-99', 5)).toEqual({ start: 0, end: 4 });
    expect(parseByteRange('bytes=-0', 5)).toBe('unsatisfiable');
    expect(parseByteRange('bytes=5-', 5)).toBe('unsatisfiable');
    expect(parseByteRange('bytes=4-2', 5)).toBeNull();
    expect(parseByteRange('items=0-1', 5)).toBeNull();
    expect(parseByteRange('bytes=-', 5)).toBeNull();
  });
});
