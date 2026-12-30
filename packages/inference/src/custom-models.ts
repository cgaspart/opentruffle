/**
 * Discovery, resumable download, SHA-256 verification and separate inventory for
 * user-requested models (docs/server-tasks.md).
 *
 * Stored under `<dataDir>/models/custom/` with `<dataDir>/models/custom/manifest.json`,
 * strictly separate from the active engine profile's `models/manifest.json` so downloads
 * never disturb or restart the serving model.
 */

import { createHash } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { newId, sleep } from '@opentruffle/kernel';
import {
  type CustomModelCatalogPort,
  type CustomModelDownloadProgress,
  type CustomModelEntry,
  CustomModelManifest,
  DATA_SUBDIRS,
  DEFAULT_TRUSTED_MODEL_ORGS,
  type DiscoveredModelCandidate,
  type HardwareProfile,
  type InferenceDeps,
} from '@opentruffle/shared';

export interface CustomModelCatalogOptions extends InferenceDeps {
  dataDir: string;
  /** Default https://huggingface.co */
  hfEndpoint?: string;
  /** Optional HF token (default env HF_TOKEN). */
  hfToken?: string;
  /** Attempts after a transient network error (default 4). */
  retries?: number;
  /** First retry delay in ms (default 1500, doubling). */
  retryDelayMs?: number;
  /** Free space reserved for OS and database (default 2 GiB). */
  reserveFreeBytes?: number;
  /** Injectable free disk check (defaults to statfsSync). */
  freeDiskBytes?: (dir: string) => number;
  env?: Record<string, string | undefined>;
}

export class CustomModelError extends Error {
  constructor(
    readonly code:
      | 'not_found'
      | 'incompatible'
      | 'budget_exceeded'
      | 'disk_full'
      | 'verification_failed'
      | 'network'
      | 'invalid',
    message: string,
    o?: { cause?: unknown },
  ) {
    super(message, o);
    this.name = 'CustomModelError';
  }
}

const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const REPO_ID_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const DEFAULT_RESERVE_FREE_BYTES = 2 * 1024 ** 3;

/** Conservative memory headroom per hardware profile for single-model GGUF selection. */
const HARDWARE_MODEL_BUDGET_BYTES: Record<HardwareProfile, number> = {
  'strix-128': 80 * 1024 ** 3,
  'strix-64': 40 * 1024 ** 3,
  cuda: 20 * 1024 ** 3,
  'apple-silicon': 32 * 1024 ** 3,
};

/** Preferred GGUF quantizations, highest priority first. */
const QUANT_PREFERENCE = ['Q4_K_M', 'Q5_K_M', 'Q6_K', 'Q4_K_S', 'Q8_0', 'IQ4_XS', 'Q5_K_S', 'Q3_K_M', 'Q4_0'] as const;

const QUANT_RE = /(?:^|[-_.])((?:I?Q\d(?:_[A-Z0-9]+)*|F16|BF16|F32))(?=[-_.]|\.gguf$)/i;

export function parseQuantization(filename: string): string | null {
  const m = QUANT_RE.exec(filename);
  return m?.[1] ? m[1].toUpperCase() : null;
}

export function normalizeModelSearchQuery(raw: string): {
  directRepo: string | null;
  searchTerm: string;
  family: string;
  requestedQuant: string | null;
} {
  const trimmed = raw.trim();
  const quantMatch = QUANT_RE.exec(trimmed);
  const requestedQuant = quantMatch?.[1] ? quantMatch[1].toUpperCase() : null;
  const repoCandidate = trimmed.split(/\s+/).find((tok) => REPO_ID_RE.test(tok));
  if (repoCandidate) {
    const repoPart = repoCandidate.split('/')[1] ?? repoCandidate;
    return {
      directRepo: repoCandidate,
      searchTerm: repoCandidate,
      family: repoPart.replace(/-GGUF$/i, ''),
      requestedQuant,
    };
  }
  // Strip conversational boilerplate ("download the latest mistral model" → "mistral").
  const cleaned = trimmed
    .replace(
      /\b(download|pull|fetch|get|install|grab|the|latest|newest|recent|model|models|gguf|please|for|me)\b/gi,
      ' ',
    )
    .replace(/\s+/g, ' ')
    .trim();
  const term = cleaned || trimmed;
  const family = term.split(/\s+/)[0] ?? term;
  return { directRepo: null, searchTerm: term, family, requestedQuant };
}

function readCustomManifest(path: string): CustomModelManifest {
  if (!existsSync(path)) return { version: 1, models: [], updated_at: 0 };
  try {
    return CustomModelManifest.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return { version: 1, models: [], updated_at: 0 };
  }
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

async function sha256File(path: string): Promise<string> {
  return await new Promise<string>((resolveDone, reject) => {
    const hash = createHash('sha256');
    const s = createReadStream(path);
    s.on('data', (chunk) => hash.update(chunk));
    s.on('end', () => resolveDone(hash.digest('hex')));
    s.on('error', reject);
  });
}

function safeCustomPath(modelsRoot: string, relPath: string): string {
  if (!relPath || relPath.includes('\0') || isAbsolute(relPath)) {
    throw new CustomModelError('invalid', `unsafe model path: ${JSON.stringify(relPath)}`);
  }
  const root = resolve(modelsRoot);
  const full = resolve(root, relPath);
  const rel = relative(root, full);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new CustomModelError('invalid', `model path escapes models directory: ${relPath}`);
  }
  return full;
}

function defaultFreeDiskBytes(dir: string): number {
  mkdirSync(dir, { recursive: true });
  const st = statfsSync(dir);
  return Number(st.bavail) * Number(st.bsize);
}

function isAbort(e: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || (e instanceof Error && e.name === 'AbortError');
}

function safeSegment(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '_');
}

interface HfModelListItem {
  id?: string;
  modelId?: string;
  gated?: boolean | string;
  lastModified?: string;
  downloads?: number;
  tags?: string[];
}

interface HfTreeEntry {
  type: string;
  path: string;
  size?: number;
  lfs?: { oid?: string; sha256?: string; size?: number };
}

export function createCustomModelCatalog(o: CustomModelCatalogOptions): CustomModelCatalogPort {
  const doFetch = o.fetch ?? fetch;
  const hf = (o.hfEndpoint ?? 'https://huggingface.co').replace(/\/+$/, '');
  const token = o.hfToken ?? (o.env ?? process.env).HF_TOKEN;
  const retries = o.retries ?? 4;
  const retryDelay = o.retryDelayMs ?? 1500;
  const defaultReserve = o.reserveFreeBytes ?? DEFAULT_RESERVE_FREE_BYTES;
  const freeDisk = o.freeDiskBytes ?? defaultFreeDiskBytes;
  const modelsDir = join(o.dataDir, DATA_SUBDIRS.models);
  const customModelsDir = join(o.dataDir, DATA_SUBDIRS.customModels);
  const manifestPath = join(o.dataDir, DATA_SUBDIRS.customModelManifest);
  const log = o.log.child({ mod: 'custom-models' });

  const authHeaders = (): Record<string, string> => (token ? { authorization: `Bearer ${token}` } : {});

  async function getJson<T>(url: string, signal?: AbortSignal): Promise<{ body: T; res: Response }> {
    let res: Response;
    try {
      res = await doFetch(url, {
        headers: { accept: 'application/json', ...authHeaders() },
        ...(signal ? { signal } : {}),
      });
    } catch (e) {
      if (isAbort(e, signal)) throw signal?.reason ?? e;
      throw new CustomModelError('network', `Failed to reach ${url}: ${(e as Error).message}`, { cause: e });
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new CustomModelError(
        res.status === 404 ? 'not_found' : 'network',
        `GET ${url} failed (${res.status}): ${text.slice(0, 200)}`,
      );
      throw Object.assign(err, { status: res.status });
    }
    return { body: (await res.json()) as T, res };
  }

  async function inspectRepo(
    repo: string,
    trustedOrgs: ReadonlySet<string>,
    requestedQuant: string | null,
    maxMemoryBytes: number,
    signal?: AbortSignal,
  ): Promise<{
    repo: string;
    publisher: string;
    revision: string;
    gated: boolean;
    trusted: boolean;
    ggufFiles: { filename: string; bytes: number; sha256: string | null; quant: string | null }[];
    otherWeights: boolean;
  }> {
    const publisher = repo.split('/')[0] ?? '';
    const trusted = trustedOrgs.has(publisher.toLowerCase());
    let gated = false;
    let sha = '';
    try {
      const { body } = await getJson<{ sha?: string; gated?: boolean | string }>(
        `${hf}/api/models/${repo}/revision/main`,
        signal,
      );
      gated = Boolean(body.gated);
      sha = body.sha ?? '';
    } catch (e) {
      const status = (e as { status?: number }).status;
      if (status === 401 || status === 403) {
        gated = true;
      } else {
        throw e;
      }
    }
    if (!HEX40.test(sha)) {
      if (gated) {
        // Fallback: fetch metadata to see if a SHA is published while gated.
        const { body } = await getJson<{ sha?: string; gated?: boolean | string }>(
          `${hf}/api/models/${repo}`,
          signal,
        ).catch(() => ({ body: {} as { sha?: string; gated?: boolean | string } }));
        sha = body.sha ?? '';
        if (body.gated) gated = true;
      }
      if (!HEX40.test(sha)) {
        throw new CustomModelError('invalid', `${repo}: could not resolve a 40-character commit SHA`);
      }
    }

    const entries: HfTreeEntry[] = [];
    const hfOrigin = new URL(hf).origin;
    const seen = new Set<string>();
    let url: string | undefined = `${hf}/api/models/${repo}/tree/${sha}?recursive=true`;
    while (url) {
      if (seen.has(url) || seen.size >= 50) {
        throw new CustomModelError('network', `${repo}@${sha}: tree pagination exceeded limit`);
      }
      seen.add(url);
      const { body, res } = await getJson<HfTreeEntry[]>(url, signal);
      entries.push(...body);
      const next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') ?? '');
      if (next?.[1]) {
        const nextUrl = new URL(next[1], url);
        if (nextUrl.origin !== hfOrigin) {
          throw new CustomModelError('network', `${repo}@${sha}: refused cross-origin pagination link`);
        }
        url = nextUrl.toString();
      } else {
        url = undefined;
      }
    }

    const ggufFiles = entries
      .filter(
        (e) =>
          e.type === 'file' &&
          /\.gguf$/i.test(e.path) &&
          !/mmproj/i.test(e.path) &&
          !/-\d{5}-of-\d{5}\.gguf$/i.test(e.path),
      )
      .map((e) => {
        const rawSha = (e.lfs?.oid ?? e.lfs?.sha256)?.toLowerCase() ?? null;
        return {
          filename: e.path,
          bytes: e.lfs?.size ?? e.size ?? 0,
          sha256: rawSha && HEX64.test(rawSha) ? rawSha : null,
          quant: parseQuantization(e.path),
        };
      });

    // Sort by requested quant, then preference order, then fit within memory budget.
    const quantScore = (q: string | null): number => {
      if (requestedQuant && q === requestedQuant) return -100;
      if (!q) return 50;
      const idx = QUANT_PREFERENCE.indexOf(q as (typeof QUANT_PREFERENCE)[number]);
      return idx >= 0 ? idx : 40;
    };
    ggufFiles.sort((a, b) => {
      const aFits = a.bytes === 0 || a.bytes <= maxMemoryBytes ? 0 : 1;
      const bFits = b.bytes === 0 || b.bytes <= maxMemoryBytes ? 0 : 1;
      if (aFits !== bFits) return aFits - bFits;
      const qs = quantScore(a.quant) - quantScore(b.quant);
      if (qs !== 0) return qs;
      return a.bytes - b.bytes;
    });

    const otherWeights = entries.some((e) => e.type === 'file' && /\.safetensors$/i.test(e.path));
    return { repo, publisher, revision: sha, gated, trusted, ggufFiles, otherWeights };
  }

  function findExisting(
    repo: string,
    revision: string,
    filename: string,
    sha256: string | null,
  ): CustomModelEntry | null {
    const manifest = readCustomManifest(manifestPath);
    for (const entry of manifest.models) {
      if (entry.repo !== repo || entry.revision !== revision || entry.filename !== filename) continue;
      if (sha256 && entry.sha256 !== sha256) continue;
      const full = safeCustomPath(modelsDir, entry.local_path);
      if (!existsSync(full)) continue;
      const st = lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile() || st.size !== entry.bytes) continue;
      return entry;
    }
    return null;
  }

  const catalog: CustomModelCatalogPort = {
    customModelsDir,

    list() {
      return readCustomManifest(manifestPath).models;
    },

    totalBytes() {
      return readCustomManifest(manifestPath).models.reduce((sum, m) => sum + m.bytes, 0);
    },

    async discover(query, opts = {}) {
      const trustedList = opts.trustedOrgs ?? DEFAULT_TRUSTED_MODEL_ORGS;
      const trustedSet = new Set(trustedList.map((s) => s.toLowerCase()));
      const maxMemoryBytes = opts.maxMemoryBytes ?? HARDWARE_MODEL_BUDGET_BYTES[o.config.hardware];
      const norm = normalizeModelSearchQuery(query);

      let candidateRepos: string[] = [];
      let newestIncompatibleNote: string | null = null;

      if (norm.directRepo) {
        candidateRepos = [norm.directRepo];
      } else {
        const searchUrl = `${hf}/api/models?search=${encodeURIComponent(norm.searchTerm)}&sort=lastModified&direction=-1&limit=25&filter=gguf`;
        const { body } = await getJson<HfModelListItem[]>(searchUrl, opts.signal);
        const items = Array.isArray(body) ? body : [];
        const scored = items
          .map((item) => {
            const id = item.id ?? item.modelId ?? '';
            if (!REPO_ID_RE.test(id)) return null;
            const org = id.split('/')[0]!.toLowerCase();
            const trusted = trustedSet.has(org);
            const hasGguf = /gguf/i.test(id) || Boolean(item.tags?.some((t) => t.toLowerCase() === 'gguf'));
            const modified = item.lastModified ? Date.parse(item.lastModified) : 0;
            return { id, trusted, hasGguf, modified, gated: Boolean(item.gated) };
          })
          .filter((x): x is NonNullable<typeof x> => x !== null);

        // Prefer trusted repos ordered newest first so an older compatible release never silently
        // substitutes for a newer incompatible one without notifying the owner.
        scored.sort((a, b) => {
          if (a.trusted !== b.trusted) return a.trusted ? -1 : 1;
          if (b.modified !== a.modified) return b.modified - a.modified;
          if (a.hasGguf !== b.hasGguf) return a.hasGguf ? -1 : 1;
          return 0;
        });
        candidateRepos = scored.map((s) => s.id).slice(0, 6);
      }

      if (candidateRepos.length === 0) {
        throw new CustomModelError('not_found', `No compatible GGUF models found on Hugging Face for “${query}”.`);
      }

      const alternatives: DiscoveredModelCandidate['alternatives'] = [];
      let chosen: DiscoveredModelCandidate | null = null;

      for (const repo of candidateRepos) {
        let info: Awaited<ReturnType<typeof inspectRepo>>;
        try {
          info = await inspectRepo(repo, trustedSet, norm.requestedQuant, maxMemoryBytes, opts.signal);
        } catch (e) {
          if (isAbort(e, opts.signal)) throw e;
          if (norm.directRepo) throw e;
          log.debug('skipping candidate model repo during discovery', { repo, err: (e as Error).message });
          continue;
        }
        if (info.ggufFiles.length === 0) {
          if (!newestIncompatibleNote) {
            newestIncompatibleNote = info.otherWeights
              ? `${repo} only publishes safetensors weights (no single-file GGUF).`
              : `${repo} contains no compatible single-file GGUF weights.`;
          }
          continue;
        }
        const best = info.ggufFiles[0]!;
        for (const extra of info.ggufFiles.slice(1, 4)) {
          alternatives.push({
            repo: info.repo,
            filename: extra.filename,
            quantization: extra.quant,
            bytes: extra.bytes,
          });
        }
        const fitsMemory = best.bytes === 0 || best.bytes <= maxMemoryBytes;
        const compatibilityNote = !fitsMemory
          ? `${best.filename} (${Math.round(best.bytes / 1024 ** 3)} GB) exceeds the ${Math.round(maxMemoryBytes / 1024 ** 3)} GB memory budget for ${o.config.hardware}.`
          : newestIncompatibleNote
            ? `Substituted compatible GGUF release because ${newestIncompatibleNote}`
            : null;
        const existing = findExisting(info.repo, info.revision, best.filename, best.sha256);
        const encodedPath = best.filename.split('/').map(encodeURIComponent).join('/');
        chosen = {
          query,
          family: norm.family,
          repo: info.repo,
          publisher: info.publisher,
          revision: info.revision,
          filename: best.filename,
          quantization: best.quant,
          format: 'gguf',
          bytes: best.bytes,
          sha256: best.sha256,
          download_url: `${hf}/${info.repo}/resolve/${info.revision}/${encodedPath}`,
          gated: info.gated,
          trusted: info.trusted,
          compatible: fitsMemory && newestIncompatibleNote === null,
          compatibility_note: compatibilityNote,
          already_downloaded: existing !== null,
          existing_entry_id: existing?.id ?? null,
          alternatives: alternatives.slice(0, 5),
        };
        break;
      }

      if (!chosen) {
        throw new CustomModelError(
          'incompatible',
          newestIncompatibleNote ?? `No compatible GGUF release found for “${query}”.`,
        );
      }
      return chosen;
    },

    async download(candidate, opts = {}, onProgress) {
      if (!HEX40.test(candidate.revision)) {
        throw new CustomModelError('invalid', 'Model revision must be a pinned 40-character commit SHA.');
      }
      const existing = findExisting(candidate.repo, candidate.revision, candidate.filename, candidate.sha256);
      if (existing) {
        onProgress?.({
          file: existing.local_path,
          bytes_done: existing.bytes,
          bytes_total: existing.bytes,
          phase: 'done',
        });
        return existing;
      }

      const relPath = `${DATA_SUBDIRS.customModels.replace(/^models\//, '')}/${safeSegment(candidate.repo)}/${safeSegment(candidate.filename.replace(/\//g, '__'))}`;
      const target = safeCustomPath(modelsDir, relPath);
      const part = `${target}.part`;
      mkdirSync(dirname(target), { recursive: true });

      const currentPartBytes = existsSync(part) && !lstatSync(part).isSymbolicLink() ? statSync(part).size : 0;
      const remainingBytes = Math.max(0, candidate.bytes - currentPartBytes);
      const reserveFreeBytes = opts.reserveFreeBytes ?? defaultReserve;

      // Enforce owner's storage budget BEFORE downloading.
      if (opts.budgetBytes !== undefined) {
        const used = catalog.totalBytes();
        if (used + candidate.bytes > opts.budgetBytes) {
          throw new CustomModelError(
            'budget_exceeded',
            `Download needs ${candidate.bytes} bytes; custom model inventory would reach ${used + candidate.bytes} bytes, above the ${opts.budgetBytes}-byte budget.`,
          );
        }
      }

      // Reserve free space for the OS and SQLite database.
      const free = freeDisk(customModelsDir);
      if (free < remainingBytes + reserveFreeBytes) {
        throw new CustomModelError(
          'disk_full',
          `Insufficient disk space: ${free} bytes free, need ${remainingBytes} bytes plus ${reserveFreeBytes} bytes reserved.`,
        );
      }

      const emit = (phase: CustomModelDownloadProgress['phase'], done: number, error?: string) =>
        onProgress?.({
          file: relPath,
          bytes_done: done,
          bytes_total: candidate.bytes,
          phase,
          ...(error ? { error } : {}),
        });

      const downloadOnce = async (): Promise<string> => {
        let lastEtag: string | undefined;
        let lastEmit = -1;
        const step = Math.max(1, Math.floor(candidate.bytes / 100));
        for (let attempt = 0; ; attempt++) {
          let have = existsSync(part) && !lstatSync(part).isSymbolicLink() ? statSync(part).size : 0;
          if (candidate.bytes > 0 && have > candidate.bytes) {
            rmSync(part, { force: true });
            have = 0;
            lastEtag = undefined;
          }
          try {
            if (!(candidate.bytes > 0 && have === candidate.bytes)) {
              const res = await doFetch(candidate.download_url, {
                headers: {
                  ...authHeaders(),
                  ...(have > 0 ? { range: `bytes=${have}-`, ...(lastEtag ? { 'if-range': lastEtag } : {}) } : {}),
                },
                ...(opts.signal ? { signal: opts.signal } : {}),
              });
              if (res.status === 416 && have > 0) {
                await res.body?.cancel();
              } else if (!res.ok) {
                const text = await res.text().catch(() => '');
                const err = new CustomModelError(
                  'network',
                  `Download ${candidate.repo}/${candidate.filename} failed (${res.status}): ${text.slice(0, 200)}`,
                );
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
                  if (
                    !cr ||
                    Number(cr[1]) !== have ||
                    (candidate.bytes > 0 && total !== undefined && total !== candidate.bytes)
                  ) {
                    append = false;
                  }
                }
                if (!append) have = 0;
                if (!append && res.status === 206) {
                  await res.body?.cancel();
                  rmSync(part, { force: true });
                  lastEtag = undefined;
                  throw new CustomModelError('network', 'Server returned mismatched Content-Range on resume');
                }
                const fh = await open(part, append ? 'a' : 'w');
                try {
                  let done = have;
                  emit('downloading', done);
                  if (res.body) {
                    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
                      if (opts.signal?.aborted) throw opts.signal.reason ?? new Error('Download aborted');
                      if (candidate.bytes > 0 && done + chunk.byteLength > candidate.bytes) {
                        await res.body.cancel().catch(() => {});
                        throw new CustomModelError(
                          'verification_failed',
                          `Download exceeded expected size (${done + chunk.byteLength} > ${candidate.bytes})`,
                        );
                      }
                      let offset = 0;
                      while (offset < chunk.byteLength) {
                        const { bytesWritten } = await fh.write(chunk, offset, chunk.byteLength - offset);
                        if (bytesWritten <= 0) throw new CustomModelError('network', `short write on ${part}`);
                        offset += bytesWritten;
                      }
                      done += chunk.byteLength;
                      if (done === candidate.bytes || lastEmit < 0 || done - lastEmit >= step) {
                        lastEmit = done;
                        emit('downloading', done);
                      }
                    }
                  }
                } finally {
                  await fh.close();
                }
              }
            }
            emit('verifying', candidate.bytes);
            return await sha256File(part);
          } catch (e) {
            if (isAbort(e, opts.signal)) throw opts.signal?.reason ?? e;
            if ((e as { fatal?: boolean }).fatal || attempt >= retries) throw e;
            const delay = retryDelay * 2 ** attempt;
            log.warn('custom model download interrupted; resuming', {
              repo: candidate.repo,
              file: candidate.filename,
              attempt: attempt + 1,
              delay,
              err: (e as Error).message,
            });
            await sleep(o.clock, delay, opts.signal);
          }
        }
      };

      for (let pass = 0; pass < 2; pass++) {
        const sha256 = await downloadOnce();
        const size = statSync(part).size;
        const problems: string[] = [];
        if (candidate.bytes > 0 && size !== candidate.bytes) problems.push(`size ${size} != ${candidate.bytes}`);
        if (candidate.sha256 && sha256 !== candidate.sha256) problems.push(`sha256 ${sha256} != ${candidate.sha256}`);
        if (problems.length > 0) {
          rmSync(part, { force: true });
          if (pass === 0) {
            log.warn('custom model checksum mismatch; retrying from scratch', { file: relPath, problems });
            continue;
          }
          const msg = `${candidate.repo}/${candidate.filename}: verification failed (${problems.join('; ')})`;
          emit('error', size, msg);
          throw new CustomModelError('verification_failed', msg);
        }
        renameSync(part, target);
        const entry: CustomModelEntry = {
          id: newId(),
          family: candidate.family,
          repo: candidate.repo,
          publisher: candidate.publisher,
          revision: candidate.revision,
          filename: candidate.filename,
          quantization: candidate.quantization,
          format: candidate.format,
          local_path: relPath,
          bytes: size,
          sha256,
          verified: true,
          downloaded_at: o.clock.now(),
        };
        const manifest = readCustomManifest(manifestPath);
        const filtered = manifest.models.filter((m) => m.local_path !== relPath);
        filtered.push(entry);
        filtered.sort((a, b) => a.local_path.localeCompare(b.local_path));
        writeJsonAtomic(manifestPath, {
          version: 1,
          models: filtered,
          updated_at: o.clock.now(),
        } satisfies CustomModelManifest);
        emit('done', size);
        return entry;
      }
      throw new CustomModelError('verification_failed', `Failed to verify ${candidate.repo}/${candidate.filename}`);
    },

    async verify(id) {
      const manifest = readCustomManifest(manifestPath);
      const targets = id ? manifest.models.filter((m) => m.id === id) : manifest.models;
      if (id && targets.length === 0) return { ok: false, problems: [`custom model ${id} not found`] };
      const problems: string[] = [];
      for (const m of targets) {
        let full: string;
        try {
          full = safeCustomPath(modelsDir, m.local_path);
        } catch {
          problems.push(`${m.local_path}: unsafe path`);
          continue;
        }
        if (!existsSync(full)) {
          problems.push(`${m.local_path}: missing`);
          continue;
        }
        const st = lstatSync(full);
        if (st.isSymbolicLink() || !st.isFile()) {
          problems.push(`${m.local_path}: not a regular file`);
          continue;
        }
        if (st.size !== m.bytes) {
          problems.push(`${m.local_path}: size ${st.size} != ${m.bytes}`);
          continue;
        }
        const got = await sha256File(full);
        if (got !== m.sha256) problems.push(`${m.local_path}: sha256 ${got} != ${m.sha256}`);
      }
      return { ok: problems.length === 0, problems };
    },

    remove(id) {
      const manifest = readCustomManifest(manifestPath);
      const idx = manifest.models.findIndex((m) => m.id === id);
      if (idx < 0) return false;
      const entry = manifest.models[idx]!;
      const full = safeCustomPath(modelsDir, entry.local_path);
      rmSync(full, { force: true });
      rmSync(`${full}.part`, { force: true });
      const next = manifest.models.filter((m) => m.id !== id);
      writeJsonAtomic(manifestPath, {
        version: 1,
        models: next,
        updated_at: o.clock.now(),
      } satisfies CustomModelManifest);
      return true;
    },
  };

  return catalog;
}
