import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserError,
  checkUrl,
  checkUrlResolved,
  createAgentBrowserDriver,
  createControlServer,
  createHttpDriver,
  ensureControlToken,
  normaliseRef,
  originAllowed,
  vncToken,
} from '../src/index.js';
import { fakeCli, PNG, SHOP } from './fake-cli.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ot-browser-drv-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('refs, URLs and the control token', () => {
  it('accepts snapshot refs only', () => {
    expect(normaliseRef('e12')).toBe('@e12');
    expect(normaliseRef(' @e3 ')).toBe('@e3');
    for (const bad of ['--json', '#submit', 'e', '@x1', 12]) expect(() => normaliseRef(bad)).toThrow(BrowserError);
  });

  it('opens only http(s) pages that are not the box itself; air-gap limits to the local network', () => {
    expect(checkUrl('example.com/a', { airgap: false }).href).toBe('https://example.com/a');
    expect(checkUrl('http://192.168.1.1', { airgap: false }).host).toBe('192.168.1.1');
    for (const bad of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,x',
      'http://localhost:7300/api',
      'http://127.0.0.1:7305/health',
      'http://[::1]/',
      'http://0.0.0.0/',
      'http://169.254.169.254/latest/meta-data',
      'http://app.localhost/',
      'http://[::ffff:127.0.0.1]/',
    ]) {
      expect(() => checkUrl(bad, { airgap: false }), bad).toThrow(BrowserError);
    }
    expect(() => checkUrl('https://example.com', { airgap: true })).toThrow(/air-gap/);
    expect(checkUrl('http://router.local/', { airgap: true }).hostname).toBe('router.local');
    expect(checkUrl('http://10.0.0.2/', { airgap: true }).hostname).toBe('10.0.0.2');
  });

  it('resolves host names and refuses those that point at the box', async () => {
    const lookup = async (host: string) =>
      host === 'localtest.me' ? ['127.0.0.1'] : host === 'v6.test' ? ['2001:db8::1', '::1'] : ['93.184.216.34'];
    await expect(checkUrlResolved('http://localtest.me:7306/vnc.html', { airgap: false, lookup })).rejects.toThrow(
      /points at this box/,
    );
    await expect(checkUrlResolved('https://v6.test/', { airgap: false, lookup })).rejects.toThrow(BrowserError);
    expect((await checkUrlResolved('https://example.com/', { airgap: false, lookup })).host).toBe('example.com');
    const failing = async () => {
      throw new Error('ENOTFOUND');
    };
    await expect(checkUrlResolved('https://nowhere.test/', { airgap: false, lookup: failing })).rejects.toThrow(
      BrowserError,
    );
    await expect(checkUrlResolved('http://127.0.0.1/', { airgap: false, lookup })).rejects.toThrow(BrowserError);
  });

  it('matches credential sites by exact origin or by https host and subdomains', () => {
    const sites = ['https://www.amctheatres.com', 'erewhon.com', 'http://192.168.1.5:8080'];
    expect(originAllowed('https://www.amctheatres.com/login?x=1', sites)).toBe(true);
    expect(originAllowed('https://amctheatres.com/login', sites)).toBe(false);
    expect(originAllowed('http://www.amctheatres.com/', sites)).toBe(false);
    expect(originAllowed('https://shop.erewhon.com/account', sites)).toBe(true);
    expect(originAllowed('https://erewhon.com.evil.example/', sites)).toBe(false);
    expect(originAllowed('https://evilerewhon.com/', sites)).toBe(false);
    expect(originAllowed('http://erewhon.com/', sites)).toBe(false);
    expect(originAllowed('http://192.168.1.5:8080/x', sites)).toBe(true);
    expect(originAllowed('http://192.168.1.5:9090/x', sites)).toBe(false);
    expect(originAllowed('about:blank', sites)).toBe(false);
    expect(originAllowed('https://x.test/', [])).toBe(false);
  });

  it('derives a stable noVNC stream token from the control token', () => {
    expect(vncToken('a'.repeat(64))).toMatch(/^[0-9a-f]{64}$/);
    expect(vncToken('a'.repeat(64))).toBe(vncToken('a'.repeat(64)));
    expect(vncToken('a'.repeat(64))).not.toBe(vncToken('b'.repeat(64)));
    expect(vncToken('a'.repeat(64))).not.toContain('a'.repeat(64));
  });

  it('creates the control token once, 0600, and both sides read the same value', () => {
    const p = join(dir, 'profiles', '.control-token');
    const a = ensureControlToken(p);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(ensureControlToken(p)).toBe(a);
    expect(statSync(p).mode & 0o777).toBe(0o600);
  });
});

describe('agent-browser CLI driver', () => {
  const make = (o: { launchArgs?: string[]; executablePath?: string } = {}) => {
    const cli = fakeCli(SHOP);
    const driver = createAgentBrowserDriver({
      profilesDir: join(dir, 'profiles'),
      run: cli.run,
      display: ':99',
      tmpDir: dir,
      ...o,
    });
    return { cli, driver };
  };

  it('runs each profile as its own session with a persistent profile dir and JSON output', async () => {
    const { cli, driver } = make({
      launchArgs: ['--no-sandbox', '--disable-dev-shm-usage'],
      executablePath: '/usr/bin/chromium',
    });
    const page = await driver.open('amc', 'https://shop.example.com/');
    expect(page).toEqual({ url: 'https://shop.example.com/', title: 'Test shop' });
    expect(cli.calls[0]!.args).toEqual([
      '--session',
      'ot-amc',
      '--profile',
      join(dir, 'profiles', 'amc'),
      '--json',
      '--args',
      '--no-sandbox,--disable-dev-shm-usage',
      '--executable-path',
      '/usr/bin/chromium',
      'open',
      'https://shop.example.com/',
    ]);
    expect(statSync(join(dir, 'profiles', 'amc')).isDirectory()).toBe(true);
    await driver.open('work', 'https://shop.example.com/other');
    expect(cli.sessions.size).toBe(2);
    expect(await driver.sessions()).toEqual(['amc', 'work']);
  });

  it('snapshots, fills (literal text after --), submits, selects and follows navigation', async () => {
    const { cli, driver } = make();
    await driver.open('p', 'https://shop.example.com/');
    const snap = await driver.snapshot('p');
    expect(snap.text).toContain('- textbox "Name" [ref=e2]');
    expect(snap.refs.e4).toEqual({ role: 'button', name: 'Order' });
    expect(snap.url).toBe('https://shop.example.com/');
    expect(cli.calls.find((c) => c.cmd[0] === 'snapshot')!.cmd).toEqual(['snapshot', '-c']);
    expect((await driver.select('p', 'e3', 'Large')).selected).toEqual(['Large']);
    await driver.type('p', 'e2', '--json', {});
    expect(cli.calls.find((c) => c.cmd[0] === 'fill')!.cmd).toEqual(['fill', '@e2', '--', '--json']);
    const after = await driver.type('p', 'e2', 'Ada', { submit: true });
    expect(after.url).toBe('https://shop.example.com/submit?e3=Large&e2=Ada');
    await driver.open('p', 'https://shop.example.com/');
    expect((await driver.click('p', 'e5')).title).toBe('Other');
    expect(cli.calls.slice(-4, -2).map((c) => c.cmd)).toEqual([
      ['wait', '300'],
      ['wait', '--load', 'load', '--timeout', '15000'],
    ]);
  });

  it('maps CLI errors to BrowserError codes', async () => {
    const { driver } = make();
    await driver.open('p', 'https://shop.example.com/');
    await expect(driver.click('p', 'e99')).rejects.toMatchObject({ code: 'stale_ref' });
    await expect(driver.type('p', 'e77', 'x')).rejects.toMatchObject({ code: 'stale_ref' });
    await expect(driver.select('p', 'e3', 'Huge')).rejects.toMatchObject({ code: 'not_found' });
    await expect(driver.open('Bad Profile', 'https://x.test')).rejects.toMatchObject({ code: 'invalid_profile' });
    const broken = createAgentBrowserDriver({
      profilesDir: dir,
      run: async () => ({ code: 127, stdout: '', stderr: 'agent-browser: not found' }),
    });
    await expect(broken.open('p', 'https://x.test/')).rejects.toThrow(/exit 127.*not found/);
    const slow = createAgentBrowserDriver({
      profilesDir: dir,
      run: async () => ({ code: null, stdout: '', stderr: '', timedOut: true }),
    });
    await expect(slow.snapshot('p')).rejects.toMatchObject({ code: 'timeout' });
  });

  it('screenshots read and remove the PNG file', async () => {
    const { cli, driver } = make();
    await driver.open('p', 'https://shop.example.com/');
    const shot = await driver.screenshot('p', { fullPage: true });
    expect(shot.png.equals(PNG)).toBe(true);
    expect(cli.calls.find((c) => c.cmd[0] === 'screenshot')!.cmd.slice(0, 2)).toEqual(['screenshot', '--full']);
    expect(readdirSync(dir).filter((f) => f.endsWith('.png'))).toEqual([]);
  });

  it('sign-in runs headed on the noVNC display until finished, then closes so it relaunches headless', async () => {
    const { cli, driver } = make();
    await driver.login('amc', 'https://shop.example.com/');
    const login = cli.calls[0]!;
    expect(login.global.headed).toBe(true);
    expect(login.env).toEqual({ DISPLAY: ':99', AGENT_BROWSER_NO_XVFB: '1' });
    await driver.snapshot('amc');
    expect(cli.calls.at(-1)!.global.headed).toBe(true);
    expect(await driver.status('amc')).toMatchObject({ profile: 'amc', open: true, login: true });
    await driver.finishLogin('amc');
    expect(cli.calls.at(-1)!.cmd).toEqual(['close']);
    expect(await driver.status('amc')).toEqual({ profile: 'amc', open: false, login: false });
    await driver.open('amc', 'https://shop.example.com/');
    expect(cli.calls.at(-1)!.global.headed).toBeUndefined();
  });

  it('serialises commands per profile', async () => {
    const { cli, driver } = make();
    cli.setDelay(20);
    await Promise.all([driver.open('p', 'https://shop.example.com/'), driver.click('p', 'e5'), driver.snapshot('p')]);
    expect(cli.calls.map((c) => c.cmd[0])).toEqual(['open', 'click', 'wait', 'wait', 'get', 'get', 'snapshot', 'get']);
  });
});

describe('cancellation and deadlines', () => {
  const make = (o: { operationTimeoutMs?: number } = {}) => {
    const cli = fakeCli(SHOP);
    const driver = createAgentBrowserDriver({ profilesDir: join(dir, 'profiles'), run: cli.run, tmpDir: dir, ...o });
    return { cli, driver };
  };

  it('skips a queued command whose caller gave up', async () => {
    const { cli, driver } = make();
    cli.setDelay(60);
    const ac = new AbortController();
    const first = driver.open('p', 'https://shop.example.com/');
    const queued = driver.click('p', 'e4', { signal: ac.signal });
    setTimeout(() => ac.abort(), 20);
    await first;
    await expect(queued).rejects.toMatchObject({ code: 'cancelled' });
    expect(cli.calls.map((c) => c.cmd[0])).toEqual(['open']);
  });

  it('kills the running step and runs no further steps once the caller gives up', async () => {
    const { cli, driver } = make();
    await driver.open('p', 'https://shop.example.com/');
    // A step that would outlast the test: the click can only settle if the step is killed.
    cli.setDelay(60_000);
    const ac = new AbortController();
    const click = driver.click('p', 'e5', { signal: ac.signal });
    await vi.waitFor(() => expect(cli.calls.map((c) => c.cmd[0])).toEqual(['open', 'click']));
    ac.abort();
    await expect(click).rejects.toMatchObject({ code: 'cancelled' });
    cli.setDelay(0);
    await new Promise((r) => setTimeout(r, 100));
    expect(cli.calls.map((c) => c.cmd[0])).toEqual(['open', 'click']);
  });

  it('gives each operation an overall deadline', async () => {
    const { cli, driver } = make({ operationTimeoutMs: 150 });
    await driver.open('p', 'https://shop.example.com/');
    cli.setDelay(60);
    await expect(driver.click('p', 'e5')).rejects.toMatchObject({ code: 'timeout' });
  });

  it('fills credentials only while the page is on an allowed site (checked in the same queue slot)', async () => {
    const { cli, driver } = make();
    await driver.open('p', 'https://shop.example.com/');
    await expect(
      driver.type('p', 'e2', 'hunter2', { allowedOrigins: ['https://www.amctheatres.com'] }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(cli.calls.some((c) => c.cmd[0] === 'fill')).toBe(false);
    await driver.type('p', 'e2', 'hunter2', { allowedOrigins: ['https://shop.example.com'] });
    expect(cli.calls.filter((c) => c.cmd[0] === 'fill')).toHaveLength(1);
  });

  it('the control server cancels the command of a client that disconnected', async () => {
    const cli = fakeCli(SHOP);
    const inner = createAgentBrowserDriver({ profilesDir: join(dir, 'p'), run: cli.run, tmpDir: dir });
    const server = createControlServer({ driver: inner, token: 't' });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const patient = createHttpDriver({ baseUrl: base, token: () => 't' });
      const impatient = createHttpDriver({ baseUrl: base, token: () => 't', timeoutMs: 100 });
      await patient.open('shop', 'https://shop.example.com/');
      cli.setDelay(150);
      const slow = patient.snapshot('shop');
      // Core gives up on the click while it is still queued behind the snapshot.
      await expect(impatient.click('shop', 'e4')).rejects.toMatchObject({ code: 'timeout' });
      await slow;
      await new Promise((r) => setTimeout(r, 400));
      expect(cli.calls.map((c) => c.cmd[0])).not.toContain('click');
      // A caller's own signal cancels too.
      const ac = new AbortController();
      ac.abort();
      await expect(patient.click('shop', 'e4', { signal: ac.signal })).rejects.toMatchObject({ code: 'cancelled' });
    } finally {
      server.close();
    }
  });
});

describe('control server ↔ HTTP driver', () => {
  it('drives the CLI driver over HTTP with the bearer token and keeps error codes', async () => {
    const cli = fakeCli(SHOP);
    const inner = createAgentBrowserDriver({ profilesDir: join(dir, 'p'), run: cli.run, tmpDir: dir });
    const server = createControlServer({ driver: inner, token: 'sekrit' });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const d = createHttpDriver({ baseUrl: base, token: () => 'sekrit' });
      expect(await d.open('shop', 'https://shop.example.com/')).toEqual({
        url: 'https://shop.example.com/',
        title: 'Test shop',
      });
      expect((await d.snapshot('shop')).refs.e2).toEqual({ role: 'textbox', name: 'Name' });
      expect((await d.screenshot('shop')).png.equals(PNG)).toBe(true);
      await expect(d.click('shop', 'e42')).rejects.toMatchObject({ code: 'stale_ref' });
      await expect(d.click('shop', '#nope')).rejects.toMatchObject({ code: 'invalid_ref' });
      expect(await d.sessions()).toEqual(['shop']);
      await d.login('shop', 'https://shop.example.com/');
      expect((await d.status('shop')).login).toBe(true);
      await d.finishLogin('shop');
      await d.close();
      expect(await d.sessions()).toEqual([]);

      const wrong = createHttpDriver({ baseUrl: base, token: () => 'nope' });
      await expect(wrong.sessions()).rejects.toMatchObject({ code: 'unauthorized' });
      const raw = await fetch(`${base}/profiles/shop/open`, {
        method: 'POST',
        headers: { authorization: 'Bearer sekrit' },
        body: '{"url": 1}',
      });
      expect(raw.status).toBe(400);
    } finally {
      server.close();
    }
    const down = createHttpDriver({ baseUrl: base, token: () => 'sekrit' });
    await expect(down.sessions()).rejects.toMatchObject({ code: 'unavailable' });
  });
});

describe('container entry point', () => {
  it('imports only node built-ins and its own files (the image has no node_modules)', () => {
    const src = join(import.meta.dirname, '../src');
    const seen = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(/^import\s+(type\s+)?[^'"]*from\s+'([^']+)'/gm)) {
        const spec = m[2]!;
        if (m[1]) continue; // type-only imports are erased
        if (spec.startsWith('./') || spec.startsWith('../')) visit(join(file, '..', spec.replace(/\.js$/, '.ts')));
        else expect(spec, `${file} imports ${spec}`).toMatch(/^node:/);
      }
    };
    visit(join(src, 'container/main.ts'));
    expect([...seen].map((f) => f.slice(src.length + 1)).sort()).toEqual([
      'agent-browser.ts',
      'container/main.ts',
      'container/server.ts',
      'driver.ts',
    ]);
  });
});
