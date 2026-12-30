import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeClock, nullLogger } from '@opentruffle/kernel';
import { OtConfig } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { CustomModelError, createCustomModelCatalog } from '../src/custom-models.js';

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const REV_A = 'a'.repeat(40);
const REV_B = 'b'.repeat(40);

let tempDirs: string[] = [];
function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'ot-custom-models-'));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
  tempDirs = [];
});

function makeHfMock(fixtures: {
  search?: { id: string; lastModified?: string; gated?: boolean; tags?: string[] }[];
  revisions?: Record<string, { sha: string; gated?: boolean }>;
  trees?: Record<string, { type: string; path: string; size: number; lfs?: { oid: string; size: number } }[]>;
  files?: Record<string, Buffer>;
  failAfterBytes?: number;
  corruptFirstDownload?: boolean;
}) {
  let downloadCalls = 0;
  const rangeHeaders: (string | null)[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const u = new URL(url);
    if (u.pathname === '/api/models') {
      return new Response(JSON.stringify(fixtures.search ?? []), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    const revMatch = /^\/api\/models\/([^/]+\/[^/]+)\/revision\/main$/.exec(u.pathname);
    if (revMatch) {
      const info = fixtures.revisions?.[revMatch[1]!];
      if (!info) return new Response('not found', { status: 404 });
      return new Response(JSON.stringify(info), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    const treeMatch = /^\/api\/models\/([^/]+\/[^/]+)\/tree\/([0-9a-f]{40})$/.exec(u.pathname);
    if (treeMatch) {
      const tree = fixtures.trees?.[`${treeMatch[1]}@${treeMatch[2]}`] ?? [];
      return new Response(JSON.stringify(tree), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    const fileMatch = /^\/([^/]+\/[^/]+)\/resolve\/([0-9a-f]{40})\/(.+)$/.exec(u.pathname);
    if (fileMatch) {
      downloadCalls++;
      const key = `${fileMatch[1]}@${fileMatch[2]}/${decodeURIComponent(fileMatch[3]!)}`;
      const full = fixtures.files?.[key];
      if (!full) return new Response('missing', { status: 404 });
      const headers = new Headers(init?.headers);
      const range = headers.get('range');
      rangeHeaders.push(range);

      const payload =
        fixtures.corruptFirstDownload && downloadCalls === 1 ? Buffer.from('X'.repeat(full.byteLength)) : full;

      let start = 0;
      if (range) {
        const rm = /^bytes=(\d+)-$/.exec(range);
        if (rm) start = Number(rm[1]);
      }
      const slice = payload.subarray(start);
      const cutAt = fixtures.failAfterBytes !== undefined && downloadCalls === 1 ? fixtures.failAfterBytes : null;
      let sentFirst = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (cutAt !== null) {
            if (!sentFirst) {
              sentFirst = true;
              controller.enqueue(slice.subarray(0, cutAt));
              return;
            }
            controller.error(new Error('simulated connection reset'));
            return;
          }
          controller.enqueue(slice);
          controller.close();
        },
      });
      if (start > 0) {
        return new Response(body, {
          status: 206,
          headers: {
            'content-range': `bytes ${start}-${payload.byteLength - 1}/${payload.byteLength}`,
            etag: '"etag-v1"',
          },
        });
      }
      return new Response(body, {
        status: 200,
        headers: { 'content-length': String(payload.byteLength), etag: '"etag-v1"' },
      });
    }
    return new Response(`unexpected url ${url}`, { status: 404 });
  };
  return { fetchFn, getCalls: () => downloadCalls, getRanges: () => rangeHeaders };
}

describe('custom model discovery, resumable download and separate inventory', () => {
  it('resolves the latest compatible trusted Mistral GGUF, pins full commit SHA, downloads, verifies and keeps manifest.json untouched', async () => {
    const dataDir = makeTempDir();
    const profileManifestPath = join(dataDir, 'models', 'manifest.json');
    mkdirSync(join(dataDir, 'models'), { recursive: true });
    writeFileSync(profileManifestPath, '{"version":1,"profile":"standard","files":[],"updated_at":1}\n');

    const weights = Buffer.from('GGUF-mistral-small-3.1-payload-'.repeat(200));
    const digest = sha256(weights);
    const mock = makeHfMock({
      search: [
        { id: 'randomuser/Mistral-Untrusted-GGUF', lastModified: '2026-12-20T00:00:00Z', tags: ['gguf'] },
        { id: 'bartowski/Mistral-Small-3.1-24B-Instruct-GGUF', lastModified: '2026-12-18T00:00:00Z', tags: ['gguf'] },
      ],
      revisions: {
        'bartowski/Mistral-Small-3.1-24B-Instruct-GGUF': { sha: REV_A },
      },
      trees: {
        [`bartowski/Mistral-Small-3.1-24B-Instruct-GGUF@${REV_A}`]: [
          {
            type: 'file',
            path: 'Mistral-Small-3.1-24B-Q8_0.gguf',
            size: weights.byteLength + 100,
            lfs: { oid: sha256('other'), size: weights.byteLength + 100 },
          },
          {
            type: 'file',
            path: 'Mistral-Small-3.1-24B-Q4_K_M.gguf',
            size: weights.byteLength,
            lfs: { oid: digest, size: weights.byteLength },
          },
        ],
      },
      files: {
        [`bartowski/Mistral-Small-3.1-24B-Instruct-GGUF@${REV_A}/Mistral-Small-3.1-24B-Q4_K_M.gguf`]: weights,
      },
    });

    const clock = createFakeClock(1_700_000_000_000);
    const catalog = createCustomModelCatalog({
      dataDir,
      config: OtConfig.parse({ data_dir: dataDir, hardware: 'strix-128' }),
      clock,
      log: nullLogger,
      fetch: mock.fetchFn,
      freeDiskBytes: () => 500 * 1024 ** 3,
      reserveFreeBytes: 1024,
    });

    const candidate = await catalog.discover('download the latest mistral model');
    expect(candidate.repo).toBe('bartowski/Mistral-Small-3.1-24B-Instruct-GGUF');
    expect(candidate.trusted).toBe(true);
    expect(candidate.compatible).toBe(true);
    expect(candidate.revision).toBe(REV_A);
    expect(candidate.quantization).toBe('Q4_K_M');
    expect(candidate.sha256).toBe(digest);

    const phases: string[] = [];
    const entry = await catalog.download(candidate, { budgetBytes: 100 * 1024 ** 3 }, (p) => phases.push(p.phase));
    expect(entry.verified).toBe(true);
    expect(entry.sha256).toBe(digest);
    expect(phases).toContain('downloading');
    expect(phases).toContain('verifying');
    expect(phases).toContain('done');

    // Profile manifest.json is completely untouched!
    expect(readFileSync(profileManifestPath, 'utf8')).toContain('"profile":"standard"');
    // Custom inventory holds the model and verifies cleanly.
    expect(catalog.list()).toHaveLength(1);
    expect(await catalog.verify()).toEqual({ ok: true, problems: [] });

    // Re-discovering reports already_downloaded and skips re-transfer.
    const second = await catalog.discover('mistral');
    expect(second.already_downloaded).toBe(true);
    expect(second.existing_entry_id).toBe(entry.id);
    const callsBefore = mock.getCalls();
    await catalog.download(second);
    expect(mock.getCalls()).toBe(callsBefore);
  });

  it('resumes an interrupted download via HTTP Range and verifies SHA-256', async () => {
    const dataDir = makeTempDir();
    const weights = Buffer.from('0123456789abcdef'.repeat(512));
    const digest = sha256(weights);
    const mock = makeHfMock({
      revisions: { 'mistralai/Mistral-GGUF': { sha: REV_B } },
      trees: {
        [`mistralai/Mistral-GGUF@${REV_B}`]: [
          {
            type: 'file',
            path: 'mistral-Q4_K_M.gguf',
            size: weights.byteLength,
            lfs: { oid: digest, size: weights.byteLength },
          },
        ],
      },
      files: {
        [`mistralai/Mistral-GGUF@${REV_B}/mistral-Q4_K_M.gguf`]: weights,
      },
      failAfterBytes: 1024,
    });

    const catalog = createCustomModelCatalog({
      dataDir,
      config: OtConfig.parse({ data_dir: dataDir }),
      clock: {
        now: () => 1_700_000_000_000,
        setTimeout: (fn) => {
          queueMicrotask(fn);
          return () => {};
        },
      },
      log: nullLogger,
      fetch: mock.fetchFn,
      retryDelayMs: 1,
      freeDiskBytes: () => 100 * 1024 ** 3,
      reserveFreeBytes: 1024,
    });

    const candidate = await catalog.discover('mistralai/Mistral-GGUF');
    const entry = await catalog.download(candidate);
    expect(mock.getCalls()).toBe(2);
    expect(mock.getRanges()).toEqual([null, 'bytes=1024-']);
    expect(entry.sha256).toBe(digest);
    expect(entry.bytes).toBe(weights.byteLength);
  });

  it('retries from scratch on checksum mismatch and enforces storage budget and reserved disk space', async () => {
    const dataDir = makeTempDir();
    const weights = Buffer.from('valid-model-weights-'.repeat(100));
    const digest = sha256(weights);
    const mock = makeHfMock({
      revisions: { 'mistralai/Mistral-GGUF': { sha: REV_A } },
      trees: {
        [`mistralai/Mistral-GGUF@${REV_A}`]: [
          {
            type: 'file',
            path: 'm-Q4_K_M.gguf',
            size: weights.byteLength,
            lfs: { oid: digest, size: weights.byteLength },
          },
        ],
      },
      files: { [`mistralai/Mistral-GGUF@${REV_A}/m-Q4_K_M.gguf`]: weights },
      corruptFirstDownload: true,
    });

    const catalog = createCustomModelCatalog({
      dataDir,
      config: OtConfig.parse({ data_dir: dataDir }),
      clock: createFakeClock(1000),
      log: nullLogger,
      fetch: mock.fetchFn,
      freeDiskBytes: () => 100 * 1024 ** 3,
      reserveFreeBytes: 1024,
    });
    const candidate = await catalog.discover('mistralai/Mistral-GGUF');

    // Budget exceeded fails before transfer.
    await expect(catalog.download(candidate, { budgetBytes: 10 })).rejects.toThrow(CustomModelError);
    expect(mock.getCalls()).toBe(0);

    // Disk full fails before transfer.
    const fullDiskCatalog = createCustomModelCatalog({
      dataDir,
      config: OtConfig.parse({ data_dir: dataDir }),
      clock: createFakeClock(1000),
      log: nullLogger,
      fetch: mock.fetchFn,
      freeDiskBytes: () => 500,
      reserveFreeBytes: 1024,
    });
    await expect(fullDiskCatalog.download(candidate)).rejects.toMatchObject({ code: 'disk_full' });

    // Corrupted first download automatically retries cleanly and succeeds on pass 2.
    const entry = await catalog.download(candidate, { budgetBytes: 10 * 1024 ** 2 });
    expect(mock.getCalls()).toBe(2);
    expect(entry.sha256).toBe(digest);
    expect(catalog.remove(entry.id)).toBe(true);
    expect(existsSync(join(dataDir, 'models', entry.local_path))).toBe(false);
    expect(catalog.list()).toHaveLength(0);
  });

  it('flags gated repos, untrusted publishers, and incompatible format substitutions', async () => {
    const dataDir = makeTempDir();
    const weights = Buffer.from('tiny-gguf');
    const mock = makeHfMock({
      search: [
        { id: 'mistralai/Mistral-New-Safetensors', lastModified: '2026-12-25T00:00:00Z' },
        { id: 'bartowski/Mistral-Older-GGUF', lastModified: '2026-12-20T00:00:00Z', tags: ['gguf'] },
      ],
      revisions: {
        'mistralai/Mistral-New-Safetensors': { sha: REV_A },
        'bartowski/Mistral-Older-GGUF': { sha: REV_B, gated: true },
      },
      trees: {
        [`mistralai/Mistral-New-Safetensors@${REV_A}`]: [{ type: 'file', path: 'model.safetensors', size: 1024 }],
        [`bartowski/Mistral-Older-GGUF@${REV_B}`]: [
          {
            type: 'file',
            path: 'older-Q4_K_M.gguf',
            size: weights.byteLength,
            lfs: { oid: sha256(weights), size: weights.byteLength },
          },
        ],
      },
    });
    const catalog = createCustomModelCatalog({
      dataDir,
      config: OtConfig.parse({ data_dir: dataDir }),
      clock: createFakeClock(1000),
      log: nullLogger,
      fetch: mock.fetchFn,
    });
    const c = await catalog.discover('mistral');
    expect(c.gated).toBe(true);
    expect(c.compatible).toBe(false);
    expect(c.compatibility_note).toMatch(/safetensors/i);
  });
});
