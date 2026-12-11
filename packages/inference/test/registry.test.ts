import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EMBED_ENGINE_DEFAULTS, ModelManifest, type PullProgress } from '@opentruffle/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createModelRegistryControl,
  DEFAULT_ASSET_DIGESTS,
  DEFAULT_REVISIONS,
  globToRegExp,
  modelSourcesFor,
  RegistryError,
} from '../src/index.js';
import { deps, handlerFetch } from './helpers.js';

const HF = 'https://hf.test';
const GH = 'https://api.gh.test';
const DL = 'https://dl.gh.test';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const gitOid = (b: Buffer) => createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex');
const bytes = (seed: string, n: number) => Buffer.from(seed.repeat(Math.ceil(n / seed.length)).slice(0, n));

interface HubFile {
  data: Buffer;
  /** Stored in LFS (sha256 published) or as a plain git blob (sha1 oid). */
  lfs: boolean;
  /** Published sha256 that does not match the content (corrupt mirror). */
  wrongSha?: boolean;
}

/** A fake Hugging Face Hub + GitHub releases server with Range support and fault injection. */
function fakeHub() {
  const repos = new Map<string, { sha: string; commits: Set<string>; files: Map<string, HubFile> }>();
  const releases = new Map<string, Map<string, { data: Buffer; digest: boolean }>>();
  const log: { method: string; url: string; range?: string; auth?: string }[] = [];
  /** Remaining one-shot faults per URL path suffix. */
  const cutAfter = new Map<string, number>();
  const corruptOnce = new Set<string>();
  let ignoreRange = false;
  let treePageSize = 3;

  const repo = (name: string, sha: string, files: Record<string, HubFile>) =>
    repos.set(name, { sha, commits: new Set([sha]), files: new Map(Object.entries(files)) });
  /** Move the branch head to a new commit (older commits stay reachable). */
  const advance = (name: string, sha: string) => {
    const r = repos.get(name) as { sha: string; commits: Set<string> };
    r.sha = sha;
    r.commits.add(sha);
  };

  function body(data: Buffer, req: Request, cut?: number): ReadableStream<Uint8Array> {
    let sent = 0;
    return new ReadableStream({
      async pull(c) {
        await new Promise((r) => setImmediate(r));
        if (req.signal.aborted) {
          c.error(new DOMException('This operation was aborted', 'AbortError'));
          return;
        }
        if (cut !== undefined && sent >= cut) {
          c.error(new TypeError('terminated: other side closed'));
          return;
        }
        if (sent >= data.length) {
          c.close();
          return;
        }
        const end = Math.min(data.length, sent + 64, cut ?? Number.POSITIVE_INFINITY);
        c.enqueue(new Uint8Array(data.subarray(sent, end)));
        sent = end;
      },
    });
  }

  function serveFile(req: Request, key: string, full: Buffer): Response {
    let data = full;
    if (corruptOnce.delete(key)) data = Buffer.from(full.map((b) => b ^ 0xff));
    const range = req.headers.get('range');
    const m = range && !ignoreRange ? /bytes=(\d+)-/.exec(range) : null;
    const cut = cutAfter.get(key);
    if (cut !== undefined) cutAfter.delete(key);
    if (m) {
      const from = Number(m[1]);
      if (from >= data.length) return new Response('range not satisfiable', { status: 416 });
      return new Response(body(data.subarray(from), req, cut), {
        status: 206,
        headers: { 'content-range': `bytes ${from}-${data.length - 1}/${data.length}` },
      });
    }
    return new Response(body(data, req, cut), { status: 200 });
  }

  async function handle(req: Request): Promise<Response> {
    if (req.signal.aborted) throw new DOMException('This operation was aborted', 'AbortError');
    const url = new URL(req.url);
    log.push({
      method: req.method,
      url: req.url,
      ...(req.headers.get('range') ? { range: req.headers.get('range') as string } : {}),
      ...(req.headers.get('authorization') ? { auth: req.headers.get('authorization') as string } : {}),
    });
    const path = decodeURIComponent(url.pathname);
    if (url.origin === HF) {
      let m = /^\/api\/models\/(.+)\/revision\/(.+)$/.exec(path);
      if (m) {
        const r = repos.get(m[1] as string);
        return r
          ? Response.json({ id: m[1], sha: r.sha })
          : Response.json({ error: 'Repository not found' }, { status: 404 });
      }
      m = /^\/api\/models\/(.+)\/tree\/([0-9a-f]{40})$/.exec(path);
      if (m) {
        const r = repos.get(m[1] as string);
        if (!r?.commits.has(m[2] as string)) return Response.json({ error: 'Revision not found' }, { status: 404 });
        const all = [...r.files.entries()].map(([p, f]) => ({
          type: 'file',
          path: p,
          size: f.data.length,
          oid: gitOid(
            f.lfs ? Buffer.from(`version https://git-lfs.github.com/spec/v1\noid sha256:${sha256(f.data)}`) : f.data,
          ),
          ...(f.lfs
            ? { lfs: { oid: f.wrongSha ? 'f'.repeat(64) : sha256(f.data), size: f.data.length, pointerSize: 134 } }
            : {}),
        }));
        const dirs = [...new Set([...r.files.keys()].filter((p) => p.includes('/')).map((p) => p.split('/')[0]))].map(
          (d) => ({ type: 'directory', path: d, size: 0, oid: '0'.repeat(40) }),
        );
        const entries = [...dirs, ...all];
        const page = Number(url.searchParams.get('cursor') ?? '0');
        const slice = entries.slice(page * treePageSize, (page + 1) * treePageSize);
        const headers: Record<string, string> = {};
        if ((page + 1) * treePageSize < entries.length) {
          headers.link = `<${url.pathname}?recursive=true&cursor=${page + 1}>; rel="next"`;
        }
        return Response.json(slice, { headers });
      }
      m = /^\/(.+?\/[^/]+)\/resolve\/([0-9a-f]{40})\/(.+)$/.exec(path);
      if (m) {
        const r = repos.get(m[1] as string);
        const f = r?.files.get(m[3] as string);
        if (!r?.commits.has(m[2] as string) || !f) return new Response('Entry not found', { status: 404 });
        return serveFile(req, m[3] as string, f.data);
      }
    }
    if (url.origin === GH) {
      const m = /^\/repos\/(.+)\/releases\/tags\/(.+)$/.exec(path);
      const rel = m ? releases.get(m[2] as string) : undefined;
      if (!m || !rel) return Response.json({ message: 'Not Found' }, { status: 404 });
      return Response.json({
        tag_name: m[2],
        assets: [...rel.entries()].map(([name, a]) => ({
          name,
          size: a.data.length,
          digest: a.digest ? `sha256:${sha256(a.data)}` : null,
          browser_download_url: `${DL}/${m[2]}/${name}`,
        })),
      });
    }
    if (url.origin === DL) {
      const [, tag, name] = path.split('/');
      const a = releases.get(tag as string)?.get(name as string);
      if (!a) return new Response('Not Found', { status: 404 });
      return serveFile(req, name as string, a.data);
    }
    return new Response('no route', { status: 404 });
  }

  return {
    repos,
    releases,
    log,
    cutAfter,
    corruptOnce,
    repo,
    advance,
    handle,
    setIgnoreRange: (v: boolean) => {
      ignoreRange = v;
    },
    setTreePageSize: (n: number) => {
      treePageSize = n;
    },
    downloads: () => log.filter((l) => l.url.includes('/resolve/') || l.url.startsWith(DL)),
  };
}

/** Follow `main` on every repo the lean profile pulls (instead of DEFAULT_REVISIONS). */
const TRACK_MAIN = { 'unsloth/Qwen4-35B-A3B-GGUF': 'main', [EMBED_ENGINE_DEFAULTS.hfRepo]: 'main' };

const CORE = {
  q4a: 'UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf',
  q4b: 'UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf',
  q6: 'UD-Q6_K_XL/Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00002.gguf',
};

function populate(hub: ReturnType<typeof fakeHub>) {
  hub.repo('unsloth/Qwen4-35B-A3B-GGUF', SHA_A, {
    [CORE.q4a]: { data: bytes('core-q4-part-one|', 1500), lfs: true },
    [CORE.q4b]: { data: bytes('core-q4-part-two|', 900), lfs: true },
    [CORE.q6]: { data: bytes('q6|', 100), lfs: true },
    'mmproj-BF16.gguf': { data: bytes('mmproj|', 700), lfs: true },
    'README.md': { data: Buffer.from('# readme\n'), lfs: false },
  });
  hub.repo(EMBED_ENGINE_DEFAULTS.hfRepo, SHA_A, {
    // A small file stored as a plain git blob: verified against its SHA-1 oid.
    [EMBED_ENGINE_DEFAULTS.filename]: { data: bytes('embed|', 300), lfs: false },
    'harrier-oss-v1-0.6b.Q4_K_M.gguf': { data: bytes('other|', 50), lfs: true },
  });
  hub.releases.set(
    'asr-models',
    new Map([
      ['sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2', { data: bytes('parakeet-archive|', 400), digest: true }],
      ['ten-vad.onnx', { data: bytes('vad|', 120), digest: false }],
    ]),
  );
  hub.releases.set(
    'tts-models',
    new Map([['kokoro-multi-lang-v1_0.tar.bz2', { data: bytes('kokoro|', 260), digest: true }]]),
  );
}

describe('model registry', () => {
  let dir: string;
  let hub: ReturnType<typeof fakeHub>;
  const extracted: string[] = [];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ot-reg-'));
    hub = fakeHub();
    populate(hub);
    extracted.length = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const make = (extra: Record<string, unknown> = {}) =>
    createModelRegistryControl({
      ...deps({ data_dir: dir }, { fetch: handlerFetch(hub.handle) }),
      dataDir: dir,
      hfEndpoint: HF,
      githubApi: GH,
      hfToken: 'hf_secret',
      retryDelayMs: 1,
      // These tests exercise branch resolution; the release-pinned defaults have their own test.
      revisions: TRACK_MAIN,
      assetDigests: {},
      // Fake `tar -xjf`: an archive holds one top-level directory.
      extract: async (archive: string, dest: string) => {
        extracted.push(archive);
        const top = join(dest, 'sherpa-top');
        mkdirSync(top, { recursive: true });
        writeFileSync(join(top, 'model.onnx'), readFileSync(archive));
        writeFileSync(join(top, 'tokens.txt'), 'a 0\n');
      },
      ...extra,
    });

  it('pulls a profile: resolves, pages the tree, downloads, verifies, extracts and writes the manifest', async () => {
    const reg = make();
    const events: PullProgress[] = [];
    const m = await reg.pull({ profile: 'lean' }, (p) => events.push(p));

    expect(m.profile).toBe('lean');
    expect(m.files.map((f) => [f.role, f.local_path])).toEqual([
      // Sorted by local path.
      ['mmproj', 'core/Qwen4-35B-A3B/mmproj-BF16.gguf'],
      ['core', `core/Qwen4-35B-A3B/${CORE.q4a}`],
      ['core', `core/Qwen4-35B-A3B/${CORE.q4b}`],
      ['embed', `embed/${EMBED_ENGINE_DEFAULTS.filename}`],
      ['tts', 'speech/kokoro-multi-lang-v1_0'],
      ['stt', 'speech/parakeet-tdt-0.6b-v3-int8'],
      ['vad', 'speech/ten-vad.onnx'],
    ]);
    // Pinned to the commit, not the branch name.
    expect(m.files.filter((f) => f.repo.startsWith('unsloth')).every((f) => f.revision === SHA_A)).toBe(true);
    expect(m.files.find((f) => f.role === 'vad')).toMatchObject({ repo: 'k2-fsa/sherpa-onnx', revision: 'asr-models' });

    // Files on disk match the hub; archives became directories.
    const core = hub.repos.get('unsloth/Qwen4-35B-A3B-GGUF')?.files.get(CORE.q4a)?.data as Buffer;
    expect(readFileSync(reg.resolvePath(`core/Qwen4-35B-A3B/${CORE.q4a}`)).equals(core)).toBe(true);
    expect(m.files[1]?.sha256).toBe(sha256(core));
    expect(existsSync(reg.resolvePath('core/Qwen4-35B-A3B/UD-Q6_K_XL'))).toBe(false);
    expect(readFileSync(reg.resolvePath('speech/parakeet-tdt-0.6b-v3-int8/tokens.txt'), 'utf8')).toBe('a 0\n');
    expect(extracted).toHaveLength(2);
    expect(existsSync(join(reg.modelsDir, '.downloads'))).toBe(false);
    expect(ModelManifest.parse(JSON.parse(readFileSync(join(dir, 'models', 'manifest.json'), 'utf8')))).toEqual(m);
    expect(reg.manifest()).toEqual(m);

    // The tree API was paged via Link headers; HF calls are authenticated, GitHub downloads are not.
    expect(hub.log.filter((l) => l.url.includes('/tree/') && l.url.includes('cursor=')).length).toBeGreaterThan(0);
    expect(hub.log.filter((l) => l.url.startsWith(HF)).every((l) => l.auth === 'Bearer hf_secret')).toBe(true);
    expect(hub.log.filter((l) => !l.url.startsWith(HF)).every((l) => l.auth === undefined)).toBe(true);

    // Progress: resolving → downloading → verifying → done per file.
    expect(events.filter((e) => e.phase === 'resolving')).toHaveLength(6);
    const forCore = events.filter((e) => e.file === `core/Qwen4-35B-A3B/${CORE.q4a}`).map((e) => e.phase);
    expect(forCore[0]).toBe('downloading');
    expect(forCore.slice(-2)).toEqual(['verifying', 'done']);
    expect(events.filter((e) => e.phase === 'done')).toHaveLength(7);
    const last = events.filter((e) => e.phase === 'downloading' && e.file.endsWith(CORE.q4a)).at(-1);
    expect(last).toMatchObject({ bytes_done: 1500, bytes_total: 1500 });

    expect(await reg.verify()).toEqual({ ok: true, problems: [] });
  });

  it('pulls only the requested roles, keeping what is already there', async () => {
    const reg = make();
    const voice = await reg.pull({ profile: 'standard', only: ['stt', 'vad', 'tts'] });
    expect(voice.files.map((f) => f.role).sort()).toEqual(['stt', 'tts', 'vad']);
    expect(hub.log.some((l) => l.url.startsWith(HF))).toBe(false);

    // A partial pull on top of another profile neither drops its files nor switches to it.
    const lean = await reg.pull({ profile: 'lean' });
    const again = await reg.pull({ profile: 'standard', only: ['vad'] });
    expect(again.profile).toBe('lean');
    expect(again.files).toEqual(lean.files);
  });

  it('resumes an interrupted download with a Range request', async () => {
    hub.cutAfter.set(CORE.q4a, 640);
    hub.cutAfter.set('kokoro-multi-lang-v1_0.tar.bz2', 128);
    const reg = make();
    const m = await reg.pull({ profile: 'lean' });
    const core = hub
      .downloads()
      .filter((l) => l.url.endsWith(encodeURIComponent('Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf')));
    expect(core.map((l) => l.range)).toEqual([undefined, 'bytes=640-']);
    const tts = hub.downloads().filter((l) => l.url.endsWith('kokoro-multi-lang-v1_0.tar.bz2'));
    expect(tts.map((l) => l.range)).toEqual([undefined, 'bytes=128-']);
    expect(await reg.verify()).toEqual({ ok: true, problems: [] });
    expect(m.files).toHaveLength(7);
  });

  it('resumes from a .part left by an earlier run, and restarts when the server ignores Range', async () => {
    const data = hub.repos.get('unsloth/Qwen4-35B-A3B-GGUF')?.files.get('mmproj-BF16.gguf')?.data as Buffer;
    const target = join(dir, 'models', 'core/Qwen4-35B-A3B/mmproj-BF16.gguf');
    mkdirSync(join(dir, 'models', 'core/Qwen4-35B-A3B'), { recursive: true });
    writeFileSync(`${target}.part`, data.subarray(0, 300));
    await make().pull({ profile: 'lean' });
    expect(
      hub
        .downloads()
        .filter((l) => l.url.endsWith('mmproj-BF16.gguf'))
        .map((l) => l.range),
    ).toEqual(['bytes=300-']);
    expect(readFileSync(target).equals(data)).toBe(true);

    rmSync(join(dir, 'models'), { recursive: true });
    mkdirSync(join(dir, 'models', 'core/Qwen4-35B-A3B'), { recursive: true });
    writeFileSync(`${target}.part`, Buffer.from('garbage that the server will not continue'));
    hub.setIgnoreRange(true);
    await make().pull({ profile: 'lean' });
    expect(readFileSync(target).equals(data)).toBe(true);
  });

  it('downloads again after a checksum mismatch, and fails if it persists', async () => {
    hub.corruptOnce.add(CORE.q4b);
    const reg = make();
    await reg.pull({ profile: 'lean' });
    expect(
      hub.downloads().filter((l) => l.url.endsWith(encodeURIComponent('Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf'))),
    ).toHaveLength(2);
    expect(await reg.verify()).toEqual({ ok: true, problems: [] });

    const hub2 = fakeHub();
    populate(hub2);
    const f = hub2.repos.get('unsloth/Qwen4-35B-A3B-GGUF')?.files.get('mmproj-BF16.gguf') as HubFile;
    f.wrongSha = true;
    hub = hub2;
    rmSync(join(dir, 'models'), { recursive: true });
    const events: PullProgress[] = [];
    const err = await make()
      .pull({ profile: 'lean' }, (p) => events.push(p))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RegistryError);
    expect((err as Error).message).toMatch(/mmproj-BF16\.gguf: verification failed \(sha256 [0-9a-f]{64} != f{64}\)/);
    expect(events.at(-1)).toMatchObject({ phase: 'error', file: 'core/Qwen4-35B-A3B/mmproj-BF16.gguf' });
    expect(existsSync(join(dir, 'models', 'core/Qwen4-35B-A3B/mmproj-BF16.gguf'))).toBe(false);
    // Files finished before the failure stay recorded, so a retry resumes from there.
    expect(
      make()
        .manifest()
        ?.files.map((f) => f.role),
    ).toEqual(['core', 'core']);
  });

  it('verifies non-LFS files against their git blob oid', async () => {
    const reg = make();
    const embed = hub.repos.get(EMBED_ENGINE_DEFAULTS.hfRepo)?.files.get(EMBED_ENGINE_DEFAULTS.filename) as HubFile;
    // The tree publishes the oid of the original content; serve something else of the same size.
    const original = embed.data;
    hub.corruptOnce.add(EMBED_ENGINE_DEFAULTS.filename);
    await reg.pull({ profile: 'lean' });
    expect(hub.downloads().filter((l) => l.url.endsWith(EMBED_ENGINE_DEFAULTS.filename))).toHaveLength(2);
    expect(readFileSync(reg.resolvePath(`embed/${EMBED_ENGINE_DEFAULTS.filename}`)).equals(original)).toBe(true);
  });

  it('reuses pinned commits and installed files; update re-resolves', async () => {
    const reg = make();
    await reg.pull({ profile: 'lean' });
    const firstCount = hub.log.length;

    // The branch moves upstream; a plain pull stays on the pinned commit and downloads nothing.
    hub.advance('unsloth/Qwen4-35B-A3B-GGUF', SHA_B);
    const events: PullProgress[] = [];
    const again = await reg.pull({ profile: 'lean' }, (p) => events.push(p));
    const second = hub.log.slice(firstCount);
    expect(second.some((l) => l.url.includes('/revision/'))).toBe(false);
    expect(second.filter((l) => l.url.includes('/resolve/') || l.url.startsWith(DL))).toEqual([]);
    expect(events.filter((e) => e.phase === 'done')).toHaveLength(7);
    expect(again.files.every((f) => f.revision !== SHA_B)).toBe(true);

    // `update` follows the branch to the new commit and re-downloads that repo's files only.
    const third = hub.log.length;
    const updated = await reg.pull({ profile: 'lean', update: true });
    const dls = hub.log.slice(third).filter((l) => l.url.includes('/resolve/') || l.url.startsWith(DL));
    expect(dls).toHaveLength(3);
    expect(dls.every((l) => l.url.includes(`/resolve/${SHA_B}/`))).toBe(true);
    expect(updated.files.filter((f) => f.repo.startsWith('unsloth')).every((f) => f.revision === SHA_B)).toBe(true);

    // An explicit commit revision skips the revision API entirely.
    const fresh = createModelRegistryControl({
      ...deps({ data_dir: dir }, { fetch: handlerFetch(hub.handle) }),
      dataDir: join(dir, 'other'),
      hfEndpoint: HF,
      githubApi: GH,
      revisions: { ...TRACK_MAIN, 'unsloth/Qwen4-35B-A3B-GGUF': SHA_B },
      assetDigests: {},
      extract: async (_a, d) => {
        mkdirSync(join(d, 'x'));
        writeFileSync(join(d, 'x', 'f'), '1');
      },
    });
    const fourth = hub.log.length;
    await fresh.pull({ profile: 'lean' });
    expect(hub.log.slice(fourth).filter((l) => l.url.includes('unsloth') && l.url.includes('/revision/'))).toEqual([]);
  });

  it('uses the release-pinned commits by default without calling the revision API', async () => {
    const core = 'unsloth/Qwen4-35B-A3B-GGUF';
    const embed = EMBED_ENGINE_DEFAULTS.hfRepo;
    for (const repo of [core, embed]) {
      expect(DEFAULT_REVISIONS[repo]).toMatch(/^[0-9a-f]{40}$/);
      // The release commit is an older commit; the branch head has moved on.
      hub.advance(repo, DEFAULT_REVISIONS[repo] as string);
      hub.advance(repo, SHA_B);
    }
    const reg = make({ revisions: {} });
    const m = await reg.pull({ profile: 'lean' });
    expect(hub.log.filter((l) => l.url.includes('/revision/'))).toEqual([]);
    expect(m.files.filter((f) => f.repo === core).every((f) => f.revision === DEFAULT_REVISIONS[core])).toBe(true);
    expect(m.files.filter((f) => f.repo === embed).every((f) => f.revision === DEFAULT_REVISIONS[embed])).toBe(true);
    expect(
      hub
        .downloads()
        .filter((l) => l.url.includes('/resolve/'))
        .every((l) => !l.url.includes(SHA_B)),
    ).toBe(true);

    // An explicit update follows main instead.
    const before = hub.log.length;
    const updated = await reg.pull({ profile: 'lean', update: true });
    expect(hub.log.slice(before).filter((l) => l.url.includes('/revision/main'))).toHaveLength(3);
    expect(updated.files.filter((f) => f.repo === core).every((f) => f.revision === SHA_B)).toBe(true);
  });

  it('fails clearly on missing repos, empty matches, missing assets and HTTP errors', async () => {
    hub.repos.delete(EMBED_ENGINE_DEFAULTS.hfRepo);
    await expect(make().pull({ profile: 'lean' })).rejects.toThrow(/revision\/main failed \(404\)/);

    populate(hub);
    hub.repo('unsloth/Qwen4-35B-A3B-GGUF', SHA_A, { 'README.md': { data: Buffer.from('x'), lfs: false } });
    await expect(make().pull({ profile: 'lean' })).rejects.toThrow(/no files match UD-Q4_K_XL\/\*\.gguf/);

    populate(hub);
    hub.releases.get('asr-models')?.delete('ten-vad.onnx');
    await expect(make().pull({ profile: 'lean' })).rejects.toThrow(/has no asset ten-vad\.onnx/);

    populate(hub);
    hub.repos.get('unsloth/Qwen4-35B-A3B-GGUF')?.files.delete(CORE.q4b);
    // The tree still lists it from a stale cache: serve the listing, then 404 on download.
    const handle = hub.handle;
    const stale = async (req: Request) => {
      if (req.url.includes('/tree/')) {
        const res = await handle(req);
        const list = (await res.json()) as { path: string }[];
        if (!list.some((e) => e.path === CORE.q4a)) return Response.json(list, { headers: res.headers });
        return Response.json(
          [...list, { type: 'file', path: CORE.q4b, size: 900, lfs: { oid: 'e'.repeat(64), size: 900 } }],
          {
            headers: res.headers,
          },
        );
      }
      return handle(req);
    };
    const reg = createModelRegistryControl({
      ...deps({ data_dir: dir }, { fetch: handlerFetch(stale) }),
      dataDir: dir,
      hfEndpoint: HF,
      githubApi: GH,
      retryDelayMs: 1,
      revisions: TRACK_MAIN,
      assetDigests: {},
    });
    await expect(reg.pull({ profile: 'lean' })).rejects.toThrow(/failed \(404\): Entry not found/);
    // 404 is fatal: no retries.
    expect(
      hub.log.filter((l) => l.url.endsWith(encodeURIComponent('Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf'))),
    ).toHaveLength(1);
  });

  it('can be aborted mid-download', async () => {
    const reg = make();
    const ac = new AbortController();
    const err = await reg
      .pull({ profile: 'lean', signal: ac.signal }, (p) => {
        if (p.phase === 'downloading' && p.bytes_done > 0) ac.abort(new Error('cancelled by user'));
      })
      .catch((e: unknown) => e);
    expect((err as Error).message).toBe('cancelled by user');
    const m = reg.manifest();
    expect(m?.files ?? []).toEqual([]);
  });

  it('verify detects missing, truncated and tampered files', async () => {
    const reg = make();
    expect((await reg.verify()).ok).toBe(false);
    await reg.pull({ profile: 'lean' });
    const p = reg.resolvePath(`core/Qwen4-35B-A3B/${CORE.q4b}`);
    const data = readFileSync(p);
    data[10] = (data[10] as number) ^ 1;
    writeFileSync(p, data);
    expect(await reg.verify({ quick: true })).toEqual({ ok: true, problems: [] });
    const full = await reg.verify();
    expect(full.ok).toBe(false);
    expect(full.problems[0]).toMatch(/UD-Q4_K_XL-00002-of-00002\.gguf: sha256/);

    writeFileSync(p, data.subarray(0, 10));
    expect((await reg.verify({ quick: true })).problems[0]).toMatch(/size 10 != 900/);
    rmSync(reg.resolvePath('speech/ten-vad.onnx'));
    rmSync(reg.resolvePath('speech/kokoro-multi-lang-v1_0'), { recursive: true });
    mkdirSync(reg.resolvePath('speech/kokoro-multi-lang-v1_0'));
    const q = await reg.verify({ quick: true });
    expect(q.problems).toEqual(
      expect.arrayContaining([
        'speech/ten-vad.onnx: missing',
        'speech/kokoro-multi-lang-v1_0: extracted directory is empty',
      ]),
    );

    // A re-pull repairs the damage, downloading only the broken files.
    const before = hub.downloads().length;
    await reg.pull({ profile: 'lean' });
    expect(hub.downloads().length - before).toBe(3);
    expect(await reg.verify()).toEqual({ ok: true, problems: [] });
  });

  it('records the downloaded hash when a release publishes no digest', async () => {
    const reg = make();
    const m = await reg.pull({ profile: 'lean' });
    const vad = hub.releases.get('asr-models')?.get('ten-vad.onnx')?.data as Buffer;
    expect(m.files.find((f) => f.role === 'vad')?.sha256).toBe(sha256(vad));
  });

  it('a pinned digest is what a release asset must hash to: anything else is refused', async () => {
    const asset = (tag: string, name: string) => hub.releases.get(tag)?.get(name)?.data as Buffer;
    const vad = asset('asr-models', 'ten-vad.onnx');
    const kokoro = asset('tts-models', 'kokoro-multi-lang-v1_0.tar.bz2');
    const vadPath = join(dir, 'models', 'speech/ten-vad.onnx');

    // The right pins: the pull goes through, also for the asset the release publishes no digest for.
    const good = {
      'asr-models/ten-vad.onnx': sha256(vad).toUpperCase(),
      'tts-models/kokoro-multi-lang-v1_0.tar.bz2': sha256(kokoro),
    };
    const m = await make({ assetDigests: good }).pull({ profile: 'lean' });
    expect(m.files.find((f) => f.role === 'vad')?.sha256).toBe(sha256(vad));
    expect(existsSync(vadPath)).toBe(true);

    // The asset is replaced upstream. The release publishes no digest for it, so only the pin can
    // tell: both attempts are thrown away and nothing is installed.
    rmSync(join(dir, 'models'), { recursive: true });
    hub.releases.get('asr-models')?.set('ten-vad.onnx', { data: bytes('evil|', 120), digest: false });
    const events: PullProgress[] = [];
    const err = await make({ assetDigests: good })
      .pull({ profile: 'lean' }, (p) => events.push(p))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RegistryError);
    expect((err as Error).message).toMatch(
      /ten-vad\.onnx: verification failed \(sha256 [0-9a-f]{64} != [0-9a-f]{64}\)/,
    );
    expect((err as Error).message).toContain(`!= ${sha256(vad)}`);
    expect(events.at(-1)).toMatchObject({ phase: 'error', file: 'speech/ten-vad.onnx' });
    expect(existsSync(vadPath)).toBe(false);
    expect(existsSync(`${vadPath}.part`)).toBe(false);
    expect(hub.downloads().filter((l) => l.url.endsWith('/ten-vad.onnx'))).toHaveLength(3);

    // A replaced asset whose new digest the release does publish is refused before any download.
    rmSync(join(dir, 'models'), { recursive: true, force: true });
    hub.releases
      .get('tts-models')
      ?.set('kokoro-multi-lang-v1_0.tar.bz2', { data: bytes('evil-kokoro|', 260), digest: true });
    hub.releases.get('asr-models')?.set('ten-vad.onnx', { data: vad, digest: false });
    const before = hub.downloads().filter((l) => l.url.includes('kokoro')).length;
    await expect(make({ assetDigests: good }).pull({ profile: 'lean' })).rejects.toThrow(
      /kokoro-multi-lang-v1_0\.tar\.bz2 is not the pinned file/,
    );
    expect(hub.downloads().filter((l) => l.url.includes('kokoro'))).toHaveLength(before);

    // A pin that is not a sha256 stops the pull; it never counts as "no pin".
    await expect(make({ assetDigests: { 'asr-models/ten-vad.onnx': '' } }).pull({ profile: 'lean' })).rejects.toThrow(
      /pinned sha256 is not 64 hex characters/,
    );
  });

  it('every release asset has a pinned digest', () => {
    const assets = modelSourcesFor('lean')
      .filter((s) => s.kind === 'github-release')
      .map((s) => `${s.tag}/${s.asset}`);
    expect(assets).toEqual([
      'asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2',
      'asr-models/ten-vad.onnx',
      'tts-models/kokoro-multi-lang-v1_0.tar.bz2',
    ]);
    expect(Object.keys(DEFAULT_ASSET_DIGESTS).sort()).toEqual([...assets].sort());
    for (const key of assets) {
      expect(DEFAULT_ASSET_DIGESTS[key]).toMatch(/^[0-9a-f]{64}$/);
    }
    for (const s of modelSourcesFor('lean')) {
      if (s.kind === 'github-release') expect(s.sha256).toBe(DEFAULT_ASSET_DIGESTS[`${s.tag}/${s.asset}`]);
    }
    // A pin given to the registry reaches the source it names, and only that one.
    const pinned = modelSourcesFor('lean', { assetDigests: { 'asr-models/ten-vad.onnx': 'a'.repeat(64) } }).filter(
      (s) => s.kind === 'github-release' && s.sha256 !== undefined,
    );
    expect(pinned).toMatchObject([{ asset: 'ten-vad.onnx', sha256: 'a'.repeat(64) }]);
  });

  it('rejects unknown profiles', async () => {
    await expect(make().pull({ profile: 'ultra' })).rejects.toThrow();
  });
});

describe('globToRegExp', () => {
  it('matches HF include patterns', () => {
    expect(globToRegExp('UD-Q6_K_XL/*.gguf').test('UD-Q6_K_XL/a-00001-of-00002.gguf')).toBe(true);
    expect(globToRegExp('UD-Q6_K_XL/*.gguf').test('UD-Q6_K_XL/sub/a.gguf')).toBe(false);
    expect(globToRegExp('*.json').test('config.json')).toBe(true);
    expect(globToRegExp('*.json').test('x/config.json')).toBe(false);
    expect(globToRegExp('**').test('a/b/c.safetensors')).toBe(true);
    expect(globToRegExp('**/*.json').test('a/b/c.json')).toBe(true);
    expect(globToRegExp('**/*.json').test('c.json')).toBe(true);
    expect(globToRegExp('tokenizer*').test('tokenizer_config.json')).toBe(true);
    expect(globToRegExp('model-0000?.bin').test('model-00001.bin')).toBe(true);
    expect(globToRegExp('a.b').test('axb')).toBe(false);
  });
});
