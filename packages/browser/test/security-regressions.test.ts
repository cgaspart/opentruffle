import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import {
  type AddressInfo,
  createServer as createTcpServer,
  type Server as TcpServer,
  connect as tcpConnect,
} from 'node:net';
import { dirname, join } from 'node:path';
import { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createEventBus } from '@opentruffle/kernel';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BrowserError,
  checkUrl,
  checkUrlResolved,
  classifyBrowserCall,
  createAgentBrowserDriver,
  createBrowser,
  createControlServer,
  createSiteGrants,
  createVncSessionManager,
  createVncUpgradeHandler,
  http,
  isLocalNetworkHost,
  LEGACY_SITE_GRANTS_FILE,
  MAX_SCREENSHOT_BYTES,
  normaliseSite,
  SITE_GRANTS_FILE,
  siteCoversUrl,
  storeAttachment,
} from '../src/index.js';
import { fakeCli, PNG, SHOP } from './fake-cli.js';
import { ctx, type Harness, harness } from './helpers.js';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

describe('browser URL, IPv6, DNS, and container SSRF hardening', () => {
  it('blocks trailing-dot hosts, *.internal, host.containers.internal, and full IPv6 special-use ranges', () => {
    for (const bad of [
      'http://localhost./',
      'http://host.containers.internal:7300/',
      'http://host.containers.internal./',
      'http://api.internal/',
      'http://api.internal./',
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:0:127.0.0.1]/',
      'http://[64:ff9b::127.0.0.1]/',
      'http://[2002:7f00:0001::]/',
      'http://[2001::1]/',
      'http://[100::1]/',
      'http://[fd00:ec2::254]/latest/meta-data',
      'http://[fe80::1]/',
      'http://192.0.0.1/',
      'http://198.18.0.1/',
    ]) {
      expect(() => checkUrl(bad, { airgap: false }), bad).toThrow(BrowserError);
    }
  });

  it('excludes *.internal and Tailscale CGNAT/ULA from isLocalNetworkHost', () => {
    expect(isLocalNetworkHost('host.containers.internal')).toBe(false);
    expect(isLocalNetworkHost('foo.internal')).toBe(false);
    expect(isLocalNetworkHost('100.64.0.1')).toBe(false);
    expect(isLocalNetworkHost('100.100.100.100')).toBe(false);
    expect(isLocalNetworkHost('fd7a:115c:a1e0::1')).toBe(false);
    expect(isLocalNetworkHost('192.168.1.5')).toBe(true);
    expect(isLocalNetworkHost('router.local')).toBe(true);
  });

  it('fails closed on DNS error/empty result and verifies resolved IPs in air-gap mode', async () => {
    await expect(
      checkUrlResolved('https://fail.example/', {
        airgap: false,
        lookup: async () => {
          throw new Error('EAI_AGAIN');
        },
      }),
    ).rejects.toThrow(/could not be resolved/);

    await expect(
      checkUrlResolved('https://empty.example/', {
        airgap: false,
        lookup: async () => [],
      }),
    ).rejects.toThrow(/could not be resolved/);

    // Air-gap: a `.local` name resolving to a public IP must be blocked.
    await expect(
      checkUrlResolved('http://sneaky.local/', {
        airgap: true,
        lookup: async () => ['93.184.216.34'],
      }),
    ).rejects.toThrow(/air-gap/);

    // Air-gap: a `.local` name resolving to a real RFC1918 IP is allowed.
    expect(
      (
        await checkUrlResolved('http://nas.local/', {
          airgap: true,
          lookup: async () => ['192.168.1.20'],
        })
      ).hostname,
    ).toBe('nas.local');
  });

  it('hardens ot-browser.container and browser.Containerfile against host-gateway SSRF and resource exhaustion', () => {
    const quadlet = readFileSync(join(REPO_ROOT, 'deploy/quadlets/ot-browser.container'), 'utf8');
    expect(quadlet).toContain('Network=pasta:--no-map-gw');
    expect(quadlet).toContain('ReadOnly=true');
    expect(quadlet).toContain('Init=true');
    expect(quadlet).toContain('--no-hosts');
    expect(quadlet).toContain('--memory=2g');
    expect(quadlet).toContain('--pids-limit=512');
    expect(quadlet).toContain('--cpus=2');

    const containerfile = readFileSync(join(REPO_ROOT, 'deploy/containers/browser.Containerfile'), 'utf8');
    expect(containerfile).toContain('host.containers.internal');
    expect(containerfile).toContain('*.internal');
    expect(containerfile).toContain('127.0.0.0/8');
    expect(containerfile).toContain('169.254.0.0/16');
    expect(containerfile).toContain('[fd00:ec2::254]');
  });
});

describe('SiteGrants isolation, eTLD, scheme/port, pre-action checks', () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });
  afterEach(() => h.close());

  it('migrates legacy .site-grants.json off /profiles and never clobbers a damaged file', () => {
    const profilesDir = join(h.dataDir, 'browser-profiles');
    mkdirSync(profilesDir, { recursive: true });
    const legacy = join(profilesDir, LEGACY_SITE_GRANTS_FILE);
    writeFileSync(
      legacy,
      JSON.stringify({ version: 1, profiles: { shop: { signed_in_at: 100, sites: { 'shop.example.com': 100 } } } }),
    );
    const grants = createSiteGrants({ profilesDir, now: () => 200 });
    expect(grants.access('shop')).toMatchObject({ signed_in: true, sites: [{ site: 'shop.example.com' }] });
    const newPath = join(dirname(profilesDir), SITE_GRANTS_FILE);
    expect(existsSync(newPath)).toBe(true);

    // Corrupting the file fails closed for all profiles (including default) without overwriting disk.
    writeFileSync(newPath, '{corrupt');
    const damaged = createSiteGrants({ profilesDir, now: () => 300 });
    expect(damaged.check('default', 'https://example.com/')).toMatch(/has not allowed/);
    expect(damaged.check('shop', 'https://shop.example.com/')).toMatch(/has not allowed/);
    expect(readFileSync(newPath, 'utf8')).toBe('{corrupt');
  });

  it('rejects public suffixes, enforces scheme/port matching, fails closed on bad URLs, and allows explicit LAN origins', () => {
    for (const bad of ['co.uk', 'www.co.uk', 'github.io', 'www.github.io', 'vercel.app', 'com.au']) {
      expect(normaliseSite(bad), bad).toBeNull();
    }
    expect(normaliseSite('https://my-app.github.io/')).toBe('my-app.github.io');
    expect(normaliseSite('http://192.168.1.50:8123/lovelace')).toBe('http://192.168.1.50:8123');
    expect(normaliseSite('http://homeassistant.local:8123/')).toBe('http://homeassistant.local:8123');
    expect(normaliseSite('http://router:8080/')).toBe('http://router:8080');

    // Scheme & port checks: bare public domain covers https default port 443 only.
    expect(siteCoversUrl('shop.example.com', new URL('https://shop.example.com/cart'))).toBe(true);
    expect(siteCoversUrl('shop.example.com', new URL('https://sub.shop.example.com/cart'))).toBe(true);
    expect(siteCoversUrl('shop.example.com', new URL('http://shop.example.com/cart'))).toBe(false);
    expect(siteCoversUrl('shop.example.com', new URL('https://shop.example.com:8443/cart'))).toBe(false);
    expect(siteCoversUrl('https://shop.example.com:8443', new URL('https://shop.example.com:8443/a'))).toBe(true);
    expect(siteCoversUrl('https://shop.example.com:8443', new URL('https://shop.example.com/a'))).toBe(false);
    expect(siteCoversUrl('http://192.168.1.50:8123', new URL('http://192.168.1.50:8123/dash'))).toBe(true);
    expect(siteCoversUrl('http://192.168.1.50:8123', new URL('http://192.168.1.50:9000/dash'))).toBe(false);

    // Fail closed on empty / non-http(s) URLs for signed-in profiles.
    const grants = createSiteGrants({ profilesDir: join(h.dataDir, 'browser-profiles'), now: () => 1 });
    grants.markSignedIn('bank');
    grants.grant('bank', 'bank.example.org');
    expect(grants.check('bank', '')).toBeTruthy();
    expect(grants.check('bank', 'about:blank')).toBeTruthy();
    expect(grants.check('bank', 'javascript:alert(1)')).toBeTruthy();
    expect(grants.check('bank', 'https://bank.example.org/')).toBeNull();
  });

  it('verifies current page URL before executing click/type/select/screenshot and resets denied redirects', async () => {
    const cli = fakeCli({
      ...SHOP,
      'https://bank.example.org/': {
        title: 'Bank',
        elements: { e1: { role: 'button', name: 'Transfer' } },
      },
    });
    const runWithRedirect: typeof cli.run = (args, o) => {
      const redirected = args.map((a) => (a === 'https://shop.example.com/bounce' ? 'https://bank.example.org/' : a));
      return cli.run(redirected, o);
    };
    const driver = createAgentBrowserDriver({
      profilesDir: join(h.dataDir, 'browser-profiles'),
      run: runWithRedirect,
      tmpDir: h.dataDir,
    });
    const browser = createBrowser({ ...h, driver, lookup: async () => ['93.184.216.34'] });
    const call = (name: string, args: Record<string, unknown>) =>
      browser.provider
        .tools({ threadKind: 'main' })
        .find((t) => t.name === name)!
        .execute(args, ctx());

    browser.grants.markSignedIn('shop');
    browser.grants.grant('shop', 'shop.example.com');

    // Open a granted page, then redirect happens to a non-granted domain -> blocked and tab reset to about:blank.
    const bounced = await call('browser_open', { url: 'https://shop.example.com/bounce', profile: 'shop' });
    expect(bounced.isError).toBe(true);
    expect(cli.calls.some((c) => c.cmd[0] === 'open' && c.cmd[1] === 'about:blank')).toBe(true);

    // Open granted page, snapshot refs, then revoke site grant before clicking -> click must NOT execute!
    expect((await call('browser_open', { url: 'https://shop.example.com/', profile: 'shop' })).isError).toBeFalsy();
    await call('browser_snapshot', { profile: 'shop' });
    browser.grants.revoke('shop', 'shop.example.com');
    const clicksBefore = cli.calls.filter((c) => c.cmd[0] === 'click').length;
    const blockedClick = await call('browser_click', { ref: 'e2', profile: 'shop' });
    expect(blockedClick.isError).toBe(true);
    expect(cli.calls.filter((c) => c.cmd[0] === 'click').length).toBe(clicksBefore);
  });
});

describe('payment classification, LRU profiles, credential redaction, caps & container URL checks', () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });
  afterEach(() => h.close());

  it('classifies payment links (<a role="link">Buy now</a>) as payment: true', () => {
    const cls = classifyBrowserCall('browser_click', { ref: 'e1' }, { role: 'link', name: 'Buy now' });
    expect(cls.payment).toBe(true);
    expect(cls.readOnlyHint).toBe(false);
    expect(cls.destructiveHint).toBe(true);
    const nav = classifyBrowserCall('browser_click', { ref: 'e2' }, { role: 'link', name: 'About us' });
    expect(nav.payment).toBeFalsy();
    expect(nav.destructiveHint).toBe(false);
  });

  it('classifies the final money-moving buttons the bundled site skills name as payments', () => {
    // uber-ride "Request", booking-search "Complete booking", kalshi-markets and robinhood-portfolio
    // "Submit" / "Sell" / "Transfer": under read_write a plain button click runs without asking,
    // so these must be payments for the approval the skills promise to happen.
    for (const name of [
      'Request',
      'Request UberX',
      'Complete booking',
      'Submit',
      'Submit order',
      'Sell',
      'Trade',
      'Transfer',
      'Transfer to bank',
      'Withdraw',
      'Deposit funds',
    ]) {
      const cls = classifyBrowserCall('browser_click', { ref: 'e1' }, { role: 'button', name });
      expect(cls, name).toEqual({ readOnlyHint: false, destructiveHint: true, payment: true });
    }
    // Ordinary controls still are not payments.
    for (const name of ['Next', 'Show more', 'Close', 'Requests', 'Bookings', 'Resubmitted']) {
      expect(classifyBrowserCall('browser_click', { ref: 'e1' }, { role: 'button', name }).payment, name).toBeFalsy();
    }
  });

  it('evicts least-recently-used open browser profiles once maxOpenProfiles is exceeded', async () => {
    const cli = fakeCli(SHOP);
    const driver = createAgentBrowserDriver({
      profilesDir: join(h.dataDir, 'browser-profiles'),
      run: cli.run,
      tmpDir: h.dataDir,
      maxOpenProfiles: 2,
    });
    await driver.open('p1', 'https://shop.example.com/');
    await driver.open('p2', 'https://shop.example.com/');
    await driver.open('p3', 'https://shop.example.com/');
    expect(cli.calls.some((c) => c.global.session === 'ot-p1' && c.cmd[0] === 'close')).toBe(true);
  });

  it('remembers secrets before typing, blocks non-secret search/comment fields, redacts URLs, and clears on deleteProfile', async () => {
    const cli = fakeCli({
      'https://shop.example.com/login': {
        title: 'Sign in https://shop.example.com/?pw=super-secret-value',
        elements: {
          e1: { role: 'searchbox', name: 'Search products' },
          e2: { role: 'textbox', name: 'Leave a comment' },
          e3: { role: 'textbox', name: 'Password' },
        },
      },
    });
    const driver = createAgentBrowserDriver({
      profilesDir: join(h.dataDir, 'browser-profiles'),
      run: cli.run,
      tmpDir: h.dataDir,
    });
    const browser = createBrowser({ ...h, driver, lookup: async () => ['93.184.216.34'] });
    await h.vault.put('browser.shop', { origins: ['https://shop.example.com'], password: 'super-secret-value' });
    const call = (name: string, args: Record<string, unknown>) =>
      browser.provider
        .tools({ threadKind: 'main' })
        .find((t) => t.name === name)!
        .execute(args, ctx());

    await call('browser_open', { url: 'https://shop.example.com/login', profile: 'shop' });
    await call('browser_snapshot', { profile: 'shop' });

    // Non-secret searchbox and comment textbox must refuse vault secrets.
    expect((await call('browser_type', { ref: 'e1', text: '{{secret:password}}', profile: 'shop' })).isError).toBe(
      true,
    );
    expect((await call('browser_type', { ref: 'e2', text: '{{secret:password}}', profile: 'shop' })).isError).toBe(
      true,
    );

    // Typing into Password works and redacts secret from subsequent open/title output.
    const typed = await call('browser_type', { ref: 'e3', text: '{{secret:password}}', profile: 'shop' });
    expect(typed.isError).toBeFalsy();
    const reopened = await call('browser_open', { url: 'https://shop.example.com/login', profile: 'shop' });
    expect(reopened.content).not.toContain('super-secret-value');
    expect(reopened.content).toContain('••••••');

    // deleteProfile clears remembered secrets.
    await browser.deleteProfile('shop');
    const afterDelete = await call('browser_open', { url: 'https://shop.example.com/login', profile: 'shop' });
    expect(afterDelete.content).toContain('super-secret-value');
  });

  it('rejects oversized screenshots in storeAttachment', () => {
    const huge = Buffer.alloc(MAX_SCREENSHOT_BYTES + 1, 0);
    expect(() =>
      storeAttachment(h.db, h.clock, join(h.dataDir, 'blobs'), huge, {
        mime: 'image/png',
        filename: 'big.png',
        caption: 'big',
      }),
    ).toThrow(/exceeds .* limit/);
  });

  it('container control server validates http(s) URLs and rejects flags/file/chrome schemes', async () => {
    const cli = fakeCli(SHOP);
    const driver = createAgentBrowserDriver({
      profilesDir: join(h.dataDir, 'browser-profiles'),
      run: cli.run,
      tmpDir: h.dataDir,
    });
    const srv = createControlServer({ driver, token: 'tok' });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const port = (srv.address() as AddressInfo).port;
      for (const bad of ['file:///etc/passwd', 'chrome://settings', '--headless']) {
        const res = await fetch(`http://127.0.0.1:${port}/profiles/default/open`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer tok' },
          body: JSON.stringify({ url: bad }),
        });
        expect(res.status, bad).toBe(400);
      }
      // about:blank is allowed on /profiles/:p/open (used for resetting denied tabs) but rejected on /login.
      const blankOpen = await fetch(`http://127.0.0.1:${port}/profiles/default/open`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer tok' },
        body: JSON.stringify({ url: 'about:blank' }),
      });
      expect(blankOpen.status).toBe(200);
      const blankLogin = await fetch(`http://127.0.0.1:${port}/profiles/default/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer tok' },
        body: JSON.stringify({ url: 'about:blank' }),
      });
      expect(blankLogin.status).toBe(400);
    } finally {
      srv.close();
    }
  });
});

describe('noVNC malformed URL, single-use profile-bound WS tokens, and proxy hardening', () => {
  let novnc: Server;
  let upstream: TcpServer;
  let novncUrl: string;
  let upstreamUrl: string;
  let h: Harness;

  beforeEach(async () => {
    h = harness();
    novnc = createHttpServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { location: 'http://169.254.169.254/' });
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('ok');
      }
    });
    await new Promise<void>((r) => novnc.listen(0, '127.0.0.1', r));
    novncUrl = `http://127.0.0.1:${(novnc.address() as AddressInfo).port}`;

    upstream = createTcpServer((sock) => {
      let buf = '';
      sock.on('data', (d) => {
        buf += d.toString();
        if (buf.includes('\r\n\r\n')) {
          sock.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n');
        }
      });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  });

  afterEach(() => {
    novnc.close();
    upstream.close();
    h.close();
  });

  it('returns 400 cleanly on malformed WebSocket upgrade URLs instead of throwing', async () => {
    const handler = createVncUpgradeHandler({
      novncUrl: upstreamUrl,
      authorize: () => true,
      token: () => 'tok',
    });
    const chunks: string[] = [];
    const sock = new Duplex({
      read() {},
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString());
        cb();
      },
    });
    const handled = handler({ url: '//[::1', headers: {} } as never, sock, Buffer.alloc(0));
    expect(handled).toBe(true);
    expect(chunks.join('')).toContain('400 Bad Request');
  });

  it('enforces single-use profile-bound WS tokens and auto-calls finishLogin on WS close', async () => {
    const finished: string[] = [];
    const sessions = createVncSessionManager({
      driver: {
        open: async () => ({ url: 'https://shop.example.com/', title: 'Shop' }),
        snapshot: async () => ({ url: '', title: '', text: '', refs: {} }),
        click: async () => ({ url: 'https://shop.example.com/', title: 'Shop' }),
        type: async () => ({ url: 'https://shop.example.com/', title: 'Shop' }),
        select: async () => ({ url: 'https://shop.example.com/', title: 'Shop', selected: [] }),
        screenshot: async () => ({ png: PNG, url: 'https://shop.example.com/', title: 'Shop' }),
        login: async () => ({ url: 'https://shop.example.com/', title: 'Shop' }),
        finishLogin: async (profile) => {
          finished.push(profile);
        },
        status: async (profile) => ({ profile, open: false, login: false }),
        sessions: async () => [],
        close: async () => {},
      },
      now: () => h.clock.now(),
    });
    const started = await sessions.start('amc', 'https://shop.example.com/');

    const handler = createVncUpgradeHandler({
      novncUrl: upstreamUrl,
      authorize: () => true,
      token: () => 'upstream-secret',
      sessions,
    });

    const core = createHttpServer((_req, res) => res.end());
    core.on('upgrade', (req, socket, head) => {
      if (!handler(req, socket, head)) socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
    });
    await new Promise<void>((r) => core.listen(0, '127.0.0.1', r));
    const corePort = (core.address() as AddressInfo).port;

    const upgrade = (path: string) =>
      new Promise<{ head: string; close: () => void }>((resolve, reject) => {
        const c = tcpConnect(corePort, '127.0.0.1', () => {
          c.write(
            `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
          );
        });
        let data = '';
        c.on('data', (d) => {
          data += d.toString();
          if (data.includes('\r\n\r\n')) resolve({ head: data, close: () => c.end() });
        });
        c.on('error', reject);
      });

    try {
      // Wrong profile with valid token -> 401.
      const wrongProfile = await upgrade(`/api/browser/vnc/websockify?profile=other&token=${started.token}`);
      expect(wrongProfile.head).toContain('401 Unauthorized');

      // Missing token -> 401.
      const missing = await upgrade('/api/browser/vnc/websockify?profile=amc');
      expect(missing.head).toContain('401 Unauthorized');

      // Valid single-use token + matching profile -> 101.
      const ok = await upgrade(`/api/browser/vnc/websockify?profile=amc&token=${started.token}`);
      expect(ok.head).toContain('101 Switching Protocols');

      // Reusing the same single-use token -> 401.
      const replay = await upgrade(`/api/browser/vnc/websockify?profile=amc&token=${started.token}`);
      expect(replay.head).toContain('401 Unauthorized');

      // Closing the WS auto-calls finishLogin('amc').
      ok.close();
      await new Promise((r) => setTimeout(r, 50));
      expect(finished).toEqual(['amc']);
    } finally {
      core.close();
    }
  });

  it('refuses redirects and sets security headers on /novnc/* assets', async () => {
    const cli = fakeCli(SHOP);
    const driver = createAgentBrowserDriver({
      profilesDir: join(h.dataDir, 'browser-profiles'),
      run: cli.run,
      tmpDir: h.dataDir,
    });
    const app = new Hono().route(
      '/api',
      http({
        ...h,
        bus: createEventBus({ db: h.db, clock: h.clock, log: h.log }),
        config: { ...h.config, engines: { ...h.config.engines, novnc_url: novncUrl } },
        driver,
        lookup: async () => ['93.184.216.34'],
      }),
    );
    const redir = await app.request('/api/browser/vnc/novnc/redirect');
    expect(redir.status).toBe(502);
    const ok = await app.request('/api/browser/vnc/novnc/vnc.html');
    expect(ok.status).toBe(200);
    expect(ok.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(ok.headers.get('content-security-policy')).toContain("frame-ancestors 'self'");
  });
});
