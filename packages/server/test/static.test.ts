import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findWebDir, serveStatic } from '../src/static.js';

describe('static PWA serving', () => {
  let root: string;
  let app: Hono;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'ot-web-'));
    writeFileSync(join(root, 'index.html'), '<!doctype html><title>opentruffle</title>');
    mkdirSync(join(root, 'assets'));
    writeFileSync(join(root, 'assets', 'index-abc123.js'), 'console.log(1)');
    writeFileSync(join(root, 'sw.js'), 'self.addEventListener("fetch", () => {})');
    writeFileSync(join(root, 'manifest.webmanifest'), '{}');
    writeFileSync(join(root, '.env'), 'SECRET=1');
    app = new Hono();
    app.use('*', serveStatic(root));
    app.all('*', (c) => c.json({ api: c.req.path }, 404));
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('serves hashed assets as immutable and the shell as no-cache', async () => {
    const asset = await app.request('/assets/index-abc123.js');
    expect(asset.status).toBe(200);
    expect(asset.headers.get('content-type')).toContain('javascript');
    expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(await asset.text()).toBe('console.log(1)');

    const shell = await app.request('/');
    expect(shell.headers.get('content-type')).toContain('text/html');
    expect(shell.headers.get('cache-control')).toBe('no-cache');
    expect(await shell.text()).toContain('<title>opentruffle</title>');

    const sw = await app.request('/sw.js');
    expect(sw.headers.get('cache-control')).toBe('no-cache');
    expect(sw.headers.get('service-worker-allowed')).toBe('/');
    expect((await app.request('/manifest.webmanifest')).headers.get('cache-control')).toBe('no-cache');
  });

  it('falls back to the shell for client routes but not for missing assets or the API', async () => {
    const route = await app.request('/settings/system');
    expect(route.status).toBe(200);
    expect(await route.text()).toContain('opentruffle');
    expect((await app.request('/assets/index-old.js')).status).toBe(404);
    expect((await app.request('/icons/missing.PNG')).status).toBe(404);
    // A route ending in a dotted id (an app's bundle id) is a client route, not a file.
    const app_ = await app.request('/settings/apps/com.slack?reconnect=conn_1');
    expect(app_.status).toBe(200);
    expect(await app_.text()).toContain('opentruffle');
    expect(await (await app.request('/api/nope')).json()).toEqual({ api: '/api/nope' });
    expect(await (await app.request('/v1/models')).json()).toEqual({ api: '/v1/models' });
    expect(await (await app.request('/mcp')).json()).toEqual({ api: '/mcp' });
  });

  it('never serves dotfiles or paths outside the root', async () => {
    expect(await (await app.request('/.env')).text()).not.toContain('SECRET');
    const traversal = await app.request('/%2e%2e/%2e%2e/etc/passwd');
    expect(await traversal.text()).not.toContain('root:');
    expect((await app.request('/assets/index-abc123.js', { method: 'POST' })).status).toBe(404);
  });

  it('finds the web build from OT_WEB_DIR', () => {
    expect(findWebDir({ OT_WEB_DIR: root })).toBe(root);
  });
});
