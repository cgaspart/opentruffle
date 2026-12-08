import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ApiRequestError, createApiClient } from '../../src/lib/api.ts';
import { canUpdate } from '../../src/views/settings/apps/AppsSection.tsx';
import { updateRequest } from '../../src/views/settings/apps/UpdateDialog.tsx';
import {
  blockersOf,
  describeChange,
  fetchUpdateInfo,
  postAppUpdate,
  updateVerdict,
} from '../../src/views/settings/apps/update-app.ts';
import { agentSetup } from '../../src/views/settings/developers/DevelopersSection.tsx';
import { PASSPHRASE } from '../mock/seed.ts';
import { type SettingsBackend, startSettingsBackend } from './fake.ts';

// Settings → Apps "Update" (§1.6 D9, `ot apps deploy --update/--replace`) and Settings → Coding
// agents (§1.6 D10, `ot load`).

describe('redeploy helpers', () => {
  it('only offers Update for apps with code on the box', () => {
    expect(canUpdate({ source: 'local' })).toBe(true);
    expect(canUpdate({ source: 'container' })).toBe(true);
    expect(canUpdate({ source: 'builtin' })).toBe(false);
    expect(canUpdate({ source: 'remote_mcp' })).toBe(false);
  });

  it('keeps the recorded kind for the recorded source and guesses others', () => {
    const info = {
      app_id: 'a',
      updatable: true,
      reason: null,
      source: 'dev.example.notes',
      kind: 'catalog' as const,
      runner: 'podman',
    };
    expect(updateRequest('a', '  ', info)).toEqual({ app_id: 'a' });
    expect(updateRequest('a', 'dev.example.notes', info)).toEqual({
      app_id: 'a',
      source: 'dev.example.notes',
      kind: 'catalog',
    });
    expect(updateRequest('a', '/srv/apps/notes ', info)).toEqual({
      app_id: 'a',
      source: '/srv/apps/notes',
      kind: 'local',
    });
    expect(updateRequest('a', 'https://github.com/example/notes.git', undefined)).toMatchObject({ kind: 'git' });
  });

  it('describes manifest changes in words', () => {
    expect(describeChange({ field: 'version', from: '0.1.0', to: '0.2.0' })).toEqual({
      label: 'Version',
      text: '0.1.0 → 0.2.0',
    });
    expect(
      describeChange({
        field: 'install_steps',
        from: { removed: ['text:old'] },
        to: { added: ['text:city', 'oauth:google'], changed: [] },
      }),
    ).toEqual({ label: 'Setup steps', text: 'adds city, google; drops old' });
    expect(describeChange({ field: 'requires_internet', from: true, to: false })).toEqual({
      label: 'Needs the internet',
      text: 'yes → no',
    });
    expect(describeChange({ field: 'background', from: null, to: { command: ['x'] } }).text).toMatch(/^none → /);
    expect(describeChange({ field: 'foreground', from: null, to: { mcp: {} } }).text).toBe('added');
  });

  it('says what going ahead does', () => {
    const base = { from_version: '1.0.0', to_version: '1.1.0', changes: [], blockers: [], connections: 1 };
    expect(updateVerdict(base)).toEqual({
      tone: 'go',
      title: 'Update v1.0.0 → v1.1.0',
      body: 'Only the code changes. Keeps its 1 account, their sign-ins, permissions and data.',
    });
    expect(updateVerdict({ ...base, to_version: '1.0.0' }).title).toBe('Redeploy v1.0.0');
    expect(updateVerdict({ ...base, blockers: ['x'] })).toMatchObject({ tone: 'warn', title: 'Needs a reinstall' });
  });

  it('reads the blockers of a 409 only', () => {
    expect(blockersOf(new ApiRequestError(409, 'conflict', 'no', { blockers: ['a', 2, 'b'] }))).toEqual(['a', 'b']);
    expect(blockersOf(new ApiRequestError(400, 'bad', 'no', { blockers: ['a'] }))).toEqual([]);
    expect(blockersOf(new Error('x'))).toEqual([]);
  });
});

describe('redeploy routes against the Settings fake', () => {
  let fake: SettingsBackend;
  let cookie = '';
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
  });
  afterAll(async () => {
    await fake.close();
  });
  beforeEach(async () => {
    fake.reset();
    cookie = '';
    const api = createApiClient({ baseUrl: fake.url, fetch: jarFetch });
    await api.call('POST /auth/login', { body: { passphrase: PASSPHRASE, device_name: 'test' } });
  });
  const o = () => ({ baseUrl: fake.url, fetch: jarFetch });

  it('previews, applies and refuses with blockers', async () => {
    const info = await fetchUpdateInfo('com.slack', o());
    expect(info).toMatchObject({ updatable: true, kind: 'oci' });
    expect(await fetchUpdateInfo('com.google.calendar', o())).toMatchObject({ updatable: false, source: null });
    await expect(fetchUpdateInfo('nope', o())).rejects.toMatchObject({ status: 404 });

    const preview = await postAppUpdate({ app_id: 'com.slack', dry_run: true }, o());
    expect(preview).toMatchObject({ dry_run: true, applied: false, from_version: '1.2.0', connections: 2 });
    const done = await postAppUpdate({ app_id: 'com.slack' }, o());
    expect(done).toMatchObject({ applied: true, to_version: '1.3.0', app: { version: '1.3.0' } });

    const err = await postAppUpdate(
      { app_id: 'com.slack', source: 'ghcr.io/example/slack:needs-setup', kind: 'oci' },
      o(),
    ).catch((e: unknown) => e);
    expect(blockersOf(err)).toEqual([expect.stringMatching(/needs input/)]);
  });

  it('reports a box without the routes', async () => {
    const old: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { code: 'not_found', message: 'no route for POST /api/apps/update' } }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    await expect(postAppUpdate({ app_id: 'x' }, { fetch: old })).rejects.toMatchObject({
      status: 404,
      code: 'not_supported',
    });
  });
});

describe('coding agent setup', () => {
  it('points every command at the box the PWA is served from', () => {
    const s = agentSetup('https://box.tail1234.ts.net/');
    expect(s.login).toBe('ot login https://box.tail1234.ts.net');
    expect(s.load).toMatch(/^ot load all/);
    expect(s.claudeMcp).toBe(
      'claude mcp add --transport http opentruffle https://box.tail1234.ts.net/mcp --header "Authorization: Bearer $OT_API_KEY"',
    );
    expect(s.codexToml).toContain('url = "https://box.tail1234.ts.net/mcp"');
    expect(s.prompt).toContain('ot load skills --json');
    expect(s.prompt).toContain('never ask for my passphrase');
    expect(s.apps).toContain('ot apps deploy ./my-app --update');
  });
});
