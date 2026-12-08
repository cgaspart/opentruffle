import { createHash } from 'node:crypto';
import type { App, BuiltinApp, CatalogEntry, CatalogIndex } from '@opentruffle/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type AppsModule, http } from '../src/index.js';
import { apps, type Harness, harness, json, minisignKeys, offlineFetch } from './helpers.js';
import { startMockMcp } from './mock-servers.js';

// `CatalogEntry.unofficial` and `App.unofficial` must agree: the signed index may set the flag over
// the manifest categories, and an installed app keeps what the catalog showed.

const base = 'https://catalog.test';
const indexUrl = `${base}/index.json`;

const manifestFor = (id: string, name: string, mcpUrl: string, categories: string[]) =>
  [
    'manifest_version: 1',
    `bundle_id: ${id}`,
    `name: ${name}`,
    `remote_mcp: { url: "${mcpUrl}", auth: none }`,
    `categories: [${categories.join(', ')}]`,
  ].join('\n');

const builtin = (id: string, categories: string[]): BuiltinApp => ({
  manifest: {
    manifest_version: 1,
    bundle_id: id,
    name: id,
    connections: 'single',
    requires_internet: false,
    categories,
  },
  foreground: () => [],
});

describe('unofficial flag from the catalog to the installed app', () => {
  let h: Harness;
  let m: AppsModule | undefined;
  let mcp: Awaited<ReturnType<typeof startMockMcp>>;

  beforeEach(async () => {
    h = harness({
      dev: false,
      builtinApps: [builtin('dev.example.site', ['browser', 'Unofficial']), builtin('dev.example.plain', ['notes'])],
    });
    mcp = await startMockMcp([{ name: 'echo', call: (a) => JSON.stringify(a) }]);
  });
  afterEach(async () => {
    await m?.close();
    await mcp.close();
    h.cleanup();
  });

  const setup = () => {
    const manifests: Record<string, string> = {
      // The index says unofficial; the manifest has no `unofficial` category.
      'flagged.yaml': manifestFor('dev.example.flagged', 'Flagged', mcp.url, ['notes']),
      // The index says official; the manifest carries the category.
      'cleared.yaml': manifestFor('dev.example.cleared', 'Cleared', mcp.url, ['notes', 'unofficial']),
      // No flag in the index: the index categories decide, and they match the manifest.
      'derived.yaml': manifestFor('dev.example.derived', 'Derived', mcp.url, ['unofficial']),
    };
    const entry = (
      id: string,
      name: string,
      file: string,
      categories: string[],
      unofficial?: boolean,
    ): CatalogEntry & { manifest_sha256: string } => ({
      bundle_id: id,
      name,
      description: name,
      version: '1.0.0',
      manifest_url: file,
      categories,
      builtin: false,
      ...(unofficial !== undefined ? { unofficial } : {}),
      manifest_sha256: createHash('sha256').update(manifests[file]!).digest('hex'),
    });
    const index: Omit<CatalogIndex, 'apps'> & { apps: ReturnType<typeof entry>[] } = {
      version: 1,
      generated_at: '2026-12-01T00:00:00Z',
      apps: [
        entry('dev.example.flagged', 'Flagged', 'flagged.yaml', ['notes'], true),
        entry('dev.example.cleared', 'Cleared', 'cleared.yaml', ['notes', 'unofficial'], false),
        entry('dev.example.derived', 'Derived', 'derived.yaml', ['unofficial']),
      ],
    };
    const body = Buffer.from(JSON.stringify(index));
    const k = minisignKeys();
    const sig = k.sign(body);
    const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
      const u = String(input instanceof Request ? input.url : input);
      if (u === indexUrl) return new Response(body);
      if (u === `${indexUrl}.minisig`) return new Response(sig);
      const file = u.startsWith(`${base}/`) ? u.slice(base.length + 1) : undefined;
      if (file && manifests[file]) return new Response(manifests[file]);
      if (file) return json({ error: 'not found' }, 404);
      return offlineFetch(input, init);
    };
    m = apps(h, { fetch: fetchFn as typeof fetch, catalog: { url: indexUrl, publicKey: k.publicKey } });
    return m;
  };

  const install = async (mod: AppsModule, id: string) => {
    const s = await mod.install({ source: id });
    expect(await mod.installer.settled(s.id)).toMatchObject({ status: 'done' });
  };

  it('keeps the catalog flag after install, in GET /apps and GET /apps/catalog', async () => {
    const mod = setup();
    const ids = ['dev.example.flagged', 'dev.example.cleared', 'dev.example.derived'];
    const before = Object.fromEntries(
      (await mod.catalog.list()).filter((e) => !e.builtin).map((e) => [e.bundle_id, e.unofficial]),
    );
    expect(before).toEqual({ 'dev.example.flagged': true, 'dev.example.cleared': false, 'dev.example.derived': true });

    for (const id of ids) await install(mod, id);

    const app = http({ ...h, apps: mod });
    const res = await app.request('/apps');
    expect(res.status).toBe(200);
    const listed = ((await res.json()) as { apps: App[] }).apps;
    expect(listed.map((a) => a.id).sort()).toEqual([...ids].sort());
    expect(Object.fromEntries(listed.map((a) => [a.id, a.unofficial]))).toEqual(before);
    for (const id of ids) expect(mod.repo.app(id)?.unofficial).toBe(before[id]);

    const after = (await mod.catalog.list()).filter((e) => !e.builtin);
    expect(after.every((e) => e.installed)).toBe(true);
    expect(Object.fromEntries(after.map((e) => [e.bundle_id, e.unofficial]))).toEqual(before);
  });

  it('uses the manifest categories for apps not installed from a catalog index', async () => {
    const mod = setup();
    const catalog = Object.fromEntries(
      (await mod.catalog.list()).filter((e) => e.builtin).map((e) => [e.bundle_id, e.unofficial]),
    );
    expect(catalog).toEqual({ 'dev.example.site': true, 'dev.example.plain': false });
    for (const id of Object.keys(catalog)) {
      await install(mod, id);
      expect(mod.repo.runtime(id)?.install_config.unofficial).toBeUndefined();
      expect(mod.repo.app(id)?.unofficial).toBe(catalog[id]);
    }
  });
});
