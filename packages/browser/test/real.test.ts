import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type BrowserDriver, createAgentBrowserDriver } from '../src/index.js';

// Real agent-browser + Chromium against a local test page. Opt in with OT_BROWSER_TESTS=1 (uses
// AGENT_BROWSER_BIN, default `agent-browser` on PATH; Chromium from `agent-browser install`).

const enabled = Boolean(process.env.OT_BROWSER_TESTS);

const PAGE = `<!doctype html><html><head><title>OT Test Page</title></head><body>
<h1>Test shop</h1>
<form action="/submit" method="get">
<label>Name <input name="name"></label>
<label>Size <select name="size"><option value="s">Small</option><option value="l">Large</option></select></label>
<button type="submit">Order</button></form>
<a href="/other">Other page</a></body></html>`;

describe.skipIf(!enabled)('agent-browser (real browser)', () => {
  let server: Server;
  let base: string;
  let dir: string;
  let driver: BrowserDriver;

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      res.setHeader('content-type', 'text/html');
      if (url.pathname === '/') res.end(PAGE);
      else if (url.pathname === '/submit') {
        res.end(
          `<!doctype html><title>Ordered</title><p>Order for ${url.searchParams.get('name')} size ${url.searchParams.get('size')}</p>`,
        );
      } else res.end('<!doctype html><title>Other</title><h1>Other page</h1>');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    dir = mkdtempSync(join(tmpdir(), 'ot-browser-real-'));
    driver = createAgentBrowserDriver({
      profilesDir: join(dir, 'profiles'),
      bin: process.env.AGENT_BROWSER_BIN ?? 'agent-browser',
      tmpDir: dir,
      timeoutMs: 60_000,
    });
  });

  afterAll(async () => {
    await driver.close().catch(() => {});
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('opens, snapshots, fills, selects, submits and screenshots', async () => {
    const profile = `t${process.pid}`;
    expect(await driver.open(profile, `${base}/`)).toEqual({ url: `${base}/`, title: 'OT Test Page' });
    const snap = await driver.snapshot(profile);
    const ref = (role: string, name: string) =>
      Object.entries(snap.refs).find(([, r]) => r.role === role && r.name?.startsWith(name))![0];
    expect(snap.text).toContain('Test shop');
    await driver.select(profile, ref('combobox', 'Size'), 'Large');
    await driver.type(profile, ref('textbox', 'Name'), 'Ada');
    const after = await driver.click(profile, ref('button', 'Order'));
    expect(after.url).toBe(`${base}/submit?name=Ada&size=l`);
    expect(after.title).toBe('Ordered');
    await expect(driver.click(profile, ref('link', 'Other'))).rejects.toMatchObject({ code: 'stale_ref' });
    const shot = await driver.screenshot(profile);
    expect(shot.png.subarray(0, 4).toString('hex')).toBe('89504e47');
    await driver.close(profile);
    expect(await driver.sessions()).toEqual([]);
  }, 180_000);
});
