import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SystemStatus, UpdateInfo } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { EXIT } from '../src/exit.js';
import { type FakeCore, ot, startFakeCore, type TestEnv, testEnv } from './helpers.js';

/**
 * §1.7 ops from the CLI: forced update checks, the download state and the last update's outcome
 * (O6), latency percentiles and free disk space in `ot status` (O9, device health), and deleting
 * what a connection or app brought in, separately from removing it (O10).
 */

let core: FakeCore | undefined;
let t: TestEnv | undefined;
afterEach(async () => {
  await core?.close();
  t?.cleanup();
  core = undefined;
  t = undefined;
});

type Extra = (req: IncomingMessage, res: ServerResponse, body: Buffer) => boolean | Promise<boolean>;
const reply = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
  return true;
};

const info = (o: Partial<UpdateInfo> = {}): UpdateInfo => ({
  current: '1.0.0',
  latest: '1.1.0',
  available: true,
  downloaded: false,
  notes: '- Faster Dream',
  checked_at: Date.UTC(2026, 11, 8, 5, 15),
  enabled: false,
  last_result: null,
  ...o,
});

const status: SystemStatus = {
  version: '1.0.0',
  uptime_s: 120,
  profile: 'standard',
  engines: [],
  slots: [],
  tok_s: { prefill: null, decode: null },
  memory: { total_bytes: 128e9, used_bytes: 64e9, gtt_total_bytes: null, gtt_used_bytes: null },
  dream_mode: 'weights',
  airgap: false,
  remote: { on: false, url: null },
  latency: {
    user: { p50_ms: 2400, p90_ms: 7800, p99_ms: 21_000, n: 412 },
    schedule: { p50_ms: 18_000, p90_ms: 61_000, p99_ms: 140_000, n: 57 },
  },
  jobs: { queued: 0, running: 0, failed_24h: 0 },
};

async function env(handlers: Parameters<typeof startFakeCore>[0] = {}, extra?: Extra) {
  core = await startFakeCore({ ...handlers, ...(extra ? { extra } : {}) });
  t = testEnv({ env: { OT_URL: core.url, OT_API_KEY: 'test-key' } });
  return t;
}

describe('ot update', () => {
  it('check forces a release check through core and shows the download and the last outcome', async () => {
    const seen: string[] = [];
    await env({}, (req, res) => {
      seen.push(`${req.method} ${req.url}`);
      if (req.method === 'POST' && req.url === '/api/system/updates/check')
        return reply(res, 200, {
          ...info({
            last_result: {
              ok: false,
              from: '1.0.0',
              to: '1.0.5',
              error: 'health check failed',
              dream_doctor: null,
              finished_at: Date.UTC(2026, 11, 1),
            },
          }),
          downloading: true,
          downloading_version: '1.1.0',
          download_error: null,
          can_download: true,
          apply_after_download: false,
        });
      return false;
    });
    const r = await ot(t!, 'update', 'check');
    expect(r.code).toBe(EXIT.ok);
    expect(seen).toEqual(['POST /api/system/updates/check']);
    expect(r.out).toContain('current 1.0.0, latest 1.1.0 (update available)');
    expect(r.out).toContain('downloading 1.1.0');
    expect(r.out).toMatch(/last update: 1\.0\.0 → 1\.0\.5 failed .* rolled back to 1\.0\.0: health check failed/);
    expect(r.out).toContain('automatic checks are off');

    const j = await ot(t!, 'update', 'check', '--json');
    expect(j.json()).toMatchObject({ latest: '1.1.0', downloading: true, last_result: { ok: false } });
  });

  it('check falls back to the cached result on an older core', async () => {
    await env({ handlers: { 'GET /system/updates': () => ({ json: info({ available: false, latest: '1.0.0' }) }) } });
    const r = await ot(t!, 'update', 'check');
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toContain('current 1.0.0, latest 1.0.0');
    expect(core!.callsTo('GET /system/updates')).toHaveLength(1);
  });

  it('status reports a successful last update; download and apply report the background download', async () => {
    await env(
      {
        handlers: {
          'GET /system/updates': () => ({
            json: info({
              current: '1.1.0',
              available: false,
              last_result: {
                ok: true,
                from: '1.0.0',
                to: '1.1.0',
                error: null,
                dream_doctor: 'failed',
                finished_at: 1,
              },
            }),
          }),
          'POST /system/updates/apply': () => ({
            status: 202,
            json: { ...info(), downloading: true, downloading_version: '1.1.0', apply_after_download: true },
          }),
        },
      },
      (req, res) =>
        req.method === 'POST' && req.url === '/api/system/updates/download'
          ? reply(res, 202, { ...info(), downloading: true, downloading_version: '1.1.0' })
          : false,
    );
    const st = await ot(t!, 'update', 'status');
    expect(st.out).toMatch(/last update: 1\.0\.0 → 1\.1\.0, done/);
    expect(st.out).toContain('ot dream doctor');
    const dl = await ot(t!, 'update', 'download');
    expect(dl.out.trim()).toBe('downloading 1.1.0; see `ot update status`');
    const ap = await ot(t!, 'update', 'apply', '--yes');
    expect(ap.code).toBe(EXIT.ok);
    expect(ap.out.trim()).toBe('downloading 1.1.0; it installs when verified and core restarts');
  });

  it('surfaces a refused download with the installer hint', async () => {
    await env({}, (req, res) =>
      req.url === '/api/system/updates/download'
        ? reply(res, 501, {
            error: {
              code: 'download_unsupported',
              message: 'this box does not download releases itself; update it with: sudo install.sh update',
            },
          })
        : false,
    );
    const r = await ot(t!, 'update', 'download');
    expect(r.code).not.toBe(EXIT.ok);
    expect(r.err).toContain('install.sh update');
  });
});

describe('ot status: latency percentiles and free disk', () => {
  it('prints task-completion percentiles per trigger and the disk figure', async () => {
    await env({ handlers: { 'GET /system/status': () => ({ json: status }) } }, (req, res) =>
      req.url === '/api/system/storage'
        ? reply(res, 200, {
            path: '/var/lib/opentruffle',
            total_bytes: 2e12,
            free_bytes: 40e9,
            used_bytes: 1.96e12,
            level: 'low',
          })
        : false,
    );
    const r = await ot(t!, 'status');
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toMatch(/disk\s+.* free of .* \(low\)/);
    const rows = r.out.split('\n');
    expect(rows.find((l) => /^TRIGGER\s+P50\s+P90\s+P99\s+N/.test(l))).toBeTruthy();
    expect(rows.find((l) => l.startsWith('user'))).toMatch(/2400 ms\s+7800 ms\s+21000 ms\s+412/);
    expect(rows.find((l) => l.startsWith('schedule'))).toMatch(/18000 ms\s+61000 ms\s+140000 ms\s+57/);
    const j = await ot(t!, 'status', '--json');
    expect(j.json()).toMatchObject({ status: { latency: { user: { n: 412 } } }, storage: { level: 'low' } });
  });

  it('still prints the status when core has no disk figure', async () => {
    await env({ handlers: { 'GET /system/status': () => ({ json: status }) } });
    const r = await ot(t!, 'status');
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).not.toContain('disk ');
  });
});

describe('deleting what a connection brought in (O10)', () => {
  const sources = [
    {
      app_id: 'dev.opentruffle.gmail',
      app_name: 'Gmail',
      connection_id: 'conn-1',
      label: null,
      items: 12,
      first_at: 1,
      last_at: Date.UTC(2026, 11, 7),
      status: 'removed',
    },
  ];

  it('lists sources, forgets a removed connection and an app, and says removal keeps data', async () => {
    const deleted: string[] = [];
    await env({ handlers: { 'DELETE /connections/:id': () => ({ json: { ok: true } }) } }, (req, res) => {
      if (req.method === 'GET' && req.url === '/api/apps/data') return reply(res, 200, { sources });
      if (req.method === 'DELETE' && /^\/api\/(connections|apps)\/[^/]+\/data$/.test(req.url ?? '')) {
        deleted.push(req.url!);
        return reply(res, 200, { ok: true, deleted: req.url!.includes('connections') ? 12 : 1 });
      }
      return false;
    });
    const list = await ot(t!, 'apps', 'data');
    expect(list.out).toMatch(/Gmail\s+conn-1\s+\(removed\)\s+12/);

    const rm = await ot(t!, 'connections', 'remove', 'conn-2', '--yes');
    expect(rm.out.trim()).toBe(
      'removed conn-2; what it brought in stays (delete it with: ot connections forget conn-2)',
    );
    expect(core!.callsTo('DELETE /connections/:id')[0]!.query.get('purge_data')).toBe('false');

    const f = await ot(t!, 'connections', 'forget', 'conn-1', '--yes');
    expect(f.out.trim()).toBe(
      'deleted 12 items from conn-1\nfacts already learned from it stay in memory (remove them in Settings → Memory)',
    );
    const g = await ot(t!, 'apps', 'forget', 'dev.opentruffle.gmail', '--yes', '--json');
    expect(g.json()).toEqual({ ok: true, deleted: 1 });
    expect(deleted).toEqual(['/api/connections/conn-1/data', '/api/apps/dev.opentruffle.gmail/data']);
  });

  it('asks before deleting', async () => {
    await env({}, (req, res) => (req.method === 'DELETE' ? reply(res, 200, { ok: true, deleted: 3 }) : false));
    const r = await ot(t!, 'connections', 'forget', 'conn-1');
    expect(r.code).toBe(EXIT.usage);
    expect(r.err).toContain('--yes');
  });
});
