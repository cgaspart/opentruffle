import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nullLogger } from '@opentruffle/kernel';
import { JOB_TYPES, OtConfig } from '@opentruffle/shared';
import type { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { blobServePolicy, guessMime, http, parseByteRange } from '../src/index.js';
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
    // Already captioned (an app gave one): nothing to queue.
    await h.agent.attachments.put(new Uint8Array([1, 2, 3]), { mime: 'video/mp4', caption: 'Drone shot of a bay' });
    expect(h.jobs.list({ type: JOB_TYPES.captionImage })).toHaveLength(1);
    expect(guessMime('clip.mp4')).toBe('video/mp4');
    expect(guessMime('clip.mkv')).toBe('video/x-matroska');
    expect(blobServePolicy('video/quicktime')).toMatchObject({ inline: true, contentType: 'video/quicktime' });
  });

  it('queues long videos stored from disk without reading them into memory', async () => {
    const h = await setup();
    const dir = mkdtempSync(join(tmpdir(), 'ot-video-'));
    try {
      const src = join(dir, 'talk.webm');
      writeFileSync(src, Buffer.from('webm video bytes'));
      const meta = await h.agent.attachments.putFile(src, { mime: 'video/webm' });
      expect(h.jobs.list({ type: JOB_TYPES.captionImage }).map((j) => j.payload)).toEqual([{ attachment_id: meta.id }]);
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
    const multi = await app.request(`/attachments/${meta.id}`, { headers: { range: 'bytes=0-1,4-5' } });
    expect(multi.status).toBe(200);
  });

  it('parses byte ranges', () => {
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
