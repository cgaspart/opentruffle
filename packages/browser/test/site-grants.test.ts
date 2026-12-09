import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createEventBus } from '@opentruffle/kernel';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type BrowserDriver,
  type BrowserModule,
  createAgentBrowserDriver,
  createBrowser,
  createSiteGrants,
  http,
  loginPage,
  normaliseSite,
  SITE_GRANTS_FILE,
  siteCovers,
} from '../src/index.js';
import { fakeCli, SHOP } from './fake-cli.js';
import { ctx, type Harness, harness } from './helpers.js';

// MISSING-1: authenticated sites only after the user signed in AND granted the assistant
// permission to navigate them.

let h: Harness;
let cli: ReturnType<typeof fakeCli>;
let driver: BrowserDriver;
let browser: BrowserModule;
const profilesDir = () => join(h.dataDir, 'browser-profiles');

beforeEach(() => {
  h = harness();
  cli = fakeCli({
    ...SHOP,
    'https://bank.example.org/': { title: 'Bank', elements: { e9: { role: 'heading', name: 'Balance' } } },
  });
  driver = createAgentBrowserDriver({ profilesDir: profilesDir(), run: cli.run, tmpDir: h.dataDir });
  browser = createBrowser({ ...h, driver, lookup: async () => ['93.184.216.34'] });
});
afterEach(() => h.close());

const call = (name: string, args: Record<string, unknown>) =>
  browser.provider
    .tools({ threadKind: 'main' })
    .find((t) => t.name === name)!
    .execute(args, ctx());

describe('site names', () => {
  it('normalises hosts and URLs, and covers subdomains', () => {
    expect(normaliseSite('https://www.AMCTheatres.com/showtimes?x=1')).toBe('amctheatres.com');
    expect(normaliseSite('shop.example.com:8443/path')).toBe('https://shop.example.com:8443');
    expect(normaliseSite('example.com.')).toBe('example.com');
    for (const bad of ['', 'localhost', '10.0.0.1', 'file:///etc', 'a b.com', 'javascript:alert(1)']) {
      expect(normaliseSite(bad), bad).toBeNull();
    }
    expect(siteCovers('example.com', 'shop.example.com')).toBe(true);
    expect(siteCovers('example.com', 'example.com')).toBe(true);
    expect(siteCovers('example.com', 'badexample.com')).toBe(false);
  });
});

describe('navigation grants', () => {
  it('a profile nobody signed in to browses anywhere', async () => {
    const open = await call('browser_open', { url: 'https://bank.example.org/', profile: 'research' });
    expect(open.isError).toBeFalsy();
    expect((await call('browser_snapshot', { profile: 'research' })).content).toContain('Balance');
  });

  it('a signed-in profile shows only granted sites; granting and revoking take effect at once', async () => {
    browser.grants.markSignedIn('shop');
    const blocked = await call('browser_open', { url: 'https://shop.example.com/', profile: 'shop' });
    expect(blocked).toMatchObject({ isError: true, data: { profile: 'shop', blocked: true } });
    expect(blocked.content).toContain('has not allowed browsing shop.example.com');
    expect(blocked.content).toContain('Settings → Browser');
    // Nothing was opened.
    expect(cli.calls.filter((c) => c.cmd[0] === 'open')).toHaveLength(0);

    browser.grants.grant('shop', 'www.shop.example.com');
    const open = await call('browser_open', { url: 'https://shop.example.com/', profile: 'shop' });
    expect(open.isError).toBeFalsy();
    expect(open.content).toContain('[Sign in to shop.example.com](/api/browser/vnc?profile=shop&url=');
    expect((await call('browser_snapshot', { profile: 'shop' })).content).toContain('Test shop');

    // Another site in the same signed-in profile stays off limits.
    expect((await call('browser_open', { url: 'https://bank.example.org/', profile: 'shop' })).isError).toBe(true);

    expect(browser.grants.revoke('shop', 'shop.example.com')).toBe(true);
    const snap = await call('browser_snapshot', { profile: 'shop' });
    expect(snap.isError).toBe(true);
    expect(snap.content).not.toContain('Test shop');
    const shot = await call('browser_screenshot', { profile: 'shop' });
    expect(shot.isError).toBe(true);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM attachments').get()).toEqual({ n: 0 });
  });

  it('persists grants outside the profiles dir and forgets them with the profile', async () => {
    browser.grants.markSignedIn('amc');
    browser.grants.grant('amc', 'amctheatres.com');
    const grantsFile = join(dirname(profilesDir()), SITE_GRANTS_FILE);
    const file = JSON.parse(readFileSync(grantsFile, 'utf8'));
    expect(file.profiles.amc).toMatchObject({
      signed_in_at: h.clock.now(),
      sites: { 'amctheatres.com': h.clock.now() },
    });
    const again = createSiteGrants({ profilesDir: profilesDir(), now: () => 0 });
    expect(again.access('amc')).toMatchObject({ signed_in: true, sites: [{ site: 'amctheatres.com' }] });
    expect(await browser.deleteProfile('amc')).toBe(true);
    expect(browser.grants.access('amc')).toEqual({ profile: 'amc', signed_in: false, signed_in_at: null, sites: [] });
  });

  it('site profiles from before grants existed start signed in with nothing granted', () => {
    mkdirSync(join(profilesDir(), 'amc'), { recursive: true });
    mkdirSync(join(profilesDir(), 'default'), { recursive: true });
    const g = createSiteGrants({ profilesDir: profilesDir(), now: () => 5 });
    expect(g.access('amc')).toMatchObject({ signed_in: true, sites: [] });
    expect(g.access('default').signed_in).toBe(false);
    // A damaged file fails closed for every profile (including default) without overwriting disk.
    const grantsFile = join(dirname(profilesDir()), SITE_GRANTS_FILE);
    writeFileSync(grantsFile, '{nope');
    const damaged = createSiteGrants({ profilesDir: profilesDir(), now: () => 5 });
    expect(damaged.check('amc', 'https://x.example.com/')).toMatch(/has not allowed/);
    expect(damaged.check('default', 'https://x.example.com/')).toMatch(/has not allowed/);
    expect(readFileSync(grantsFile, 'utf8')).toBe('{nope');
  });
});

describe('sign-in page and profile routes', () => {
  const app = () =>
    new Hono().route(
      '/api',
      http({
        ...h,
        bus: createEventBus({ db: h.db, clock: h.clock, log: h.log }),
        driver,
        lookup: async () => ['93.184.216.34'],
      }),
    );
  const json = (method: string, body?: unknown) => ({
    method,
    headers: { 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  it('GET /browser/vnc is read-only; POST /browser/vnc/start marks the profile; Done with allow_site grants the site', async () => {
    const page = await app().request('/api/browser/vnc?profile=shop&url=https%3A%2F%2Fshop.example.com%2F');
    const html = await page.text();
    expect(html).toContain('Let the assistant browse shop.example.com with this sign-in');
    expect(html).toContain('<input id="allow" type="checkbox">');
    expect(html).toContain('Start sign-in');
    const list = async () => (await (await app().request('/api/browser/profiles')).json()) as Record<string, unknown>;
    // GET must not mutate state or mark signed_in (HI-11 CSRF protection).
    expect((await list()).access).toEqual([]);
    const started = await app().request(
      '/api/browser/vnc/start',
      json('POST', { profile: 'shop', url: 'https://shop.example.com/' }),
    );
    expect(started.status).toBe(200);
    expect((await list()).access).toEqual([expect.objectContaining({ profile: 'shop', signed_in: true, sites: [] })]);
    const done = await app().request(
      '/api/browser/vnc/done',
      json('POST', { profile: 'shop', allow_site: 'shop.example.com' }),
    );
    expect(done.status).toBe(200);
    expect((await list()).access).toEqual([
      expect.objectContaining({
        profile: 'shop',
        signed_in: true,
        sites: [{ site: 'shop.example.com', granted_at: h.clock.now() }],
      }),
    ]);
    const bad = await app().request(
      '/api/browser/vnc/done',
      json('POST', { profile: 'shop', allow_site: 'not a site' }),
    );
    expect(bad.status).toBe(400);
  });

  it('PUT and DELETE manage the sites of a profile', async () => {
    browser.grants.markSignedIn('bank');
    const put = await app().request(
      '/api/browser/profiles/bank/sites',
      json('PUT', { site: 'https://www.bank.example.org/login' }),
    );
    expect(put.status).toBe(200);
    expect(await put.json()).toMatchObject({
      access: { profile: 'bank', signed_in: true, sites: [{ site: 'bank.example.org' }] },
    });
    expect((await app().request('/api/browser/profiles/bank/sites', json('PUT', { site: '10.0.0.1' }))).status).toBe(
      400,
    );
    expect((await app().request('/api/browser/profiles/BAD/sites', json('PUT', { site: 'x.com' }))).status).toBe(400);
    const del = await app().request('/api/browser/profiles/bank/sites/bank.example.org', { method: 'DELETE' });
    expect(await del.json()).toMatchObject({ access: { sites: [] } });
    expect(
      (await app().request('/api/browser/profiles/bank/sites/bank.example.org', { method: 'DELETE' })).status,
    ).toBe(404);
    // A profile with grants but no browser data can be deleted (forgotten).
    expect((await app().request('/api/browser/profiles/bank', { method: 'DELETE' })).status).toBe(200);
  });

  it('the HTTP routes and the tools share one module per bus', () => {
    const deps = { ...h, driver, lookup: async () => ['93.184.216.34'] as string[] };
    expect(createBrowser(deps)).toBe(browser);
    http(deps);
    expect(createBrowser(deps)).toBe(browser);
  });

  it('sign-ins, grants and revokes through another module instance reach the tools at once', async () => {
    // A second module on the same profiles directory (its own bus, so its own SiteGrants).
    const other = app();
    expect((await call('browser_open', { url: 'https://bank.example.org/', profile: 'bank' })).isError).toBeFalsy();
    await other.request('/api/browser/vnc/start', json('POST', { profile: 'bank', url: 'https://bank.example.org/' }));
    expect(await call('browser_open', { url: 'https://bank.example.org/', profile: 'bank' })).toMatchObject({
      isError: true,
      data: { blocked: true },
    });
    await other.request('/api/browser/profiles/bank/sites', json('PUT', { site: 'bank.example.org' }));
    expect((await call('browser_open', { url: 'https://bank.example.org/', profile: 'bank' })).isError).toBeFalsy();
    await other.request('/api/browser/profiles/bank/sites/bank.example.org', { method: 'DELETE' });
    expect((await call('browser_snapshot', { profile: 'bank' })).isError).toBe(true);
    await other.request('/api/browser/profiles/bank', { method: 'DELETE' });
    expect(browser.grants.access('bank').signed_in).toBe(false);
  });

  it('the page has no allow box without a site, and keeps the site out of the script verbatim', () => {
    expect(loginPage({ profile: 'a', base: '/api/browser/vnc' })).not.toContain('id="allow"');
    expect(loginPage({ profile: 'a', base: '/api/browser/vnc', site: '</script><b>' })).not.toContain('"</script>');
  });
});
