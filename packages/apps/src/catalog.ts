import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type CatalogEntry, CatalogIndex, PATHS } from '@opentruffle/shared';
import type { AppsRuntime } from './connections.js';
import { imageRepository, type LoadedManifest, ManifestError, parseManifest } from './manifest.js';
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

export function createCatalog(rt: AppsRuntime, o: CatalogOptions = {}): Catalog {
  const url = o.url ?? DEFAULT_CATALOG_URL;
  const ttl = o.ttlMs ?? 3600_000;
  let cache: { at: number; entries: CatalogEntry[] } | null = null;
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
    const bytes = Buffer.from(await res.arrayBuffer());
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
      const entries = parsed.data.apps.map((e) => ({
        ...e,
        builtin: false,
        manifest_url: new URL(e.manifest_url, url).href,
      }));
      cache = { at: rt.deps.clock.now(), entries };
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
    }));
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
      const { text } = await fetchText(entry.manifest_url);
      const loaded = parseManifest(text);
      if (loaded.manifest.bundle_id !== entry.bundle_id) {
        throw new ManifestError(
          `manifest bundle_id ${loaded.manifest.bundle_id} does not match catalog entry ${entry.bundle_id}`,
        );
      }
      // The signed index pins the image digest; the manifest cannot swap the code.
      if (entry.image || entry.digest) {
        const ref = entry.image ?? loaded.manifest.image ?? '';
        if (!ref) throw new ManifestError(`${entry.bundle_id}: the catalog lists a digest but no image`);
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
