import type {
  AirgapVerify,
  Connection,
  EngineStatus,
  InstallSession,
  RemoteStatus,
  Settings,
} from '@opentruffle/shared';
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { createApiClient } from '../../src/lib/api.ts';
import { qk } from '../../src/lib/query.ts';
import { changePassphrase, isWrongPassphrase } from '../../src/views/settings/account/passphrase.ts';
import { isEntityId, isWledUrl } from '../../src/views/settings/ambient/AmbientSection.tsx';
import { connectionDiff, permissionOptions } from '../../src/views/settings/apps/ConnectionEditor.tsx';
import {
  airgapSourceVerdict,
  guessSourceKind,
  installView,
  pollInterval,
  progressLabel,
} from '../../src/views/settings/apps/install-model.ts';
import {
  effectivePermission,
  parseUsd,
  permissionSummary,
  sortConnections,
  statusTone,
} from '../../src/views/settings/apps/permissions.ts';
import { voiceOptions } from '../../src/views/settings/audio/AudioSection.tsx';
import { patchSettingsOptions } from '../../src/views/settings/data.ts';
import { dreamModeNote } from '../../src/views/settings/dream/DreamSection.tsx';
import { dreamWindowError } from '../../src/views/settings/dream/DreamWindowFields.tsx';
import { estimateTokens } from '../../src/views/settings/instructions/InstructionsSection.tsx';
import { engineLabel, engineTone } from '../../src/views/settings/models/ModelsSection.tsx';
import {
  describeWindow,
  inWindow,
  isQuietNow,
  minutesOf,
  windowLength,
} from '../../src/views/settings/notifications/quiet.ts';
import { airgapHolds, featureLabel, reachedRemotely } from '../../src/views/settings/privacy/PrivacySection.tsx';
import { isLoginServer, remotePollInterval } from '../../src/views/settings/remote/RemoteSection.tsx';
import { findSection, GROUPS, SECTIONS } from '../../src/views/settings/sections.ts';
import {
  formatBytesShort,
  formatGiB,
  formatMs,
  formatRate,
  formatUptime,
  percent,
} from '../../src/views/settings/system/format.ts';
import { connectionOf } from './fake-data.ts';

const NOW = Date.UTC(2026, 11, 8);

describe('permissions', () => {
  it('resolves "Use default" against the global setting', () => {
    expect(effectivePermission('default', 'auto_review')).toBe('auto_review');
    expect(effectivePermission('read_write', 'read_only')).toBe('read_write');
    expect(permissionSummary('default', 'read_only')).toBe('Read only (default)');
    expect(permissionSummary('auto_review', 'read_only')).toBe('Auto review');
    expect(permissionOptions('read_write')[0]).toEqual({ value: 'default', label: 'Use default (Read and write)' });
  });

  it('sorts connections needing attention first', () => {
    const list: Connection[] = [
      connectionOf('a', 'x', 'zeta', NOW),
      connectionOf('b', 'x', 'alpha', NOW),
      connectionOf('c', 'x', 'mid', NOW, { status: 'error' }),
      connectionOf('d', 'x', 'beta', NOW, { status: 'needs_auth' }),
    ];
    expect(sortConnections(list).map((c) => c.id)).toEqual(['d', 'c', 'b', 'a']);
    expect(statusTone('needs_auth')).toBe('warn');
    expect(statusTone('disabled')).toBe('muted');
  });

  it('parses auto-pay amounts', () => {
    expect(parseUsd('')).toBeNull();
    expect(parseUsd(' $12.50 ')).toBe(12.5);
    expect(parseUsd('20')).toBe(20);
    expect(parseUsd('12.505')).toBe('invalid');
    expect(parseUsd('-3')).toBe('invalid');
    expect(parseUsd('ten')).toBe('invalid');
  });

  it('sends only what changed in a connection edit', () => {
    const c = connectionOf('a', 'x', 'work', NOW, { review_notes: 'Be careful.' });
    expect(
      connectionDiff(c, {
        label: ' work ',
        permission: 'default',
        review_notes: 'Be careful.',
        allow_proactive_writes: false,
      }),
    ).toEqual({});
    expect(
      connectionDiff(c, {
        label: 'Work mail',
        permission: 'auto_review',
        review_notes: '  ',
        allow_proactive_writes: true,
      }),
    ).toEqual({ label: 'Work mail', permission: 'auto_review', review_notes: null, allow_proactive_writes: true });
    // An empty name is never sent.
    expect(
      connectionDiff(c, {
        label: '  ',
        permission: 'default',
        review_notes: 'Be careful.',
        allow_proactive_writes: false,
      }),
    ).toEqual({});
  });
});

describe('install sessions', () => {
  const session = (p: Partial<InstallSession>): InstallSession => ({
    id: 's1',
    app_id: 'so.notion',
    connection_id: null,
    status: 'awaiting_user',
    step_index: 0,
    step_count: 2,
    step_type: null,
    prompt: null,
    error: null,
    ...p,
  });

  it('maps each prompt to a view', () => {
    expect(
      installView(session({ status: 'running', prompt: { type: 'progress', message: 'Pulling', log: ['a'] } })),
    ).toEqual({
      kind: 'working',
      message: 'Pulling',
      log: ['a'],
    });
    expect(installView(session({ prompt: { type: 'oauth', authorize_url: 'https://x' } }))).toEqual({
      kind: 'oauth',
      url: 'https://x',
    });
    expect(
      installView(
        session({
          prompt: { type: 'device_code', verification_uri: 'https://g/d', user_code: 'AB-CD', expires_at: 5 },
        }),
      ),
    ).toMatchObject({ kind: 'device_code', code: 'AB-CD' });
    expect(installView(session({ prompt: { type: 'browser_login', vnc_url: '/vnc', profile: 'p' } }))).toMatchObject({
      kind: 'browser_login',
      url: '/vnc',
    });
    expect(installView(session({ status: 'done', prompt: { type: 'welcome', markdown: 'Hi' } }))).toEqual({
      kind: 'done',
      welcome: 'Hi',
    });
    expect(installView(session({ status: 'done', prompt: null }))).toEqual({ kind: 'done', welcome: null });
    expect(installView(session({ status: 'error', error: 'Boom' }))).toEqual({ kind: 'error', message: 'Boom' });
    expect(installView(session({ status: 'cancelled' }))).toEqual({ kind: 'cancelled' });
  });

  it('polls only while the box works or a sign-in happens elsewhere', () => {
    expect(pollInterval(session({ status: 'running' }))).toBe(800);
    expect(pollInterval(session({ prompt: { type: 'oauth', authorize_url: 'x' } }))).toBe(2000);
    expect(pollInterval(session({ prompt: { type: 'form', fields: [] } }))).toBe(false);
    expect(pollInterval(session({ status: 'done' }))).toBe(false);
    expect(pollInterval(undefined)).toBe(false);
  });

  it('labels progress and guesses source kinds', () => {
    expect(progressLabel(session({ step_index: 1, step_count: 3 }))).toBe('Step 2 of 3');
    expect(progressLabel(session({ step_count: 1 }))).toBeNull();
    expect(guessSourceKind('https://mcp.linear.app/mcp')).toBe('remote_mcp');
    expect(guessSourceKind('https://github.com/acme/weather-mcp')).toBe('git');
    expect(guessSourceKind('git@github.com:acme/x.git')).toBe('git');
    expect(guessSourceKind('ghcr.io/acme/weather:1.2')).toBe('oci');
    expect(guessSourceKind('/srv/apps/weather')).toBe('local');
    expect(guessSourceKind('so.notion')).toBe('catalog');
  });

  it('allows only sources that need no internet while air-gap is on', () => {
    expect(airgapSourceVerdict('local')).toBe('ok');
    expect(airgapSourceVerdict('oci')).toBe('cached_only');
    expect(airgapSourceVerdict('remote_mcp')).toBe('blocked');
    expect(airgapSourceVerdict('git')).toBe('blocked');
    expect(airgapSourceVerdict('catalog')).toBe('blocked');
  });
});

describe('changing the passphrase', () => {
  const answering = (status: number, code: string) =>
    createApiClient({
      fetch: async () =>
        new Response(JSON.stringify({ error: { code, message: 'nope' } }), {
          status,
          headers: { 'content-type': 'application/json' },
        }),
    });

  it('keeps the device signed in when only the current passphrase is wrong', async () => {
    for (const [status, code] of [
      [403, 'bad_credentials'],
      [401, 'bad_credentials'],
      [403, 'forbidden'],
    ] as const) {
      const signedOut: string[] = [];
      const err = await changePassphrase({ current: 'x', new: 'copper lantern rain' }, answering(status, code), (k) =>
        signedOut.push(k),
      ).catch((e: unknown) => e);
      expect(isWrongPassphrase(err), `${status} ${code}`).toBe(true);
      expect(signedOut, `${status} ${code}`).toEqual([]);
    }
  });

  it('still signs the device out when the session itself has expired', async () => {
    const signedOut: string[] = [];
    const err = await changePassphrase(
      { current: 'x', new: 'copper lantern rain' },
      answering(401, 'unauthorized'),
      (k) => signedOut.push(k),
    ).catch((e: unknown) => e);
    expect(isWrongPassphrase(err)).toBe(false);
    expect(signedOut).toEqual(['POST /auth/passphrase']);
  });

  it('resolves when the box accepts the change', async () => {
    const ok = createApiClient({
      fetch: async () =>
        new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    await expect(changePassphrase({ current: 'x', new: 'copper lantern rain' }, ok, () => {})).resolves.toBeUndefined();
  });
});

describe('saving settings', () => {
  const base = { airgap: false, user_name: 'Sam' } as unknown as Settings;
  const setup = () => {
    const qc = new QueryClient();
    qc.setQueryData(qk.settings, base);
    const answers: { resolve: (s: Settings) => void; reject: (e: unknown) => void }[] = [];
    const options = patchSettingsOptions(
      qc,
      () => new Promise<Settings>((resolve, reject) => answers.push({ resolve, reject })),
    );
    const save = (patch: Partial<Settings>) => qc.getMutationCache().build(qc, options).execute(patch);
    return { qc, answers, save };
  };

  it('keeps a later change on screen when the answer to an earlier save arrives', async () => {
    const { qc, answers, save } = setup();
    const first = save({ user_name: 'Alix' });
    const second = save({ airgap: true });
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    expect(qc.getQueryData(qk.settings)).toMatchObject({ user_name: 'Alix', airgap: true });

    // The box answers the first save with the settings as they were then: without the second.
    answers[0]!.resolve({ ...base, user_name: 'Alix' });
    await first;
    expect(qc.getQueryData(qk.settings)).toMatchObject({ user_name: 'Alix', airgap: true });

    answers[1]!.resolve({ ...base, user_name: 'Alix', airgap: true });
    await second;
    expect(qc.getQueryData(qk.settings)).toEqual({ ...base, user_name: 'Alix', airgap: true });
  });

  it('puts the old value back when a save fails', async () => {
    const { qc, answers, save } = setup();
    const failed = save({ user_name: 'Alix' }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    expect(qc.getQueryData(qk.settings)).toMatchObject({ user_name: 'Alix' });
    answers[0]!.reject(new Error('the box said no'));
    expect(await failed).toBeInstanceOf(Error);
    expect(qc.getQueryData(qk.settings)).toEqual(base);
  });
});

describe('quiet hours and windows', () => {
  it('handles windows that wrap midnight', () => {
    expect(minutesOf('07:30')).toBe(450);
    expect(minutesOf('7:30')).toBeNull();
    expect(inWindow(23 * 60 + 30, '23:00', '07:30')).toBe(true);
    expect(inWindow(7 * 60 + 30, '23:00', '07:30')).toBe(false);
    expect(inWindow(12 * 60, '09:00', '17:00')).toBe(true);
    expect(inWindow(12 * 60, '09:00', '09:00')).toBe(false);
    expect(isQuietNow({ enabled: true, start: '23:00', end: '07:30' }, new Date(2026, 0, 1, 2, 0))).toBe(true);
    expect(isQuietNow({ enabled: false, start: '23:00', end: '07:30' }, new Date(2026, 0, 1, 2, 0))).toBe(false);
    expect(windowLength('23:00', '07:30')).toBe(510);
    expect(describeWindow('23:00', '07:30')).toBe('8 h 30 min, overnight');
    expect(describeWindow('09:00', '17:00')).toBe('8 h');
    expect(describeWindow('09:00', '09:00')).toBeNull();
  });

  it('requires a Dream window of at least two hours', () => {
    expect(dreamWindowError('01:00', '07:00')).toBeNull();
    expect(dreamWindowError('23:30', '01:00')).toMatch(/two hours/);
    expect(dreamWindowError('02:00', '02:00')).toMatch(/differ/);
    expect(dreamWindowError('2am', '07:00')).toMatch(/times like/);
  });
});

describe('system, remote, privacy, models', () => {
  it('formats figures', () => {
    expect(formatUptime(3 * 86_400 + 4 * 3600)).toBe('3 d 4 h');
    expect(formatUptime(125)).toBe('2 min');
    expect(formatGiB(81 * 1024 ** 3)).toBe('81.0 GB');
    expect(formatGiB(128 * 1024 ** 3)).toBe('128 GB');
    expect(formatGiB(null)).toBe('—');
    expect(percent(63, 96)).toBe(66);
    expect(percent(1, 0)).toBeNull();
    expect(formatRate(52.44)).toBe('52.4 tok/s');
    expect(formatRate(3120)).toBe('3120 tok/s');
    expect(formatRate(0)).toBe('—');
    expect(formatRate(-5)).toBe('—');
    expect(formatRate(null)).toBe('—');
    expect(formatMs(2400)).toBe('2.4 s');
    expect(formatMs(61_000)).toBe('1 min 1 s');
    // Rounding never produces a 60th second or a 1000th millisecond.
    expect(formatMs(119_600)).toBe('2 min 0 s');
    expect(formatMs(59_960)).toBe('1 min 0 s');
    expect(formatMs(999.7)).toBe('1.0 s');
    expect(formatBytesShort(96_310)).toBe('94 KB');
  });

  it('polls Tailscale only while signing in, starting or bringing the address up', () => {
    const r = (p: Partial<RemoteStatus>): RemoteStatus => ({
      on: true,
      tailscale: 'running',
      url: 'https://box.ts.net',
      login_url: null,
      lan_url: null,
      ...p,
    });
    expect(remotePollInterval(r({ tailscale: 'needs_login' }))).toBe(2500);
    expect(remotePollInterval(r({ url: null }))).toBe(2500);
    expect(remotePollInterval(r({ tailscale: 'stopped', url: null }))).toBe(5000);
    expect(remotePollInterval(r({ on: false, tailscale: 'stopped', url: null }))).toBe(false);
    expect(remotePollInterval(r({}))).toBe(false);
    expect(remotePollInterval(r({ on: false, tailscale: 'needs_login' }))).toBe(false);
    expect(isLoginServer('')).toBe(true);
    expect(isLoginServer('https://headscale.example.com')).toBe(true);
    expect(isLoginServer('headscale.example.com')).toBe(false);
  });

  it('knows when the page itself came through the remote address that air-gap takes down', () => {
    expect(reachedRemotely('https://box.tail1234.ts.net', 'box.tail1234.ts.net')).toBe(true);
    expect(reachedRemotely('https://Box.Tail1234.ts.net/', 'box.tail1234.ts.net')).toBe(true);
    expect(reachedRemotely('https://box.tail1234.ts.net', 'opentruffle.local:7443')).toBe(false);
    expect(reachedRemotely('https://box.tail1234.ts.net:8443', 'box.tail1234.ts.net')).toBe(false);
    expect(reachedRemotely(null, 'box.tail1234.ts.net')).toBe(false);
    expect(reachedRemotely('not a url', 'box.tail1234.ts.net')).toBe(false);
  });

  it('only calls air-gap verified when the rules hold and the test was blocked', () => {
    const v: AirgapVerify = {
      on: true,
      nft_loaded: true,
      drop_packets: 1,
      drop_bytes: 1,
      test_connect: { target: '1.1.1.1:443', blocked: true },
      disabled_features: [],
    };
    expect(airgapHolds(v)).toBe(true);
    expect(airgapHolds({ ...v, test_connect: { target: 'x', blocked: false } })).toBe(false);
    expect(airgapHolds({ ...v, nft_loaded: false })).toBe(false);
    expect(featureLabel('web_search')).toBe('Web search');
    expect(featureLabel('calendar_sync')).toBe('Calendar sync');
  });

  it('describes engines and Dream modes', () => {
    const e = (p: Partial<EngineStatus>): EngineStatus => ({ unit: 'ot-llm-core', state: 'active', ...p });
    expect([engineLabel(e({})), engineTone(e({}))]).toEqual(['Running', 'go']);
    expect(engineLabel(e({ health: { status: 'loading', checked_at: 1 } }))).toBe('Starting');
    expect(engineTone(e({ state: 'failed' }))).toBe('stop');
    expect(engineLabel(e({ state: 'inactive' }))).toBe('Stopped');
    expect(dreamModeNote({ mode: 'weights', mode_reason: null })).toBeNull();
    expect(dreamModeNote({ mode: 'insights_only', mode_reason: 'smoke test failed' })).toMatch(/smoke test failed/);
    expect(dreamModeNote({ mode: 'disabled_profile', mode_reason: null })).toMatch(/Standard/);
  });

  it('validates ambient targets, voices and instruction size', () => {
    expect(isWledUrl('http://192.168.1.40')).toBe(true);
    expect(isWledUrl('192.168.1.40')).toBe(false);
    expect(isEntityId('light.desk_strip')).toBe(true);
    expect(isEntityId('switch.desk')).toBe(false);
    expect(voiceOptions('af_heart').some((v) => v.value === 'af_heart')).toBe(true);
    expect(voiceOptions('custom_voice').at(-1)).toEqual({ value: 'custom_voice', label: 'custom_voice' });
    expect(estimateTokens('a'.repeat(400))).toBe(100);
  });
});

describe('section registry', () => {
  it('has every section from the spec in a group, with unique ids', () => {
    const ids = SECTIONS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of [
      'account',
      'memory',
      'instructions',
      'notifications',
      'apps',
      'permissions',
      'schedules',
      'dream',
      'audio',
      'models',
      'remote',
      'privacy',
      'ambient',
      'developers',
      'system',
    ]) {
      expect(findSection(id)?.id).toBe(id);
    }
    expect(findSection('nope')).toBeUndefined();
    expect(SECTIONS.every((s) => GROUPS.includes(s.group))).toBe(true);
  });
});
