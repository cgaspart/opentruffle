import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { type AddressInfo, connect, createServer as createTcpServer, type Server as TcpServer } from 'node:net';
import { join } from 'node:path';
import { createEventBus } from '@opentruffle/kernel';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type BrowserDriver,
  type BrowserModule,
  type BrowserTool,
  classifyBrowserCall,
  createAgentBrowserDriver,
  createBrowser,
  createVncUpgradeHandler,
  http,
  loginPage,
  vncToken,
} from '../src/index.js';
import { fakeCli, PNG, SHOP } from './fake-cli.js';
import { ctx, type Harness, harness } from './helpers.js';

let h: Harness;
let cli: ReturnType<typeof fakeCli>;
let driver: BrowserDriver;
let browser: BrowserModule;

beforeEach(() => {
  h = harness({ server: { public_url: 'https://box.example.ts.net' } });
  cli = fakeCli(SHOP);
  driver = createAgentBrowserDriver({
    profilesDir: join(h.dataDir, 'browser-profiles'),
    run: cli.run,
    tmpDir: h.dataDir,
  });
  browser = createBrowser({
    ...h,
    driver,
    lookup: async (host) => (host.endsWith('.loopback.test') ? ['127.0.0.1'] : ['93.184.216.34']),
  });
});
afterEach(() => h.close());

const tool = (name: string) => browser.provider.tools({ threadKind: 'main' }).find((t) => t.name === name)!;
const call = (name: string, args: Record<string, unknown>) => tool(name).execute(args, ctx());

describe('browser tools', () => {
  it('provides the seven §4.2 tools; clicks, typing and selects are destructive writes', () => {
    const tools = browser.provider.tools({ threadKind: 'side' });
    expect(tools.map((t) => t.name)).toEqual([
      'browser_open',
      'browser_snapshot',
      'browser_click',
      'browser_type',
      'browser_select',
      'browser_screenshot',
      'browser_close',
    ]);
    const ann = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    expect(ann.browser_click).toEqual({ readOnlyHint: false, destructiveHint: true });
    expect(ann.browser_type).toEqual({ readOnlyHint: false, destructiveHint: true });
    expect(ann.browser_select).toEqual({ readOnlyHint: false, destructiveHint: true });
    expect(ann.browser_open).toEqual({ readOnlyHint: true });
    expect(ann.browser_snapshot).toEqual({ readOnlyHint: true });
    expect(tools.every((t) => typeof (t as BrowserTool).classify === 'function')).toBe(true);
    expect(tool('browser_type').inputSchema).toMatchObject({ required: ['ref', 'text'] });
    expect(browser.provider.id).toBe('browser');
    expect(createBrowser({ ...h, driver })).toBe(browser);
  });

  it('open → snapshot → type → select → click runs a flow on the default profile', async () => {
    const open = await call('browser_open', { url: 'shop.example.com' });
    expect(open.isError).toBeFalsy();
    expect(open.content).toContain('Opened Test shop — https://shop.example.com/ (profile default)');
    expect(open.data).toMatchObject({
      login_url: 'https://box.example.ts.net/api/browser/vnc?profile=default&url=https%3A%2F%2Fshop.example.com%2F',
    });
    const snap = await call('browser_snapshot', {});
    expect(snap.content).toContain('Page: Test shop — https://shop.example.com/');
    expect(snap.content).toContain('- button "Order" [ref=e4]');
    expect(snap.data).toMatchObject({ refs: 5 });
    expect((await call('browser_type', { ref: 'e2', text: 'Ada' })).content).toContain('Typed into e2.');
    expect((await call('browser_select', { ref: 'e3', value: 'Small' })).content).toContain('Selected Small in e3');
    const click = await call('browser_click', { ref: 'e4' });
    expect(click.content).toContain('Now on');
    expect(click.data).toMatchObject({ url: 'https://shop.example.com/submit?e2=Ada&e3=Small' });
    expect(cli.calls.every((c) => c.global.session === 'ot-default')).toBe(true);
  });

  it('reports bad refs, bad URLs and stale refs as tool errors with a hint', async () => {
    await call('browser_open', { url: 'https://shop.example.com/', profile: 'shop' });
    const stale = await call('browser_click', { ref: 'e99', profile: 'shop' });
    expect(stale.isError).toBe(true);
    expect(stale.content).toContain('Take a new browser_snapshot');
    expect((await call('browser_click', { ref: 'button.buy', profile: 'shop' })).content).toContain(
      'is not a snapshot ref',
    );
    expect((await call('browser_open', { url: 'http://127.0.0.1:7300/api/settings' })).content).toContain(
      'not reachable from the browser',
    );
    expect((await call('browser_open', { url: 'https://x.test', profile: 'Not OK' })).content).toContain(
      'profile must be',
    );
    h.settings.set('airgap', true);
    expect((await call('browser_open', { url: 'https://shop.example.com/' })).content).toContain('air-gap');
    expect((await call('browser_click', {})).content).toContain('Invalid arguments');
  });

  it('screenshots are stored as attachments', async () => {
    await call('browser_open', { url: 'https://shop.example.com/' });
    const r = await call('browser_screenshot', { full_page: true });
    const id = (r.data as { attachment_id: string }).attachment_id;
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    const blob = join(h.dataDir, 'blobs/sha256', id.slice(0, 2), id.slice(2, 4), id);
    expect(readFileSync(blob).equals(PNG)).toBe(true);
    expect(h.db.prepare('SELECT mime, bytes, caption FROM attachments WHERE id = ?').get(id)).toEqual({
      mime: 'image/png',
      bytes: PNG.length,
      caption: 'Screenshot of Test shop',
    });
    expect(r.content).toContain(`saved as attachment ${id}`);
  });

  it('browser_type fills {{secret:key}} from the vault without echoing it, and snapshots hide it', async () => {
    await call('browser_open', { url: 'https://shop.example.com/', profile: 'shop' });
    const missing = await call('browser_type', { ref: 'e2', text: '{{secret:password}}', profile: 'shop' });
    expect(missing.isError).toBe(true);
    expect(missing.content).toContain('No stored credential "password"');
    await h.vault.put('browser.shop', { origins: ['https://shop.example.com'], password: 'hunter2' });
    const noSnapshot = await call('browser_type', { ref: 'e2', text: '{{secret:password}}', profile: 'shop' });
    expect(noSnapshot.content).toContain('Take a browser_snapshot first');
    await call('browser_snapshot', { profile: 'shop' });
    const button = await call('browser_type', { ref: 'e4', text: '{{secret:password}}', profile: 'shop' });
    expect(button.content).toContain('not a text field');
    expect(cli.calls.some((c) => c.cmd[0] === 'fill')).toBe(false);
    const r = await call('browser_type', { ref: 'e2', text: 'pw={{secret:password}}', profile: 'shop' });
    expect(r.isError).toBeFalsy();
    expect(JSON.stringify(r)).not.toContain('hunter2');
    expect(cli.calls.find((c) => c.cmd[0] === 'fill')!.cmd.at(-1)).toBe('pw=hunter2');
    const snap = await call('browser_snapshot', { profile: 'shop' });
    expect(snap.content).toContain('textbox "Name" [ref=e2]: pw=••••••');
    expect(JSON.stringify(snap)).not.toContain('hunter2');
  });

  it('stored credentials are only typed on the sites they belong to', async () => {
    await h.vault.put('browser.shop', { password: 'hunter2' });
    await call('browser_open', { url: 'https://shop.example.com/', profile: 'shop' });
    await call('browser_snapshot', { profile: 'shop' });
    const unbound = await call('browser_type', { ref: 'e2', text: '{{secret:password}}', profile: 'shop' });
    expect(unbound.isError).toBe(true);
    expect(unbound.content).toContain('not tied to a site');
    // A prompt-injected agent opens another site in the same profile.
    await h.vault.put('browser.shop', { origins: ['https://www.amctheatres.com', 'amc.example'], password: 'hunter2' });
    const r = await call('browser_type', { ref: 'e2', text: '{{secret:password}}', profile: 'shop' });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('not for shop.example.com');
    expect(cli.calls.some((c) => c.cmd[0] === 'fill')).toBe(false);
    // Plain text is typed anywhere.
    expect((await call('browser_type', { ref: 'e2', text: 'Ada', profile: 'shop' })).isError).toBeFalsy();
  });

  it('refuses host names that resolve to the box itself', async () => {
    const r = await call('browser_open', { url: 'http://vnc.loopback.test:7306/vnc.html' });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('points at this box');
    expect(cli.calls).toEqual([]);
  });

  it('classify: links and fills are not destructive; submits and buttons are; purchase buttons are payments', async () => {
    await call('browser_open', { url: 'https://shop.example.com/' });
    await call('browser_snapshot', {});
    const classify = (name: string, args: Record<string, unknown>) => (tool(name) as BrowserTool).classify(args);
    expect(classify('browser_click', { ref: 'e5' })).toEqual({ readOnlyHint: false, destructiveHint: false });
    expect(classify('browser_click', { ref: 'e4' })).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      payment: true,
    });
    expect(classify('browser_click', { ref: 'e99' })).toEqual({ readOnlyHint: false, destructiveHint: true });
    expect(classify('browser_type', { ref: 'e2', text: 'x' })).toEqual({ readOnlyHint: false, destructiveHint: false });
    expect(classify('browser_type', { ref: 'e2', text: 'x', submit: true })).toMatchObject({ destructiveHint: true });
    expect(classify('browser_select', { ref: 'e3', value: 'Small' })).toMatchObject({ destructiveHint: false });
    expect(classify('browser_snapshot', {})).toEqual({ readOnlyHint: true });
    expect(classifyBrowserCall('browser_click', { ref: 'e1' }, { role: 'button', name: 'Next' })).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
    });
  });

  it('passes the call signal to the driver', async () => {
    const ac = new AbortController();
    ac.abort();
    const r = await tool('browser_open').execute({ url: 'https://shop.example.com/' }, { ...ctx(), signal: ac.signal });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('cancelled');
    expect(cli.calls).toEqual([]);
  });

  it('derives the noVNC stream token from the shared control token', () => {
    const t = browser.vncToken();
    const control = readFileSync(join(h.dataDir, 'browser-profiles', '.control-token'), 'utf8').trim();
    expect(t).toBe(vncToken(control));
    expect(typeof browser.upgradeHandler({ authorize: () => true })).toBe('function');
  });

  it('vncUrl, profiles and deleteProfile', async () => {
    expect(browser.vncUrl('amc')).toBe('/api/browser/vnc?profile=amc');
    expect(() => browser.vncUrl('../x')).toThrow();
    await call('browser_open', { url: 'https://shop.example.com/', profile: 'amc' });
    mkdirSync(join(h.dataDir, 'browser-profiles', 'Invalid Name'), { recursive: true });
    expect(browser.profiles()).toEqual(['amc']);
    await h.vault.put('browser.amc', { password: 'x' });
    expect(await browser.deleteProfile('amc')).toBe(true);
    expect(existsSync(join(h.dataDir, 'browser-profiles', 'amc'))).toBe(false);
    expect(h.vault.data.has('browser.amc')).toBe(false);
    expect(cli.calls.at(-1)!.cmd).toEqual(['close']);
    expect(await browser.deleteProfile('amc')).toBe(false);
  });
});

describe('noVNC sign-in routes', () => {
  let novnc: Server;
  let novncUrl: string;
  beforeEach(async () => {
    novnc = createHttpServer((req, res) => {
      if (req.url === '/vnc.html') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html>noVNC</html>');
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((r) => novnc.listen(0, '127.0.0.1', r));
    novncUrl = `http://127.0.0.1:${(novnc.address() as AddressInfo).port}`;
  });
  afterEach(() => {
    novnc.close();
  });

  const app = () => {
    const deps = {
      ...h,
      bus: createEventBus({ db: h.db, clock: h.clock, log: h.log }),
      config: { ...h.config, engines: { ...h.config.engines, novnc_url: novncUrl } },
      driver,
      lookup: async (host: string) => (host === 'localtest.me' ? ['127.0.0.1'] : ['93.184.216.34']),
    };
    return new Hono().route('/api', http(deps));
  };

  it('renders a read-only confirmation page on GET and starts headed sign-in on POST /browser/vnc/start', async () => {
    const a = app();
    const res = await a.request('/api/browser/vnc?profile=amc&url=https%3A%2F%2Fshop.example.com%2F');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    const html = await res.text();
    expect(html).toContain('Sign in to shop.example.com');
    expect(html).toContain('Start sign-in');
    // GET never launches a headed browser session (HI-11 CSRF fix).
    expect(cli.calls).toHaveLength(0);

    const started = await a.request('/api/browser/vnc/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profile: 'amc', url: 'https://shop.example.com/' }),
    });
    expect(started.status).toBe(200);
    const body = (await started.json()) as { token: string; profile: string; ws_path: string; expires_at: number };
    expect(body.profile).toBe('amc');
    expect(body.token).toMatch(/^[0-9a-f]{64}$/);
    expect(body.ws_path).toContain(`profile=amc&token=${body.token}`);
    expect(cli.calls[0]!.global.headed).toBe(true);
    expect(cli.calls[0]!.cmd).toEqual(['open', 'https://shop.example.com/']);
    const status = await (await a.request('/api/browser/vnc/status?profile=amc')).json();
    expect(status).toMatchObject({ profile: 'amc', login: true, url: 'https://shop.example.com/' });
    const done = await a.request('/api/browser/vnc/done', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profile: 'amc' }),
    });
    expect(done.status).toBe(200);
    expect(cli.calls.at(-1)!.cmd).toEqual(['close']);
  });

  it('refuses bad profiles and URLs; proxies only the noVNC static files', async () => {
    const a = app();
    expect((await a.request('/api/browser/vnc?profile=..%2Fx')).status).toBe(400);
    const bad = await a.request('/api/browser/vnc?profile=amc&url=file%3A%2F%2F%2Fetc%2Fpasswd');
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain('only http and https');
    const badPost = await a.request('/api/browser/vnc/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profile: 'amc', url: 'file:///etc/passwd' }),
    });
    expect(badPost.status).toBe(400);
    const loop = await a.request('/api/browser/vnc/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profile: 'amc', url: 'http://localtest.me:7306/' }),
    });
    expect(loop.status).toBe(400);
    expect(await loop.text()).toContain('points at this box');
    const asset = await a.request('/api/browser/vnc/novnc/vnc.html');
    expect(asset.status).toBe(200);
    expect(asset.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(await asset.text()).toBe('<html>noVNC</html>');
    expect((await a.request('/api/browser/vnc/novnc/missing.js')).status).toBe(404);
    expect((await a.request('/api/browser/vnc/novnc/..%2F..%2Fetc')).status).toBe(404);
    expect((await a.request('/api/browser/vnc/done', { method: 'POST', body: '{}' })).status).toBe(400);
    expect((await a.request('/api/browser/profiles')).status).toBe(200);
  });

  it('escapes the profile and site in the page', () => {
    const html = loginPage({ profile: 'a', base: '/api/browser/vnc', site: '<b>x</b>' });
    expect(html).toContain('Sign in to &lt;b&gt;x&lt;/b&gt;');
  });
});

describe('noVNC WebSocket proxy', () => {
  let upstream: TcpServer;
  let core: Server;
  let received = '';
  let authorized = true;

  beforeEach(async () => {
    received = '';
    authorized = true;
    // A stand-in websockify: answers the upgrade, then echoes.
    upstream = createTcpServer((sock) => {
      let buf = '';
      let upgraded = false;
      sock.on('data', (d) => {
        if (upgraded) {
          sock.write(Buffer.concat([Buffer.from('echo:'), d]));
          return;
        }
        buf += d.toString();
        if (buf.includes('\r\n\r\n')) {
          received = buf;
          upgraded = true;
          sock.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n');
        }
      });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    const handler = createVncUpgradeHandler({
      novncUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      authorize: () => authorized,
      token: () => 'tok/en+1',
    });
    core = createHttpServer((_req, res) => res.end());
    core.on('upgrade', (req, socket, head) => {
      if (!handler(req, socket, head)) socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
    });
    await new Promise<void>((r) => core.listen(0, '127.0.0.1', r));
  });
  afterEach(() => {
    upstream.close();
    core.close();
  });

  const wsRequest = (path: string) =>
    new Promise<string>((resolve) => {
      const sock = connect((core.address() as AddressInfo).port, '127.0.0.1');
      let out = '';
      sock.on('data', (d) => {
        out += d.toString();
        if (out.includes('\r\n\r\n') && !out.includes('101')) {
          sock.destroy();
          resolve(out);
        }
        if (out.includes('echo:ping')) {
          sock.destroy();
          resolve(out);
        }
        if (out.includes('101') && !out.includes('echo')) sock.write('ping');
      });
      sock.on('close', () => resolve(out));
      sock.write(
        `GET ${path} HTTP/1.1\r\nhost: box\r\nupgrade: websocket\r\nconnection: Upgrade\r\ncookie: ot_session=secret\r\nsec-websocket-key: abc\r\nsec-websocket-version: 13\r\n\r\n`,
      );
    });

  it('pipes the authorised upgrade to websockify without forwarding the session cookie', async () => {
    const out = await wsRequest('/api/browser/vnc/websockify?profile=amc');
    expect(out).toContain('101 Switching Protocols');
    expect(out).toContain('echo:ping');
    // websockify's stream token is added by core; the browser's request never carries it.
    expect(received).toMatch(/^GET \/websockify\?token=tok%2Fen%2B1 HTTP\/1.1\r\n/);
    expect(received.toLowerCase()).toContain('sec-websocket-key: abc');
    expect(received.toLowerCase()).not.toContain('cookie');
  });

  it('rejects unauthorised requests and ignores other paths', async () => {
    authorized = false;
    expect(await wsRequest('/api/browser/vnc/websockify?profile=amc')).toContain('401 Unauthorized');
    authorized = true;
    expect(await wsRequest('/api/browser/vnc/websockify?profile=..')).toContain('400 Bad Request');
    expect(await wsRequest('/api/other')).toContain('404 Not Found');
  });
});
