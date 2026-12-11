/**
 * Model registry and downloader (§2.5, §6.1 step 9, `ot models pull`).
 *
 * Hugging Face sources: the revision is resolved to a commit SHA (and pinned in manifest.json so
 * later pulls never drift), the file list comes from the tree API, files download with HTTP Range
 * resume into `<file>.part`, and every file is verified — LFS files against the sha256 in
 * `lfs.oid`, small git files against their git blob SHA-1. GitHub release assets (sherpa-onnx
 * speech models) are verified against the release API `digest`, and `.tar.bz2` archives are
 * extracted into their target directory. `models/manifest.json` is rewritten after every file.
 */

import { execFile } from 'node:child_process';
import { createHash, type Hash } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { sleep } from '@opentruffle/kernel';
import {
  DATA_SUBDIRS,
  type EngineProfile,
  EngineProfile as EngineProfileSchema,
  type InferenceDeps,
  type ModelFile,
  ModelManifest,
  type ModelRegistry,
  type ModelRole,
  type PullProgress,
} from '@opentruffle/shared';
import { type ModelSource, modelSourcesFor } from './profiles.js';

export interface RegistryOptions extends InferenceDeps {
  dataDir: string;
  /** Default https://huggingface.co */
  hfEndpoint?: string;
  /** Default https://api.github.com */
  githubApi?: string;
  /** HF access token (default: env HF_TOKEN). */
  hfToken?: string;
  /** Revision overrides per repo (branch, tag or commit). */
  revisions?: Record<string, string>;
  /** Pinned sha256 per release asset, `<tag>/<asset>` (default DEFAULT_ASSET_DIGESTS in profiles.ts). */
  assetDigests?: Record<string, string>;
  /** Extract a .tar.bz2 archive into an empty directory (default: `tar -xjf`). */
  extract?: (archive: string, destDir: string) => Promise<void>;
  /** Attempts per file after a network error (default 4). */
  retries?: number;
  /** First retry delay (default 2000 ms, doubling). */
  retryDelayMs?: number;
  env?: Record<string, string | undefined>;
}

export interface PullOptions {
  profile: string;
  includeDreamBase?: boolean;
  /** Only these roles of the profile's models (e.g. stt, vad and tts for voice alone). */
  only?: readonly ModelRole[];
  signal?: AbortSignal;
  /**
   * Explicit model update (`ot models pull --update`): follow each repo's `main` instead of the
   * release-pinned commits (DEFAULT_REVISIONS) or the commits pinned in the manifest.
   */
  update?: boolean;
}

export interface ModelRegistryControl extends ModelRegistry {
  pull(o: PullOptions, onProgress?: (p: PullProgress) => void): Promise<ModelManifest>;
  /** `quick` checks presence and size only (no hashing). */
  verify(o?: { quick?: boolean }): Promise<{ ok: boolean; problems: string[] }>;
  /** Absolute path of a manifest local_path. */
  resolvePath(localPath: string): string;
  readonly modelsDir: string;
}

export class RegistryError extends Error {
  constructor(message: string, o?: { cause?: unknown }) {
    super(message, o);
    this.name = 'RegistryError';
  }
}

/** A concrete file to fetch. */
interface PlannedFile {
  role: ModelRole;
  repo: string;
  /** Commit SHA (HF) or release tag (GitHub). */
  revision: string;
  /** Path inside the repo, or the release asset name. */
  path: string;
  url: string;
  /** Relative to the models dir: the final file, or the extraction directory. */
  localPath: string;
  bytes: number;
  /** Expected sha256 (lowercase hex) when the source publishes it. */
  sha256?: string;
  /** Expected git blob SHA-1 for small non-LFS files. */
  gitOid?: string;
  extract?: 'tar.bz2';
  auth: boolean;
}

/** Glob → RegExp over `/`-separated paths: `**` crosses segments, `*` and `?` do not. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i] as string;
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        re += '.*';
        i++;
        if (glob[i + 1] === '/') i++;
      } else re += '[^/]*';
    } else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

const HEX40 = /^[0-9a-f]{40}$/;

function readManifestFile(path: string): ModelManifest | null {
  if (!existsSync(path)) return null;
  try {
    return ModelManifest.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return null;
  }
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

async function hashFile(path: string, ...hashes: Hash[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const s = createReadStream(path);
    s.on('data', (chunk) => {
      for (const h of hashes) h.update(chunk);
    });
    s.on('end', () => resolve());
    s.on('error', reject);
  });
}

/** Resolve `relPath` strictly inside `rootDir`, rejecting traversal (`..`), absolute paths and NULs. */
function safeModelPath(rootDir: string, relPath: string): string {
  if (!relPath || relPath.includes('\0') || isAbsolute(relPath)) {
    throw new RegistryError(`unsafe model path: ${JSON.stringify(relPath)}`);
  }
  const root = resolve(rootDir);
  const full = resolve(root, relPath);
  const rel = relative(root, full);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new RegistryError(`model path escapes models directory: ${relPath}`);
  }
  return full;
}

/** Verify archive members before extraction: no absolute paths, no `..`, no symlinks/hardlinks/devices. */
function inspectTarArchive(archive: string): Promise<void> {
  return new Promise((resolveDone, reject) => {
    execFile('tar', ['-tvjf', archive], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new RegistryError(`inspecting ${archive} failed: ${String(stderr || err.message).trim()}`));
        return;
      }
      for (const rawLine of stdout.split('\n')) {
        const line = rawLine.trim();
        if (!line) continue;
        const typeChar = line[0];
        if (typeChar !== '-' && typeChar !== 'd') {
          reject(new RegistryError(`archive ${archive} contains disallowed entry type '${typeChar}': ${line}`));
          return;
        }
        // POSIX/GNU/BSD `tar -tv` prints mode, links/owner, size, date, time, then path.
        const tokens = line.split(/\s+/);
        const member = tokens.slice(5).join(' ');
        if (!member || member.startsWith('/') || member.split('/').includes('..') || member.includes('\0')) {
          reject(new RegistryError(`archive ${archive} contains unsafe path: ${member}`));
          return;
        }
      }
      resolveDone();
    });
  });
}

/** Default extractor: inspects members then runs `tar -xojf <archive> -C <dest>`. */
export const tarExtract = async (archive: string, destDir: string): Promise<void> => {
  await inspectTarArchive(archive);
  await new Promise<void>((resolveDone, reject) => {
    execFile('tar', ['-xojf', archive, '-C', destDir], { timeout: 30 * 60_000 }, (err, _out, stderr) => {
      if (err) reject(new RegistryError(`extracting ${archive} failed: ${String(stderr || err.message).trim()}`));
      else resolveDone();
    });
  });
};

function isAbort(e: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || (e instanceof Error && e.name === 'AbortError');
}

export function createModelRegistryControl(o: RegistryOptions): ModelRegistryControl {
  const doFetch = o.fetch ?? fetch;
  const hf = (o.hfEndpoint ?? 'https://huggingface.co').replace(/\/+$/, '');
  const gh = (o.githubApi ?? 'https://api.github.com').replace(/\/+$/, '');
  const token = o.hfToken ?? (o.env ?? process.env).HF_TOKEN;
  const retries = o.retries ?? 4;
  const retryDelay = o.retryDelayMs ?? 2000;
  const extract = o.extract ?? tarExtract;
  const modelsDir = join(o.dataDir, DATA_SUBDIRS.models);
  const manifestPath = join(o.dataDir, DATA_SUBDIRS.modelManifest);
  const log = o.log.child({ mod: 'registry' });

  const authHeaders = (auth: boolean): Record<string, string> =>
    auth && token ? { authorization: `Bearer ${token}` } : {};

  async function getJson<T>(url: string, auth: boolean, signal?: AbortSignal): Promise<{ body: T; res: Response }> {
    const res = await doFetch(url, {
      headers: { accept: 'application/json', ...authHeaders(auth) },
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new RegistryError(`GET ${url} failed (${res.status}): ${text.slice(0, 300)}`);
    }
    return { body: (await res.json()) as T, res };
  }

  // --- resolution --------------------------------------------------------------

  async function resolveHf(
    src: Extract<ModelSource, { kind: 'hf' }>,
    pinned: string | undefined,
    signal?: AbortSignal,
  ): Promise<PlannedFile[]> {
    let sha: string;
    if (HEX40.test(src.revision)) sha = src.revision;
    else if (pinned && HEX40.test(pinned)) sha = pinned;
    else {
      const { body } = await getJson<{ sha?: string }>(
        `${hf}/api/models/${src.repo}/revision/${encodeURIComponent(src.revision)}`,
        true,
        signal,
      );
      if (!body.sha || !HEX40.test(body.sha))
        throw new RegistryError(`${src.repo}@${src.revision}: no commit sha in API response`);
      sha = body.sha;
    }
    type Entry = {
      type: string;
      path: string;
      size?: number;
      oid?: string;
      lfs?: { oid?: string; sha256?: string; size?: number };
    };
    const entries: Entry[] = [];
    const hfOrigin = new URL(hf).origin;
    const seenUrls = new Set<string>();
    const MAX_PAGES = 100;
    let url: string | undefined = `${hf}/api/models/${src.repo}/tree/${sha}?recursive=true`;
    while (url) {
      if (seenUrls.has(url) || seenUrls.size >= MAX_PAGES) {
        throw new RegistryError(`${src.repo}@${sha}: tree pagination exceeded limit or looped`);
      }
      seenUrls.add(url);
      const { body, res }: { body: Entry[]; res: Response } = await getJson<Entry[]>(url, true, signal);
      entries.push(...body);
      const link = res.headers.get('link') ?? '';
      const next = /<([^>]+)>;\s*rel="next"/.exec(link);
      if (next) {
        const nextUrl = new URL(next[1] as string, url);
        if (nextUrl.origin !== hfOrigin) {
          throw new RegistryError(`${src.repo}@${sha}: refusing cross-origin pagination link ${nextUrl.origin}`);
        }
        url = nextUrl.toString();
      } else {
        url = undefined;
      }
    }
    const patterns = src.include.map(globToRegExp);
    const files = entries.filter((e) => e.type === 'file' && patterns.some((p) => p.test(e.path)));
    if (files.length === 0) {
      throw new RegistryError(`${src.repo}@${sha}: no files match ${src.include.join(', ')}`);
    }
    return files.map((e) => {
      const lfsSha = e.lfs?.oid ?? e.lfs?.sha256;
      const localPath = `${src.localDir}/${e.path}`;
      safeModelPath(modelsDir, localPath);
      return {
        role: src.role,
        repo: src.repo,
        revision: sha,
        path: e.path,
        url: `${hf}/${src.repo}/resolve/${sha}/${e.path.split('/').map(encodeURIComponent).join('/')}`,
        localPath,
        bytes: e.lfs?.size ?? e.size ?? 0,
        ...(lfsSha ? { sha256: lfsSha.toLowerCase() } : e.oid ? { gitOid: e.oid.toLowerCase() } : {}),
        auth: true,
      };
    });
  }

  async function resolveGithub(
    src: Extract<ModelSource, { kind: 'github-release' }>,
    signal?: AbortSignal,
  ): Promise<PlannedFile> {
    const { body } = await getJson<{
      assets?: { name: string; size: number; digest?: string | null; browser_download_url: string }[];
    }>(`${gh}/repos/${src.repo}/releases/tags/${encodeURIComponent(src.tag)}`, false, signal);
    const asset = body.assets?.find((a) => a.name === src.asset);
    if (!asset) throw new RegistryError(`${src.repo} release ${src.tag} has no asset ${src.asset}`);
    const published =
      asset.digest && /^sha256:[0-9a-f]{64}$/i.test(asset.digest) ? asset.digest.slice(7).toLowerCase() : undefined;
    // A pinned digest (profiles.ts DEFAULT_ASSET_DIGESTS) is the one the file must hash to. A pin
    // that is not a sha256 is an error, never "no pin"; a release that now publishes another digest
    // has had the asset replaced: refuse before downloading it.
    const pinned = src.sha256?.trim().toLowerCase();
    if (pinned !== undefined && !/^[0-9a-f]{64}$/.test(pinned)) {
      throw new RegistryError(`${src.repo} ${src.tag}/${src.asset}: the pinned sha256 is not 64 hex characters`);
    }
    if (pinned && published && published !== pinned) {
      throw new RegistryError(
        `${src.repo} release ${src.tag}: ${src.asset} is not the pinned file (the release publishes sha256 ${published}, pinned ${pinned})`,
      );
    }
    const digest = pinned ?? published;
    return {
      role: src.role,
      repo: src.repo,
      revision: src.tag,
      path: src.asset,
      url: asset.browser_download_url,
      localPath: src.localPath,
      bytes: asset.size,
      ...(digest ? { sha256: digest } : {}),
      ...(src.extract ? { extract: src.extract } : {}),
      auth: false,
    };
  }

  // --- download ----------------------------------------------------------------

  /** Download `f.url` to `dest` with Range resume; returns the file's sha256 (and git sha1). */
  async function download(
    f: PlannedFile,
    dest: string,
    signal: AbortSignal | undefined,
    progress: (done: number) => void,
  ): Promise<{ sha256: string; gitOid: string }> {
    const part = `${dest}.part`;
    mkdirSync(dirname(dest), { recursive: true });
    let lastEtag: string | undefined;
    for (let attempt = 0; ; attempt++) {
      let have = existsSync(part) ? statSync(part).size : 0;
      if (f.bytes > 0 && have > f.bytes) {
        rmSync(part, { force: true });
        have = 0;
        lastEtag = undefined;
      }
      try {
        if (!(f.bytes > 0 && have === f.bytes)) {
          const res = await doFetch(f.url, {
            headers: {
              ...authHeaders(f.auth),
              ...(have > 0 ? { range: `bytes=${have}-`, ...(lastEtag ? { 'if-range': lastEtag } : {}) } : {}),
            },
            ...(signal ? { signal } : {}),
          });
          if (res.status === 416 && have > 0) {
            // Range not satisfiable: our part is already complete (or the remote shrank); verify decides.
            await res.body?.cancel();
          } else if (!res.ok) {
            const text = await res.text().catch(() => '');
            const err = new RegistryError(`download ${f.url} failed (${res.status}): ${text.slice(0, 200)}`);
            if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
              throw Object.assign(err, { fatal: true });
            }
            throw err;
          } else {
            const etag = res.headers.get('etag') ?? undefined;
            if (etag && !etag.startsWith('W/')) lastEtag = etag;
            let append = res.status === 206 && have > 0;
            if (append) {
              const cr = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec((res.headers.get('content-range') ?? '').trim());
              const total = cr && cr[3] !== '*' ? Number(cr[3]) : undefined;
              if (!cr || Number(cr[1]) !== have || (f.bytes > 0 && total !== undefined && total !== f.bytes)) {
                append = false;
              }
            }
            if (!append) have = 0;
            if (!append && res.status === 206) {
              // A 206 that does not continue our part: drop partial file and retry under retry budget.
              await res.body?.cancel();
              rmSync(part, { force: true });
              lastEtag = undefined;
              throw new RegistryError(`download ${f.url} returned mismatched Content-Range on 206`);
            }
            const fh = await open(part, append ? 'a' : 'w');
            try {
              let done = have;
              progress(done);
              if (res.body) {
                for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
                  if (f.bytes > 0 && done + chunk.byteLength > f.bytes) {
                    await res.body.cancel().catch(() => {});
                    throw new RegistryError(
                      `download ${f.url} exceeded expected size (${done + chunk.byteLength} > ${f.bytes})`,
                    );
                  }
                  let offset = 0;
                  while (offset < chunk.byteLength) {
                    const { bytesWritten } = await fh.write(chunk, offset, chunk.byteLength - offset);
                    if (bytesWritten <= 0) throw new RegistryError(`short write on ${part}`);
                    offset += bytesWritten;
                  }
                  done += chunk.byteLength;
                  progress(done);
                }
              }
            } finally {
              await fh.close();
            }
          }
        }
        const sha = createHash('sha256');
        const git = createHash('sha1');
        const size = statSync(part).size;
        git.update(`blob ${size}\0`);
        await hashFile(part, sha, git);
        return { sha256: sha.digest('hex'), gitOid: git.digest('hex') };
      } catch (e) {
        if (isAbort(e, signal)) throw signal?.reason ?? e;
        if ((e as { fatal?: boolean }).fatal || attempt >= retries) throw e;
        const delay = retryDelay * 2 ** attempt;
        log.warn('download interrupted; resuming', {
          url: f.url,
          attempt: attempt + 1,
          delay,
          err: (e as Error).message,
        });
        await sleep(o.clock, delay, signal);
      }
    }
  }

  async function installFile(
    f: PlannedFile,
    signal: AbortSignal | undefined,
    onProgress: ((p: PullProgress) => void) | undefined,
  ): Promise<ModelFile> {
    const target = safeModelPath(modelsDir, f.localPath);
    const dest = f.extract ? join(modelsDir, '.downloads', `${f.localPath.split('/').join('__')}.tar.bz2`) : target;
    const emit = (phase: PullProgress['phase'], done: number, error?: string) =>
      onProgress?.({ file: f.localPath, bytes_done: done, bytes_total: f.bytes, phase, ...(error ? { error } : {}) });
    let lastEmit = -1;
    const step = Math.max(1, Math.floor(f.bytes / 200)); // ≤ ~200 progress events per file
    for (let pass = 0; pass < 2; pass++) {
      const { sha256, gitOid } = await download(f, dest, signal, (done) => {
        if (done === f.bytes || lastEmit < 0 || done - lastEmit >= step) {
          lastEmit = done;
          emit('downloading', done);
        }
      });
      emit('verifying', f.bytes);
      const part = `${dest}.part`;
      const size = statSync(part).size;
      const problems: string[] = [];
      if (f.bytes > 0 && size !== f.bytes) problems.push(`size ${size} != ${f.bytes}`);
      if (f.sha256 && sha256 !== f.sha256) problems.push(`sha256 ${sha256} != ${f.sha256}`);
      if (!f.sha256 && f.gitOid && gitOid !== f.gitOid) problems.push(`git oid ${gitOid} != ${f.gitOid}`);
      if (problems.length > 0) {
        rmSync(part, { force: true });
        if (pass === 0) {
          log.warn('checksum mismatch; downloading again from scratch', { file: f.localPath, problems });
          lastEmit = -1;
          continue;
        }
        const msg = `${f.repo}/${f.path}: verification failed (${problems.join('; ')})`;
        emit('error', size, msg);
        throw new RegistryError(msg);
      }
      if (!f.sha256) log.warn('source publishes no sha256; recorded the downloaded hash', { file: f.localPath });
      if (f.extract) {
        const staging = `${target}.extract`;
        rmSync(staging, { recursive: true, force: true });
        mkdirSync(staging, { recursive: true });
        await extract(part, staging);
        // Archives hold one top-level directory; it becomes the target directory.
        const top = readdirSync(staging);
        const inner =
          top.length === 1 && lstatSync(join(staging, top[0] as string)).isDirectory()
            ? join(staging, top[0] as string)
            : staging;
        rmSync(target, { recursive: true, force: true });
        mkdirSync(dirname(target), { recursive: true });
        renameSync(inner, target);
        rmSync(staging, { recursive: true, force: true });
        rmSync(part, { force: true });
      } else {
        renameSync(part, target);
      }
      emit('done', f.bytes);
      return {
        role: f.role,
        repo: f.repo,
        revision: f.revision,
        path: f.path,
        local_path: f.localPath,
        sha256,
        bytes: size,
      };
    }
    throw new RegistryError(`${f.repo}/${f.path}: verification failed`);
  }

  /** Is an existing manifest entry still on disk and consistent with the plan? */
  function alreadyInstalled(f: PlannedFile, entry: ModelFile | undefined): boolean {
    if (!entry || entry.revision !== f.revision || entry.path !== f.path) return false;
    if (f.sha256 && entry.sha256 !== f.sha256) return false;
    if (f.bytes > 0 && entry.bytes !== f.bytes) return false;
    const p = safeModelPath(modelsDir, f.localPath);
    if (!existsSync(p)) return false;
    const st = lstatSync(p);
    if (st.isSymbolicLink()) return false;
    return f.extract ? st.isDirectory() && readdirSync(p).length > 0 : st.isFile() && st.size === entry.bytes;
  }

  let pullQueue: Promise<unknown> = Promise.resolve();
  const serializePull = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = pullQueue.then(fn, fn);
    pullQueue = run.catch(() => {});
    return run;
  };

  const api: ModelRegistryControl = {
    modelsDir,

    resolvePath: (localPath) => safeModelPath(modelsDir, localPath),

    manifest: () => readManifestFile(manifestPath),

    pull: (po, onProgress) =>
      serializePull(async () => {
        const profile: EngineProfile = EngineProfileSchema.parse(po.profile);
        const signal = po.signal;
        const existing = readManifestFile(manifestPath);
        const pinned = new Map<string, string>();
        if (!po.update)
          for (const f of existing?.files ?? []) if (HEX40.test(f.revision)) pinned.set(f.repo, f.revision);
        const sources = modelSourcesFor(profile, {
          ...(po.includeDreamBase !== undefined ? { includeDreamBase: po.includeDreamBase } : {}),
          ...(o.revisions ? { revisions: o.revisions } : {}),
          ...(o.assetDigests ? { assetDigests: o.assetDigests } : {}),
          // A plain pull uses the release-pinned commits; `update` follows each repo's main.
          ...(po.update ? { track: true } : {}),
        }).filter((s) => !po.only || po.only.includes(s.role));

        const plan: PlannedFile[] = [];
        for (const src of sources) {
          const label = src.kind === 'hf' ? `${src.repo}:${src.include.join(',')}` : `${src.repo}:${src.asset}`;
          onProgress?.({ file: label, bytes_done: 0, bytes_total: 0, phase: 'resolving' });
          try {
            if (src.kind === 'hf') plan.push(...(await resolveHf(src, pinned.get(src.repo), signal)));
            else plan.push(await resolveGithub(src, signal));
          } catch (e) {
            if (isAbort(e, signal)) throw signal?.reason ?? e;
            onProgress?.({ file: label, bytes_done: 0, bytes_total: 0, phase: 'error', error: (e as Error).message });
            throw e;
          }
        }

        const byLocal = new Map((existing?.files ?? []).map((f) => [f.local_path, f]));
        const intermediateProfile: EngineProfile = existing?.profile ?? profile;
        const save = (updatedAt: number, targetProfile: EngineProfile) => {
          const m: ModelManifest = {
            version: 1,
            profile: targetProfile,
            files: [...byLocal.values()].sort((a, b) => a.local_path.localeCompare(b.local_path)),
            updated_at: updatedAt,
          };
          writeJsonAtomic(manifestPath, m);
          return m;
        };

        for (const f of plan) {
          if (alreadyInstalled(f, byLocal.get(f.localPath))) {
            onProgress?.({ file: f.localPath, bytes_done: f.bytes, bytes_total: f.bytes, phase: 'done' });
            continue;
          }
          log.info('downloading model file', { repo: f.repo, path: f.path, bytes: f.bytes });
          const entry = await installFile(f, signal, onProgress);
          byLocal.set(entry.local_path, entry);
          save(o.clock.now(), intermediateProfile);
        }
        // Prune stale shards from the same (repo, role) when an update changed shard counts.
        const plannedByKey = new Map<string, Set<string>>();
        for (const f of plan) {
          const k = `${f.repo}\0${f.role}`;
          let s = plannedByKey.get(k);
          if (!s) {
            s = new Set();
            plannedByKey.set(k, s);
          }
          s.add(f.localPath);
        }
        for (const [lp, entry] of [...byLocal.entries()]) {
          const keep = plannedByKey.get(`${entry.repo}\0${entry.role}`);
          if (keep && !keep.has(lp)) {
            byLocal.delete(lp);
            rmSync(safeModelPath(modelsDir, lp), { recursive: true, force: true });
          }
        }
        // A partial pull does not make the profile's models complete, so it does not switch to it.
        const manifest = save(o.clock.now(), po.only ? intermediateProfile : profile);
        rmSync(join(modelsDir, '.downloads'), { recursive: true, force: true });
        return manifest;
      }),

    async verify(vo = {}) {
      const m = readManifestFile(manifestPath);
      if (!m) return { ok: false, problems: [`no valid manifest at ${manifestPath}`] };
      const problems: string[] = [];
      for (const f of m.files) {
        let p: string;
        try {
          p = safeModelPath(modelsDir, f.local_path);
        } catch {
          problems.push(`${f.local_path}: path escapes the models directory`);
          continue;
        }
        if (!existsSync(p)) {
          problems.push(`${f.local_path}: missing`);
          continue;
        }
        const st = lstatSync(p);
        if (st.isSymbolicLink()) {
          problems.push(`${f.local_path}: symlink is not allowed inside models directory`);
          continue;
        }
        if (st.isDirectory()) {
          if (readdirSync(p).length === 0) problems.push(`${f.local_path}: extracted directory is empty`);
          continue;
        }
        if (st.size !== f.bytes) {
          problems.push(`${f.local_path}: size ${st.size} != ${f.bytes}`);
          continue;
        }
        if (!vo.quick) {
          const h = createHash('sha256');
          await hashFile(p, h);
          const got = h.digest('hex');
          if (got !== f.sha256) problems.push(`${f.local_path}: sha256 ${got} != ${f.sha256}`);
        }
      }
      return { ok: problems.length === 0, problems };
    },
  };
  return api;
}
