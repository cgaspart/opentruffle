import { UpdateInfo } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { SYSTEM_EXTRA_ROUTES } from '../src/routes/system.js';
import { releaseAssetName } from '../src/updates.js';
import { type Booted, boot, Client, signedIn, until } from './helpers.js';

/**
 * O6 and device health over HTTP: "Check now" forces a release check, "Download" and "Download
 * and install" work when nothing was staged, the download state is visible, and the disk figure.
 */

const API = 'https://api.example';
const asset = releaseAssetName('9.9.0');
const RELEASE = {
  tag_name: 'v9.9.0',
  body: '- Faster everything',
  assets: [
    { name: asset, browser_download_url: `https://dl.example/${asset}` },
    { name: `${asset}.minisig`, browser_download_url: `https://dl.example/${asset}.minisig` },
  ],
};

function releaseFetch(o: { hold?: Promise<void> } = {}) {
  const calls: string[] = [];
  const real = globalThis.fetch.bind(globalThis);
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(API)) {
      calls.push(url);
      return Response.json(RELEASE);
    }
    if (url.startsWith('https://dl.example/')) {
      calls.push(url);
      await o.hold;
      return new Response(`bytes of ${url}`);
    }
    return real(input, init);
  }) as typeof fetch;
  return { fetch: f, calls };
}

describe('system routes: updates and storage', () => {
  let b: Booted;
  afterEach(async () => {
    await b.close();
  });

  it('"Check now" asks GitHub even with automatic checks off, answers before the download, then installs in one click', async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const rf = releaseFetch({ hold });
    b = await boot({ start: { fetch: rf.fetch, updates: { apiBase: API, download: true } } });
    b.run.on((cmd) => cmd === 'systemctl', {});
    const c = await signedIn(b.url);

    const before = await c.req('GET', '/api/system/updates');
    expect(before.status).toBe(200);
    expect(UpdateInfo.safeParse(before.body).success).toBe(true);
    expect(before.body).toMatchObject({ enabled: false, latest: null, downloading: false, can_download: true });

    // The download is held: the check still answers, saying it is downloading.
    const checked = await c.req('POST', `/api${SYSTEM_EXTRA_ROUTES.updatesCheck.path}`);
    expect(checked.status).toBe(200);
    expect(checked.body).toMatchObject({
      latest: '9.9.0',
      available: true,
      downloaded: false,
      downloading: true,
      downloading_version: '9.9.0',
      enabled: false,
    });
    expect(rf.calls[0]).toBe(`${API}/repos/opentruffle/opentruffle/releases/latest`);
    release();
    await until(async () => (await c.req('GET', '/api/system/updates')).body.downloaded === true);
    expect((await c.req('GET', '/api/system/updates')).body).toMatchObject({ downloading: false });

    const applied = await c.req('POST', '/api/system/updates/apply');
    expect(applied.status).toBe(202);
    expect(b.run.calls.at(-1)).toEqual({
      cmd: 'systemctl',
      args: ['start', '--no-block', 'opentruffle-update.service'],
    });
  });

  it('"Download and install" downloads first and shows it, then starts the update', async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const rf = releaseFetch({ hold });
    b = await boot({ start: { fetch: rf.fetch, updates: { apiBase: API, download: true } } });
    b.run.on((cmd) => cmd === 'systemctl', {});
    // Known from an earlier check, not downloaded.
    b.ot.core.state.set('updates', { latest: '9.9.0', notes: null, checked_at: 1 });
    const c = await signedIn(b.url);

    const r = await c.req('POST', '/api/system/updates/apply');
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({
      downloaded: false,
      downloading: true,
      downloading_version: '9.9.0',
      apply_after_download: true,
    });
    expect((await c.req('GET', '/api/system/updates')).body).toMatchObject({ downloading: true });
    expect(b.run.calls.some((x) => x.cmd === 'systemctl')).toBe(false);

    release();
    await until(() => b.run.calls.some((x) => x.cmd === 'systemctl'), 5000, 'the update unit');
    expect((await c.req('GET', '/api/system/updates')).body).toMatchObject({ downloaded: true, downloading: false });
    // The owner was told while it downloaded, not only after.
    await until(() => b.ot.core.proactive.cards.active().some((x) => x.dedupe_key === 'system-update'));
  });

  it('"Download" alone stages the release; refused where core cannot download, in air-gap and for strangers', async () => {
    const rf = releaseFetch();
    b = await boot({ start: { fetch: rf.fetch, updates: { apiBase: API, download: false } } });
    b.ot.core.state.set('updates', { latest: '9.9.0', notes: null, checked_at: 1 });
    const c = await signedIn(b.url);

    const refused = await c.req<{ error: { code: string; message: string } }>(
      'POST',
      `/api${SYSTEM_EXTRA_ROUTES.updatesDownload.path}`,
    );
    expect(refused.status).toBe(501);
    expect(refused.body.error.code).toBe('download_unsupported');
    expect(refused.body.error.message).toContain('install.sh update');
    const notStaged = await c.req<{ error: { code: string } }>('POST', '/api/system/updates/apply');
    expect(notStaged.status).toBe(409);
    expect(notStaged.body.error.code).toBe('not_staged');

    expect((await new Client(b.url).req('POST', `/api${SYSTEM_EXTRA_ROUTES.updatesCheck.path}`)).status).toBe(401);
    b.ot.core.settings.set('airgap', true);
    const gapped = await c.req<{ error: { code: string } }>('POST', `/api${SYSTEM_EXTRA_ROUTES.updatesCheck.path}`);
    expect(gapped.status).toBe(409);
    expect(rf.calls).toEqual([]);
  });

  it('"Download" stages a release when core can download', async () => {
    const rf = releaseFetch();
    b = await boot({ start: { fetch: rf.fetch, updates: { apiBase: API, download: true } } });
    b.ot.core.state.set('updates', { latest: '9.9.0', notes: null, checked_at: 1 });
    const c = await signedIn(b.url);
    const r = await c.req('POST', `/api${SYSTEM_EXTRA_ROUTES.updatesDownload.path}`);
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ apply_after_download: false });
    await until(async () => (await c.req('GET', '/api/system/updates')).body.downloaded === true);
    expect(b.run.calls.some((x) => x.cmd === 'systemctl')).toBe(false);
  });

  it('reports a failed check as 502', async () => {
    const failing = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith(API)) return new Response('rate limited', { status: 403 });
      return globalThis.fetch(input, init);
    }) as typeof fetch;
    b = await boot({ start: { fetch: failing, updates: { apiBase: API, download: true } } });
    const c = await signedIn(b.url);
    const r = await c.req<{ error: { code: string; message: string } }>(
      'POST',
      `/api${SYSTEM_EXTRA_ROUTES.updatesCheck.path}`,
    );
    expect(r.status).toBe(502);
    expect(r.body.error).toMatchObject({ code: 'check_failed', message: expect.stringContaining('HTTP 403') });
  });

  it('"Check now" succeeds when the download fails, and records the download error', async () => {
    const failing = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith(API)) return Response.json(RELEASE);
      if (url.startsWith('https://dl.example/')) return new Response('bad gateway', { status: 502 });
      return globalThis.fetch(input, init);
    }) as typeof fetch;
    b = await boot({ start: { fetch: failing, updates: { apiBase: API, download: true } } });
    const c = await signedIn(b.url);
    const r = await c.req('POST', `/api${SYSTEM_EXTRA_ROUTES.updatesCheck.path}`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ latest: '9.9.0', available: true });
    await until(async () => {
      const u = (await c.req('GET', '/api/system/updates')).body;
      return u.downloading === false && typeof u.download_error === 'string';
    });
    expect((await c.req('GET', '/api/system/updates')).body).toMatchObject({
      downloaded: false,
      download_error: expect.stringContaining('HTTP 502'),
    });
    // The Home card says the download failed, not that it is still downloading.
    await until(() =>
      b.ot.core.proactive.cards
        .active()
        .some((x) => x.dedupe_key === 'system-update' && x.title === 'Could not download opentruffle 9.9.0'),
    );
  });

  it('reports free disk space under the data directory', async () => {
    b = await boot();
    const c = await signedIn(b.url);
    const r = await c.req<Record<string, unknown>>('GET', `/api${SYSTEM_EXTRA_ROUTES.storage.path}`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ path: b.dataDir, level: expect.stringMatching(/^(ok|low|critical)$/) });
    expect(r.body.total_bytes as number).toBeGreaterThan(0);
    expect((await new Client(b.url).req('GET', `/api${SYSTEM_EXTRA_ROUTES.storage.path}`)).status).toBe(401);
  });
});
