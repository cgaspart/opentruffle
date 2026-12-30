import type { InstallSession } from '@opentruffle/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type ApiClient, createApiClient } from '../../src/lib/api.ts';
import { buildChains, heldAt } from '../../src/views/settings/memory/history.ts';
import { PASSPHRASE } from '../mock/seed.ts';
import { type SettingsBackend, startSettingsBackend } from './fake.ts';
import { utc } from './fake-data.ts';

/**
 * The Settings/onboarding fake against the shared contract: every response goes through the
 * typed client's zod schemas, so the Playwright suites never test against a fiction.
 */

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
beforeEach(() => {
  fake.reset();
  cookie = '';
});

async function login() {
  await api.call('POST /auth/login', { body: { passphrase: PASSPHRASE, device_name: 'test' } });
}

/** Poll an install session until it waits for the person or ends. */
async function settle(s: InstallSession): Promise<InstallSession> {
  let cur = s;
  for (let i = 0; i < 10 && cur.status === 'running'; i++) {
    cur = await api.call('GET /apps/install/:session', { params: { session: cur.id } });
  }
  return cur;
}

describe('setup on a fresh box', () => {
  it('creates the account, signs in and hands out recovery codes once', async () => {
    fake.resetFresh();
    expect(await api.call('GET /auth/status')).toMatchObject({ setup_complete: false, authenticated: false });
    await expect(
      api.call('POST /auth/setup', { body: { passphrase: 'too short', device_name: 'Mac' } }),
    ).rejects.toMatchObject({ status: 400 });
    const res = await api.call('POST /auth/setup', {
      body: { passphrase: 'copper lantern rain sixty', device_name: 'Mac', timezone: 'Europe/Berlin' },
    });
    expect(res.recovery_codes).toHaveLength(10);
    expect(await api.call('GET /auth/status')).toMatchObject({ setup_complete: true, authenticated: true });
    const s = await api.call('GET /settings');
    expect(s).toMatchObject({ onboarding_complete: false, timezone: 'Europe/Berlin' });
    await expect(
      api.call('POST /auth/setup', { body: { passphrase: 'copper lantern rain sixty', device_name: 'Mac' } }),
    ).rejects.toMatchObject({ status: 409 });
    const fresh = await api.call('POST /auth/recovery-codes');
    expect(fresh.recovery_codes).not.toEqual(res.recovery_codes);
  });

  it('registers a passkey and finishes onboarding with the intro message in Main', async () => {
    fake.resetFresh();
    await api.call('POST /auth/setup', { body: { passphrase: 'copper lantern rain sixty', device_name: 'Mac' } });
    const opts = await api.call('POST /auth/passkey/register/options', { body: { label: 'Mac' } });
    expect(opts).toHaveProperty('challenge');
    const v = await api.call('POST /auth/passkey/register/verify', {
      body: {
        response: { id: 'cred1', rawId: 'cred1', type: 'public-key', response: { clientDataJSON: 'e30' } },
        label: 'Mac',
      },
    });
    expect(v.verified).toBe(true);
    expect((await api.call('GET /auth/passkeys')).passkeys).toHaveLength(1);
    await api.call('PUT /settings', { body: { user_name: 'Ana', assistant_name: 'Fern', onboarding_complete: true } });
    const sent = await api.call('POST /threads/:id/messages', { params: { id: 0 }, body: { text: 'Hi Fern' } });
    expect(sent.node_id).toBeGreaterThan(0);
  });
});

describe('settings', () => {
  it('returns every key and merges partial writes', async () => {
    await login();
    const s = await api.call('PUT /settings', {
      body: { quiet_hours: { enabled: true, start: '22:00', end: '06:30' } },
    });
    expect(s.quiet_hours.start).toBe('22:00');
    expect(s.assistant_name).toBe('Juniper');
  });
});

describe('memory history', () => {
  it('lists current memories by default and whole chains with history', async () => {
    await login();
    const heads = await api.call('GET /memory/items', { query: {} });
    expect(heads.items.every((m) => m.superseded_by === null && m.retired_at === null)).toBe(true);
    const all = await api.call('GET /memory/items', { query: { q: 'northwind', include_retired: true } });
    // The search matches only v2, but history brings the whole chain.
    expect(all.items.map((m) => m.id).sort()).toEqual(['mem_employer_1', 'mem_employer_2']);
    const chains = buildChains(all.items);
    expect(chains).toHaveLength(1);
    expect(heldAt(all.items.find((m) => m.id === 'mem_employer_1')!, utc(2025, 1, 1))).toBe(true);
    expect(heldAt(all.items.find((m) => m.id === 'mem_employer_1')!, utc(2025, 10, 1))).toBe(false);
  });

  it('answers as_of with the versions that held then, like core', async () => {
    await login();
    const ts = utc(2025, 2, 1);
    const then = await api.call('GET /memory/items', { query: { q: 'works at', as_of: ts } });
    expect(then.as_of).toBe(ts);
    expect(then.items.map((m) => m.id)).toEqual(['mem_employer_1']);
    const now = await api.call('GET /memory/items', { query: { q: 'works at' } });
    expect(now.as_of).toBeUndefined();
  });

  it('filters by tag, counts tags and pages with a cursor', async () => {
    await login();
    const fam = await api.call('GET /memory/items', { query: { tag: 'family' } });
    expect(fam.items.map((m) => m.text)).toEqual(expect.arrayContaining(['Mum’s birthday is on 14 May.']));
    const tags = await api.call('GET /memory/tags', { query: { prefix: 'fa' } });
    expect(tags.tags).toEqual([{ tag: 'family', count: 2 }]);
    const p1 = await api.call('GET /memory/items', { query: { limit: 3 } });
    expect(p1.items).toHaveLength(3);
    expect(p1.next_cursor).toBe('3');
    const p2 = await api.call('GET /memory/items', { query: { limit: 3, cursor: p1.next_cursor! } });
    expect(p2.items[0]?.id).not.toBe(p1.items[0]?.id);
  });

  it('a text edit supersedes (correction), tag edits are in place, old versions are read-only', async () => {
    await login();
    const created = await api.call('POST /memory/items', { body: { text: 'Gym on Tuesdays.', tags: ['health'] } });
    const tagged = await api.call('PATCH /memory/items/:id', {
      params: { id: created.id },
      body: { tags: ['health', 'routine'] },
    });
    expect(tagged.id).toBe(created.id);
    const fixed = await api.call('PATCH /memory/items/:id', {
      params: { id: created.id },
      body: { text: 'Gym on Wednesdays.' },
    });
    expect(fixed.id).not.toBe(created.id);
    const old = await api.call('GET /memory/items/:id', { params: { id: created.id } });
    expect(old.superseded_by).toBe(fixed.id);
    // A correction: the old row's interval is empty, so it never held.
    expect(old.valid_to).toBe(old.valid_from ?? old.created_at);
    await expect(
      api.call('PATCH /memory/items/:id', { params: { id: created.id }, body: { text: 'Gym on Fridays.' } }),
    ).rejects.toMatchObject({ status: 409, code: 'not_current' });
    await api.call('DELETE /memory/items/:id', { params: { id: fixed.id } });
    await expect(api.call('GET /memory/items/:id', { params: { id: created.id } })).rejects.toMatchObject({
      status: 404,
    });
  });

  it('a new valid_from records a change over time', async () => {
    await login();
    const next = await api.call('PATCH /memory/items/:id', {
      params: { id: 'mem_employer_2' },
      body: { text: 'Sam runs their own studio.', valid_from: utc(2026, 6, 1) },
    });
    const prev = await api.call('GET /memory/items/:id', { params: { id: 'mem_employer_2' } });
    expect(prev.valid_to).toBe(utc(2026, 6, 1));
    expect(next.valid_from).toBe(utc(2026, 6, 1));
  });

  it('profile, insights, entities and custom instructions', async () => {
    await login();
    const e = await api.call('POST /memory/profile', { body: { key: 'Pets', value: 'A cat called Miso' } });
    await api.call('PATCH /memory/profile/:id', { params: { id: e.id }, body: { value: 'Two cats' } });
    expect((await api.call('GET /memory/profile')).entries.find((x) => x.id === e.id)?.value).toBe('Two cats');
    await api.call('DELETE /memory/insights/:id', { params: { id: 'ins_short' } });
    expect((await api.call('GET /memory/insights', { query: {} })).insights.some((i) => i.id === 'ins_short')).toBe(
      false,
    );
    expect((await api.call('GET /memory/insights', { query: { include_retired: true } })).insights).toHaveLength(3);
    const ent = await api.call('GET /memory/entities/:id', { params: { id: 'ent_northwind' } });
    expect(ent.memories?.[0]?.id).toBe('mem_employer_2');
    await api.call('PUT /memory/custom-instructions', { body: { text: 'Be brief.' } });
    expect((await api.call('GET /memory/custom-instructions')).text).toBe('Be brief.');
  });
});

describe('apps', () => {
  it('installs from the catalog through a form step', async () => {
    await login();
    let s = await settle(await api.call('POST /apps/install', { body: { source: 'so.notion', kind: 'catalog' } }));
    expect(s.prompt?.type).toBe('form');
    s = await api.call('POST /apps/install/:session/step', { params: { session: s.id }, body: { answers: {} } });
    expect(s.error).toMatch(/required/);
    s = await api.call('POST /apps/install/:session/step', {
      params: { session: s.id },
      body: { answers: { token: 'secret_1' } },
    });
    s = await settle(s);
    expect(s.status).toBe('done');
    expect(s.prompt?.type).toBe('welcome');
    expect((await api.call('GET /apps')).apps.some((a) => a.id === 'so.notion')).toBe(true);
    const cat = await api.call('GET /apps/catalog', { query: { q: 'notion' } });
    expect(cat.apps[0]?.installed).toBe(true);
  });

  it('device codes are approved after a few polls, OAuth when the provider page is visited', async () => {
    await login();
    let gh = await settle(await api.call('POST /apps/install', { body: { source: 'com.github' } }));
    expect(gh.prompt).toMatchObject({ type: 'device_code', user_code: 'WDJB-MJHT' });
    for (let i = 0; i < 6 && gh.status !== 'done'; i++)
      gh = await api.call('GET /apps/install/:session', { params: { session: gh.id } });
    expect(gh.status).toBe('done');

    let gm = await settle(await api.call('POST /apps/install', { body: { source: 'com.google.gmail' } }));
    expect(gm.prompt?.type).toBe('oauth');
    const authorize = gm.prompt?.type === 'oauth' ? gm.prompt.authorize_url : '';
    expect((await fetch(authorize)).ok).toBe(true);
    gm = await settle(await api.call('GET /apps/install/:session', { params: { session: gm.id } }));
    expect(gm.status).toBe('done');
  });

  it('cancels, reconnects, edits and removes connections', async () => {
    await login();
    const s = await api.call('POST /apps/install', { body: { source: 'org.telegram' } });
    await api.call('DELETE /apps/install/:session', { params: { session: s.id } });
    expect((await api.call('GET /apps/install/:session', { params: { session: s.id } })).status).toBe('cancelled');

    let r = await settle(await api.call('POST /connections/:id/reconnect', { params: { id: 'con_slack_club' } }));
    r = await settle(
      await api.call('POST /apps/install/:session/step', {
        params: { session: r.id },
        body: { answers: { token: 'x' } },
      }),
    );
    expect(r.status).toBe('done');
    const slack = await api.call('GET /apps/:id/connections', { params: { id: 'com.slack' } });
    expect(slack.connections.find((c) => c.id === 'con_slack_club')?.status).toBe('ok');

    const c = await api.call('PATCH /connections/:id', {
      params: { id: 'con_cal' },
      body: { permission: 'auto_review', review_notes: 'Only my own calendar.' },
    });
    expect(c).toMatchObject({ permission: 'auto_review', review_notes: 'Only my own calendar.' });
    await api.call('DELETE /connections/:id', { params: { id: 'con_cal' }, query: { purge_data: true } });
    await api.call('DELETE /apps/:id', { params: { id: 'com.slack' }, query: {} });
    expect((await api.call('GET /apps')).apps.map((a) => a.id)).toEqual(['com.google.calendar']);
  });

  it('global permission and auto-pay', async () => {
    await login();
    const g = await api.call('PUT /permissions/global', { body: { permission: 'read_write', auto_pay_under_usd: 20 } });
    expect(g).toEqual({ permission: 'read_write', auto_pay_under_usd: 20 });
    expect((await api.call('GET /settings')).global_permission).toBe('read_write');
  });
});

describe('schedules', () => {
  it('creates, pauses, runs and deletes', async () => {
    await login();
    const s = await api.call('POST /schedules', {
      body: {
        name: 'Water the fig',
        spec: { kind: 'times', run_times: ['18:00'], allowed_days: ['sat'] },
        action: { type: 'prompt', prompt: 'Remind me to water the fig.' },
      },
    });
    expect(s.next_run_at).not.toBeNull();
    const paused = await api.call('PATCH /schedules/:id', { params: { id: s.id }, body: { enabled: false } });
    expect(paused.next_run_at).toBeNull();
    const run = await api.call('POST /schedules/:id/run', { params: { id: s.id } });
    expect(run.run_id).toMatch(/^run_/);
    await api.call('DELETE /schedules/:id', { params: { id: s.id } });
    expect((await api.call('GET /schedules', { query: {} })).schedules.some((x) => x.id === s.id)).toBe(false);
    expect((await api.call('GET /schedules', { query: { owner: 'app' } })).schedules.map((x) => x.id)).toEqual([
      'sch_slack',
    ]);
  });
});

describe('system, remote and dream', () => {
  it('reports status, switches profile, air-gaps and exports', async () => {
    await login();
    expect((await api.call('GET /system/status')).engines[0]?.unit).toBe('ot-llm-core');
    await api.call('PUT /system/profile', { body: { profile: 'turbo' } });
    expect((await api.call('GET /system/status')).engines[0]?.unit).toBe('ot-gufo');
    expect((await api.call('GET /dreams')).status.mode).toBe('weights');
    await api.call('PUT /system/profile', { body: { profile: 'max' } });
    expect((await api.call('GET /dreams')).status.mode).toBe('disabled_profile');
    const v = await api.call('POST /system/airgap', { body: { on: true } });
    expect(v).toMatchObject({ on: true, nft_loaded: true, test_connect: { blocked: true } });
    await expect(api.call('POST /system/remote', { body: { on: true } })).rejects.toMatchObject({ status: 409 });
    const ex = await api.call('POST /system/export');
    const dl = await jarFetch(api.url(ex.download_url!));
    expect(dl.ok).toBe(true);
    expect(await dl.json()).toHaveProperty('settings');
    expect((await api.call('GET /system/logs', { query: { unit: 'ot-llm-core', tail: 10 } })).lines).toHaveLength(10);
    // While air-gap is on, downloading an un-staged update is blocked.
    await expect(api.call('POST /system/updates/apply')).rejects.toMatchObject({ status: 409, code: 'airgap' });
    await api.call('POST /system/airgap', { body: { on: false } });
    // Not downloaded yet: apply downloads first (in the background), then installs.
    const u = await api.call('POST /system/updates/apply');
    expect(u.downloaded).toBe(false);
    let after = await api.call('GET /system/updates');
    for (let i = 0; i < 5 && !after.downloaded; i++) after = await api.call('GET /system/updates');
    expect(after.downloaded).toBe(true);
  });

  it('remote access asks for a Tailscale sign-in, then reports the address', async () => {
    await login();
    const on = await api.call('POST /system/remote', { body: { on: true } });
    expect(on).toMatchObject({ tailscale: 'needs_login', url: null });
    expect(on.login_url).toMatch(/^https:\/\/login\.tailscale\.com\//);
    let r = on;
    for (let i = 0; i < 4 && r.tailscale !== 'running'; i++) r = await api.call('GET /system/remote');
    expect(r).toMatchObject({ tailscale: 'running', url: 'https://box.tail1234.ts.net' });
  });

  it('dream settings, adapters and reset', async () => {
    await login();
    const d = await api.call('PUT /dreams/settings', {
      body: { window: ['00:30', '06:30'], duration: 'deep', review_before: true, enabled: true },
    });
    expect(d.window).toEqual(['00:30', '06:30']);
    expect((await api.call('GET /settings')).dream.duration).toBe('deep');
    const st = await api.call('POST /adapters/:id/activate', { params: { id: 'ad_2' } });
    expect(st.active_adapter_id).toBe('ad_2');
    expect((await api.call('POST /adapters/reset')).active_adapter_id).toBeNull();
  });

  it('rejects update download and un-staged apply with 409 while air-gap is on', async () => {
    await login();
    await api.call('POST /system/airgap', { body: { on: true } });
    await expect(api.call('POST /system/updates/check')).rejects.toMatchObject({ status: 409, code: 'airgap' });
    await expect(api.call('POST /system/updates/download')).rejects.toMatchObject({ status: 409, code: 'airgap' });
    await expect(api.call('POST /system/updates/apply')).rejects.toMatchObject({ status: 409, code: 'airgap' });
  });

  it('manages server task policy, remembered rules and emergency stop', async () => {
    await login();
    const initial = await api.call('GET /server-tasks/policy');
    expect(initial.policy.enabled).toBe(false);
    expect(initial.rules).toHaveLength(1);
    const updated = await api.call('PUT /server-tasks/policy', {
      body: { enabled: true, model_storage_budget_gb: 80, project_folders: ['/srv/app'] },
    });
    expect(updated.policy.enabled).toBe(true);
    expect(updated.policy.model_storage_budget_gb).toBe(80);
    expect(updated.policy.project_folders).toEqual(['/srv/app']);
    await api.call('DELETE /server-tasks/rules/:id', { params: { id: initial.rules[0]!.id } });
    expect((await api.call('GET /server-tasks/policy')).rules).toHaveLength(0);
    expect(await api.call('POST /server-tasks/stop-all')).toEqual({ stopped: 0 });
  });

  it('factory reset returns the box to setup', async () => {
    await login();
    await expect(
      api.call('POST /system/factory-reset', { body: { keep_models: true, confirm: 'nope' as 'RESET' } }),
    ).rejects.toMatchObject({ status: 400 });
    await api.call('POST /system/factory-reset', { body: { keep_models: true, confirm: 'RESET' } });
    await new Promise((r) => setTimeout(r, 30));
    expect(await api.call('GET /auth/status')).toMatchObject({ setup_complete: false, authenticated: false });
  });
});
