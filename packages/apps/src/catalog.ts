import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type CatalogEntry, CatalogIndex, hasUnofficialCategory, PATHS } from '@opentruffle/shared';
import { z } from 'zod';
import type { AppsRuntime } from './connections.js';
import {
  imageRepository,
  isValidOciRef,
  type LoadedManifest,
  ManifestError,
  parseManifest,
  SHA256_DIGEST_RE,
} from './manifest.js';
import { MinisignError, parseMinisignPublicKey, verifyMinisign } from './minisign.js';

// ---------------------------------------------------------------------------
// App Store (§4.9, A9): the curated `opentruffle/apps` index, minisign-verified on every fetch,
// merged with the built-in connectors. Disabled in air-gap mode (§6.3).
// ---------------------------------------------------------------------------

export const DEFAULT_CATALOG_URL = 'https://raw.githubusercontent.com/opentruffle/apps/main/index.json';
/** The release signing key install.sh places next to the config (deploy/lib/common.sh OT_PUBKEY_FILE). */
export const DEFAULT_CATALOG_PUBKEY_FILE = join(PATHS.configFile, '..', 'minisign.pub');

export interface CatalogOptions {
  url?: string;
  /** minisign public key (base64 line or file contents); default `$OT_APPS_PUBKEY`, then the release key file. */
  publicKey?: string;
  publicKeyFile?: string;
  /** Cache lifetime of a verified index (default 1 h). */
  ttlMs?: number;
}

export interface Catalog {
  list(q?: string): Promise<CatalogEntry[]>;
  find(bundleId: string): Promise<CatalogEntry | undefined>;
  /** Download, verify against the entry and parse an entry's manifest. */
  manifest(entry: CatalogEntry): Promise<LoadedManifest>;
  /** Drop the cached index. */
  invalidate(): void;
}

export class CatalogError extends Error {
  override name = 'CatalogError';
}

function resolvePublicKey(o: CatalogOptions): string | null {
  if (o.publicKey) return o.publicKey;
  if (process.env.OT_APPS_PUBKEY) return process.env.OT_APPS_PUBKEY;
  const file = o.publicKeyFile ?? DEFAULT_CATALOG_PUBKEY_FILE;
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

const matches = (e: CatalogEntry, q: string) => {
  const hay = [e.name, e.description, e.bundle_id, ...e.categories].join(' ').toLowerCase();
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((t) => hay.includes(t));
};

/**
 * Integrity of each entry's manifest (contract gap: `CatalogEntry` has no field for it). The
 * signed index may carry `manifest_sha256` per app, read from the verified raw JSON; otherwise
 * the manifest must have its own `<manifest_url>.minisig` signed with the same key.
 */
const RawEntryHashes = z.object({
  apps: z.array(z.looseObject({ bundle_id: z.string(), manifest_sha256: z.string().optional() })),
});

export const MAX_CATALOG_RESPONSE_BYTES = 2 * 1024 * 1024;

export function createCatalog(rt: AppsRuntime, o: CatalogOptions = {}): Catalog {
  const url = o.url ?? DEFAULT_CATALOG_URL;
  const ttl = o.ttlMs ?? 3600_000;
  let cache: { at: number; entries: CatalogEntry[]; hashes: Map<string, string> } | null = null;
  let highestGeneratedAt: number | null = null;
  const log = rt.deps.log.child({ pkg: 'apps', part: 'catalog' });

  const builtinEntries = (): CatalogEntry[] =>
    [...rt.builtins.values()].map((b) => ({
      bundle_id: b.manifest.bundle_id,
      name: b.manifest.name,
      description: b.manifest.description ?? '',
      version: b.manifest.version ?? '0.0.0',
      manifest_url: `builtin:${b.manifest.bundle_id}`,
      categories: b.manifest.categories ?? [],
      builtin: true,
    }));

  const fetchText = async (u: string): Promise<{ text: string; bytes: Buffer }> => {
    const res = await rt.fetch(u, {
      signal: AbortSignal.timeout(20_000),
      headers: { accept: 'application/json, text/plain, */*' },
    });
    if (!res.ok) throw new CatalogError(`GET ${u} answered ${res.status}`);
    const cl = res.headers.get('content-length');
    if (cl !== null) {
      const n = Number(cl);
      if (Number.isFinite(n) && n > MAX_CATALOG_RESPONSE_BYTES) {
        await res.body?.cancel().catch(() => undefined);
        throw new CatalogError(`GET ${u} response exceeds ${MAX_CATALOG_RESPONSE_BYTES} bytes`);
      }
    }
    let bytes: Buffer;
    if (res.body) {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > MAX_CATALOG_RESPONSE_BYTES) {
            await reader.cancel().catch(() => undefined);
            throw new CatalogError(`GET ${u} response exceeds ${MAX_CATALOG_RESPONSE_BYTES} bytes`);
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      bytes = Buffer.concat(chunks, total);
    } else {
      bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length > MAX_CATALOG_RESPONSE_BYTES) {
        throw new CatalogError(`GET ${u} response exceeds ${MAX_CATALOG_RESPONSE_BYTES} bytes`);
      }
    }
    return { text: bytes.toString('utf8'), bytes };
  };

  const remoteEntries = async (): Promise<CatalogEntry[]> => {
    if (rt.deps.settings.get('airgap')) return [];
    if (cache && rt.deps.clock.now() - cache.at < ttl) return cache.entries;
    try {
      const keyText = resolvePublicKey(o);
      const index = await fetchText(url);
      if (keyText) {
        const sig = await fetchText(`${url}.minisig`);
        verifyMinisign(index.bytes, sig.text, parseMinisignPublicKey(keyText));
      } else if (!rt.deps.config.dev) {
        throw new CatalogError('no minisign public key for the app index; refusing an unverified catalog');
      } else {
        log.warn('dev mode: using the app index without signature verification');
      }
      const parsed = CatalogIndex.safeParse(JSON.parse(index.text));
      if (!parsed.success) throw new CatalogError(`app index is malformed: ${parsed.error.issues[0]?.message ?? ''}`);
      const generatedAt = Date.parse(parsed.data.generated_at);
      if (!Number.isFinite(generatedAt)) {
        throw new CatalogError(`app index has invalid generated_at: ${parsed.data.generated_at}`);
      }
      if (highestGeneratedAt !== null && generatedAt < highestGeneratedAt) {
        throw new CatalogError(
          `app index rollback rejected (${parsed.data.generated_at} is older than ${new Date(highestGeneratedAt).toISOString()})`,
        );
      }
      highestGeneratedAt = generatedAt;
      const entries = parsed.data.apps.map((e) => ({
        ...e,
        builtin: false,
        manifest_url: new URL(e.manifest_url, url).href,
      }));
      const hashes = new Map<string, string>();
      const raw = RawEntryHashes.safeParse(JSON.parse(index.text));
      for (const a of raw.success ? raw.data.apps : []) {
        if (a.manifest_sha256 && /^[a-f0-9]{64}$/i.test(a.manifest_sha256)) {
          hashes.set(a.bundle_id, a.manifest_sha256.toLowerCase());
        }
      }
      cache = { at: rt.deps.clock.now(), entries, hashes };
      return entries;
    } catch (err) {
      const msg =
        err instanceof MinisignError ? `app index signature rejected: ${err.message}` : (err as Error).message;
      log.warn('app catalog unavailable', { err: msg });
      if (err instanceof MinisignError) cache = null;
      return cache?.entries ?? [];
    }
  };

  const all = async () => {
    const remote = await remoteEntries();
    const builtins = builtinEntries();
    const ids = new Set(builtins.map((b) => b.bundle_id));
    return [...builtins, ...remote.filter((e) => !ids.has(e.bundle_id))].map((e) => ({
      ...e,
      installed: rt.repo.app(e.bundle_id) !== undefined,
      // The signed index may say so itself; otherwise the `unofficial` category marks it.
      unofficial: e.unofficial ?? hasUnofficialCategory(e.categories),
    }));
  };

  /** The manifest bytes must match the signed index's hash or carry their own valid signature. */
  const verifyManifest = async (entry: CatalogEntry, bytes: Buffer) => {
    if (!cache || cache.entries.every((e) => e.bundle_id !== entry.bundle_id)) await remoteEntries();
    const expected = cache?.hashes.get(entry.bundle_id);
    if (expected) {
      const actual = createHash('sha256').update(bytes).digest('hex');
      if (actual !== expected) {
        throw new CatalogError(`${entry.bundle_id}: manifest does not match the signed app index (sha256 ${actual})`);
      }
      return;
    }
    const keyText = resolvePublicKey(o);
    if (keyText) {
      let sig: string;
      try {
        sig = (await fetchText(`${entry.manifest_url}.minisig`)).text;
      } catch (err) {
        throw new CatalogError(
          `${entry.bundle_id}: the manifest is neither hashed in the signed index nor signed (${(err as Error).message})`,
        );
      }
      try {
        verifyMinisign(bytes, sig, parseMinisignPublicKey(keyText));
      } catch (err) {
        throw new CatalogError(`${entry.bundle_id}: manifest signature rejected: ${(err as Error).message}`);
      }
      return;
    }
    if (!rt.deps.config.dev) throw new CatalogError(`${entry.bundle_id}: cannot verify the manifest without a key`);
    log.warn('dev mode: using an unverified catalog manifest', { app: entry.bundle_id });
  };

  return {
    async list(q) {
      const entries = await all();
      if (!q?.trim()) return entries.sort((a, b) => a.name.localeCompare(b.name));
      const ql = q.trim().toLowerCase();
      return entries
        .filter((e) => matches(e, ql))
        .sort(
          (a, b) =>
            Number(!a.name.toLowerCase().includes(ql)) - Number(!b.name.toLowerCase().includes(ql)) ||
            a.name.localeCompare(b.name),
        );
    },
    async find(bundleId) {
      return (await all()).find((e) => e.bundle_id === bundleId);
    },
    async manifest(entry) {
      if (entry.builtin) throw new CatalogError('built-in apps have no manifest file');
      if (rt.deps.settings.get('airgap')) throw new CatalogError('the app catalog is disabled in air-gap mode');
      if (entry.digest !== undefined && !SHA256_DIGEST_RE.test(entry.digest)) {
        throw new CatalogError(`${entry.bundle_id}: invalid catalog digest "${entry.digest}"`);
      }
      if (entry.image !== undefined && !isValidOciRef(entry.image)) {
        throw new CatalogError(`${entry.bundle_id}: invalid catalog image "${entry.image}"`);
      }
      const { text, bytes } = await fetchText(entry.manifest_url);
      await verifyManifest(entry, bytes);
      const loaded = parseManifest(text);
      if (loaded.manifest.bundle_id !== entry.bundle_id) {
        throw new ManifestError(
          `manifest bundle_id ${loaded.manifest.bundle_id} does not match catalog entry ${entry.bundle_id}`,
        );
      }
      // The signed index pins the image digest; the manifest cannot swap the code. Outside dev
      // mode an image entry must be pinned: a tag could be re-pushed after review.
      if (loaded.manifest.image && !entry.digest && !rt.deps.config.dev) {
        throw new CatalogError(`${entry.bundle_id}: the catalog does not pin an image digest for this app`);
      }
      if (entry.image || entry.digest) {
        const ref = entry.image ?? loaded.manifest.image ?? '';
        if (!ref) throw new ManifestError(`${entry.bundle_id}: the catalog lists a digest but no image`);
        if (!isValidOciRef(ref)) throw new CatalogError(`${entry.bundle_id}: invalid image reference "${ref}"`);
        loaded.manifest.image = entry.digest ? `${imageRepository(ref)}@${entry.digest}` : ref;
        delete loaded.manifest.build;
      }
      return loaded;
    },
    invalidate() {
      cache = null;
    },
  };
}
