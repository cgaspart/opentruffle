import { RemoteStatus, UpdateInfo } from '@opentruffle/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type ApiClient, createApiClient } from '../../src/lib/api.ts';
import { DataSources, EXTRA, PurgeResult, StorageStatus, UpdateStatus } from '../../src/lib/extras.ts';
import { itemsLabel } from '../../src/views/settings/apps/AppsSection.tsx';
import { latencyRows, TRIGGER_LABEL } from '../../src/views/settings/system/DevicePanels.tsx';
import { lastUpdateLine, updatesPollInterval } from '../../src/views/settings/system/SystemSection.tsx';
import { PASSPHRASE } from '../mock/seed.ts';
import { FAKE_CA_SHA256, type SettingsBackend, startSettingsBackend } from './fake.ts';

/**
 * §1.7 in the PWA: the pure helpers behind Settings → System (updates, task speed) and Apps
 * (data left by removed sources), and the fake's server extras against the client and schemas
 * the views use.
 */

describe('updates helpers', () => {
  const base: UpdateStatus = {
    current: '0.1.0',
    latest: '0.2.0',
    available: true,
    downloaded: false,
    notes: null,
    checked_at: 1,
    enabled: true,
  };

  it('polls only while a download runs', () => {
    expect(updatesPollInterval(undefined)).toBe(false);
    expect(updatesPollInterval(base)).toBe(false);
    expect(updatesPollInterval({ ...base, downloading: true })).toBe(2000);
  });

  it('describes the last update, a rollback included', () => {
    expect(lastUpdateLine(null)).toBeNull();
    expect(lastUpdateLine(undefined)).toBeNull();
    const ok = lastUpdateLine({
      ok: true,
      from: '0.1.0',
      to: '0.2.0',
      error: null,
      dream_doctor: 'passed',
      finished_at: Date.now() - 60_000,
    });
    expect(ok?.tone).toBe('go');
    expect(ok?.text).toMatch(/^Updated from 0\.1\.0 to 0\.2\.0 /);
    const doctor = lastUpdateLine({
      ok: true,
      from: '0.1.0',
      to: '0.2.0',
      error: null,
      dream_doctor: 'failed',
      finished_at: Date.now(),
    });
    expect(doctor).toMatchObject({ tone: 'warn', text: expect.stringContaining('Dream check afterwards failed') });
    const back = lastUpdateLine({
      ok: false,
      from: '0.1.0',
      to: '0.2.0',
      error: 'Health check failed.',
      dream_doctor: null,
      finished_at: Date.now(),
    });
    expect(back?.tone).toBe('stop');
    expect(back?.text).toMatch(
      /The update to 0\.2\.0 .* failed and the box went back to 0\.1\.0\. Health check failed\./,
    );
  });
});

describe('latency rows (O9)', () => {
  it('orders triggers, formats percentiles and drops empty ones', () => {
    const rows = latencyRows({
      schedule: { p50_ms: 18_000, p90_ms: 61_000, p99_ms: 140_000, n: 57 },
      user: { p50_ms: 2400, p90_ms: 7800, p99_ms: 21_000, n: 412 },
      api: { p50_ms: 0, p90_ms: 0, p99_ms: 0, n: 0 },
    });
    expect(rows).toEqual([
      { trigger: 'user', label: 'Your messages', n: 412, p50: '2.4 s', p90: '7.8 s', p99: '21.0 s' },
      { trigger: 'schedule', label: 'Schedules', n: 57, p50: '18.0 s', p90: '1 min 1 s', p99: '2 min 20 s' },
    ]);
    expect(latencyRows({})).toEqual([]);
    expect(Object.keys(TRIGGER_LABEL)).toHaveLength(7);
  });
});

describe('itemsLabel', () => {
  it('counts', () => {
    expect(itemsLabel(1)).toBe('1 item');
    expect(itemsLabel(52)).toBe('52 items');
  });
});

describe('the Settings fake: §1.7 extras', () => {
  let fake: SettingsBackend;
  let cookie = '';
  let api: ApiClient;
  const jarFetch: typeof fetch = async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (cookie) headers.set('cookie', cookie);
    const res = await fetch(input, { ...init, headers });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0] ?? '';
    return res;
  };

  beforeAll(async () => {
    fake = await startSettingsBackend({ tokenMs: 1 });
    api = createApiClient({ baseUrl: fake.url, fetch: jarFetch });
  });
  afterAll(async () => {
    await fake.close();
  });
  beforeEach(async () => {
    fake.reset();
    cookie = '';
    await api.call('POST /auth/login', { body: { passphrase: PASSPHRASE, device_name: 'test' } });
  });

  it('serves update states that parse as UpdateInfo and as the extended status', async () => {
    const u = await api.extra(EXTRA.updates, UpdateStatus);
    expect(UpdateInfo.safeParse(u).success).toBe(true);
    expect(u).toMatchObject({ available: true, downloaded: false, downloading: false, can_download: true });
    const checked = await api.extra(EXTRA.updatesCheck, UpdateStatus);
    expect(checked.checked_at).toBeGreaterThan(u.checked_at ?? 0);

    const started = await api.extra(EXTRA.updatesApply, UpdateStatus);
    expect(started).toMatchObject({ downloading: true, apply_after_download: true });
    let now = started;
    for (let i = 0; i < 5 && now.downloading; i++) now = await api.extra(EXTRA.updates, UpdateStatus);
    expect(now).toMatchObject({ downloading: false, downloaded: true });
    // The contract route still answers UpdateInfo.
    expect((await api.call('GET /system/updates')).downloaded).toBe(true);
  });

  it('serves storage, data sources and deleting a source', async () => {
    expect(StorageStatus.parse(await api.extra(EXTRA.storage, StorageStatus)).level).toBe('ok');
    const { sources } = await api.extra(EXTRA.dataSources, DataSources);
    expect(sources.find((x) => x.connection_id === 'con_gmail_old')).toMatchObject({ status: 'removed', items: 52 });
    await api.call('DELETE /connections/:id', { params: { id: 'con_cal' }, query: {} });
    const after = (await api.extra(EXTRA.dataSources, DataSources)).sources;
    expect(after.find((x) => x.connection_id === 'con_cal')).toMatchObject({ status: 'removed', items: 34 });
    expect(await api.extra(EXTRA.connectionData('con_cal'), PurgeResult)).toEqual({ ok: true, deleted: 34 });
    await expect(api.extra(EXTRA.connectionData('con_cal'), PurgeResult)).rejects.toMatchObject({ status: 404 });
  });

  it('reports the LAN address and CA fingerprint, and serves the CA with it', async () => {
    const r = RemoteStatus.parse(await api.call('GET /system/remote'));
    expect(r).toMatchObject({ lan_url: 'https://opentruffle.local:7443', lan_ca_sha256: FAKE_CA_SHA256 });
    const res = await jarFetch(api.url('/system/lan/ca.crt'));
    expect(res.headers.get('x-ot-ca-sha256')).toBe(FAKE_CA_SHA256);
    expect(await res.text()).toContain('BEGIN CERTIFICATE');
  });
});
