import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { BuiltinApp } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { BundleError, parseBundle, safeEntryPath, storeBundle, uploadedBundleDir } from '../src/bundle-upload.js';
import { type AppsModule, http } from '../src/index.js';
import { apps, type Harness, harness } from './helpers.js';

/** A minimal ustar writer for test archives (type: '0' file, '5' dir, '2' symlink). */
function tar(entries: { name: string; data?: string; type?: string; link?: string }[]): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.data ?? '');
    const h = Buffer.alloc(512);
    h.write(e.name, 0, 100, 'utf8');
    h.write('0000644\0', 100);
    h.write('0000000\0', 108);
    h.write('0000000\0', 116);
    h.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
    h.write('00000000000\0', 136);
    h.write('        ', 148);
    h.write(e.type ?? '0', 156);
    if (e.link) h.write(e.link, 157, 100);
    h.write('ustar\0', 257);
    h.write('00', 263);
    const sum = h.reduce((a, b) => a + b, 0);
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

const MANIFEST = [
  'manifest_version: 1',
  'bundle_id: dev.example.uploaded',
  'name: Uploaded App',
  'version: 1.2.3',
  'requires_internet: false',
  'background: { command: ["true"], default_schedule: { kind: interval, every: 1h } }',
].join('\n');

let h: Harness | undefined;
let m: AppsModule | undefined;
afterEach(async () => {
  await m?.close();
  h?.cleanup();
  m = undefined;
  h = undefined;
});

describe('app bundle uploads', () => {
  it('rejects unsafe paths and non-regular entries', () => {
    expect(safeEntryPath('./a/b.txt')).toBe('a/b.txt');
    expect(safeEntryPath('./')).toBeNull();
    expect(() => safeEntryPath('/etc/passwd')).toThrow(BundleError);
    expect(() => safeEntryPath('a/../../x')).toThrow(/escapes/);
    expect(() => parseBundle(tar([{ name: 'link', type: '2', link: '/etc/passwd' }]))).toThrow(/links/);
    expect(() => parseBundle(tar([{ name: '../evil', data: 'x' }]))).toThrow(/escapes/);
    expect(() => parseBundle(Buffer.from('not a tar archive'.padEnd(1024, 'x')))).toThrow(BundleError);
  });

  it('unpacks a gzipped bundle by content hash and installs it as kind upload (dev mode)', async () => {
    h = harness({ dev: true });
    const archive = gzipSync(
      tar([
        { name: 'app/', type: '5' },
        { name: 'app/opentruffle.app.yaml', data: MANIFEST },
        { name: 'app/main.py', data: 'print("hi")' },
      ]),
    );
    const appsDir = join(h.dataDir, 'apps');
    const up = storeBundle(appsDir, archive);
    expect(up).toMatchObject({ kind: 'upload', bundle_id: 'dev.example.uploaded', version: '1.2.3', files: 2 });
    expect(up.source).toBe(`upload:${up.sha256}`);
    const dir = uploadedBundleDir(appsDir, up.source);
    expect(dir && readFileSync(join(dir, 'main.py'), 'utf8')).toBe('print("hi")');
    // Idempotent per content hash.
    expect(storeBundle(appsDir, archive).sha256).toBe(up.sha256);

    m = apps(h);
    const s = await m.install({ source: up.source, kind: 'upload' });
    const done = await m.installer.settled(s.id);
    expect(done?.error).toBeNull();
    expect(m.repo.app('dev.example.uploaded')).toBeTruthy();
    // The upload stays reusable after the staging copy moved into place.
    expect(existsSync(join(dir!, 'opentruffle.app.yaml'))).toBe(true);
  });

  it('refuses uploaded code as a host process outside dev mode', async () => {
    h = harness({ dev: false });
    const up = storeBundle(join(h.dataDir, 'apps'), tar([{ name: 'opentruffle.app.yaml', data: MANIFEST }]));
    m = apps(h);
    const s = await m.install({ source: up.source });
    expect((await m.installer.settled(s.id))?.error).toBe(
      'uploaded apps run in a container, but Podman is not available',
    );
  });

  it('refuses the unpacked upload given as a local path outside dev mode', async () => {
    h = harness({ dev: false });
    const appsDir = join(h.dataDir, 'apps');
    const up = storeBundle(appsDir, tar([{ name: 'opentruffle.app.yaml', data: MANIFEST }]));
    const dir = uploadedBundleDir(appsDir, up.source)!;
    m = apps(h);
    // Without Podman an explicit local path runs as a host process; the folder an upload was
    // unpacked into must not count as one.
    for (const req of [{ source: dir }, { source: dir, kind: 'local' as const }, { source: `file://${dir}` }]) {
      const s = await m.install(req);
      const done = await m.installer.settled(s.id);
      expect(done, JSON.stringify(req)).toMatchObject({ status: 'error' });
      expect(done?.error).toMatch(/inside opentruffle's data directory/);
    }
    expect(m.repo.app('dev.example.uploaded')).toBeFalsy();
  });

  it('serves POST /apps/bundles with media type and size checks', async () => {
    h = harness();
    m = apps(h);
    const routes = http({ ...h, apps: m });
    const body = tar([{ name: 'opentruffle.app.yaml', data: MANIFEST }]);
    const wrongType = await routes.request('/apps/bundles', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    expect(wrongType.status).toBe(415);
    const ok = await routes.request('/apps/bundles', {
      method: 'POST',
      headers: { 'content-type': 'application/x-tar' },
      body,
    });
    expect(ok.status).toBe(201);
    expect(await ok.json()).toMatchObject({ kind: 'upload', bundle_id: 'dev.example.uploaded' });
    const bad = await routes.request('/apps/bundles', {
      method: 'POST',
      headers: { 'content-type': 'application/x-tar' },
      body: tar([{ name: 'README.md', data: 'no manifest' }]),
    });
    expect(bad.status).toBe(400);
  });
});

describe('built-in discover hook', () => {
  it('indexes what discover returns and falls back to foreground when it fails', async () => {
    let fail = false;
    const tool = (name: string) => ({
      name,
      description: name,
      inputSchema: { type: 'object' },
      annotations: { readOnlyHint: true },
      execute: async () => ({ content: name }),
    });
    const builtin: BuiltinApp = {
      manifest: {
        manifest_version: 1,
        bundle_id: 'dev.opentruffle.test.remote',
        name: 'Remote',
        connections: 'single',
        requires_internet: false,
      },
      foreground: () => [tool('cached_tool')],
      async discover() {
        if (fail) throw new Error('offline');
        return [tool('cached_tool'), tool('fresh_tool')];
      },
    };
    h = harness({ builtinApps: [builtin] });
    m = apps(h);
    const s = await m.install({ source: 'dev.opentruffle.test.remote' });
    await m.installer.settled(s.id);
    const conn = m.repo.connections('dev.opentruffle.test.remote')[0]!;
    expect((await m.discoverTools(conn.id)).map((t) => t.name).sort()).toEqual(['cached_tool', 'fresh_tool']);
    fail = true;
    expect((await m.discoverTools(conn.id)).map((t) => t.name)).toEqual(['cached_tool']);
  });
});
