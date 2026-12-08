import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate, openDb } from '@opentruffle/db';
import { createFakeClock, createMemoryLogger, createSettings } from '@opentruffle/kernel';
import { type DreamRunStatus, type DreamStatus, OtConfig, type SettingsRepo } from '@opentruffle/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrationSources } from '../src/core.js';
import { airgapMarker, readProfileRecord, SystemError, SystemService, writeProfileRecord } from '../src/system.js';
import { type FakeRunner, fakeRunner, fakeSupervisor } from './helpers.js';

describe('SystemService', () => {
  let dataDir: string;
  let run: FakeRunner;
  let settings: SettingsRepo;
  let supervisor: ReturnType<typeof fakeSupervisor>;
  let connects: string[];
  let night: DreamRunStatus | null;

  let longJob = false;
  const service = (o: { systemd: boolean; statusFile?: string; recentLogs?: (n: number) => string[] }) => {
    const clock = createFakeClock();
    const db = openDb();
    migrate(db, { sources: migrationSources(), now: () => clock.now() });
    settings = createSettings({ db, clock });
    return new SystemService({
      db,
      config: OtConfig.parse({ data_dir: dataDir, server: { port: 7300 } }),
      settings,
      clock,
      log: createMemoryLogger('error').log,
      run,
      supervisor,
      dream: () => ({
        status: () =>
          ({ current: night ? ({ id: 'd1', status: night } as DreamStatus['current']) : null }) as DreamStatus,
      }),
      longContextActive: () => longJob,
      version: '1.2.3',
      startedAt: clock.now(),
      systemd: o.systemd,
      statusFile: o.statusFile ?? join(dataDir, 'no-status.json'),
      connector: async (host, port) => {
        connects.push(`${host}:${port}`);
        return { connected: false, detail: 'EPERM' };
      },
      ...(o.recentLogs ? { recentLogs: o.recentLogs } : {}),
    });
  };

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'ot-system-'));
    run = fakeRunner();
    supervisor = fakeSupervisor('standard');
    connects = [];
    night = null;
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  describe('air-gap', () => {
    it('writes the marker, starts the unit, takes Tailscale down and verifies with nft counters', async () => {
      const statusFile = join(dataDir, 'status.json');
      writeFileSync(statusFile, JSON.stringify({ loaded: true, packets: 12, bytes: 3400 }));
      run.on((cmd) => cmd === 'systemctl', {});
      run.on((cmd) => cmd === 'tailscale', {});
      const sys = service({ systemd: true, statusFile });
      settings.set('remote', { enabled: true, login_server: null });

      const v = await sys.setAirgap(true);
      expect(existsSync(airgapMarker(dataDir))).toBe(true);
      expect(settings.get('airgap')).toBe(true);
      expect(settings.get('remote').enabled).toBe(false);
      expect(run.calls.map((c) => [c.cmd, ...c.args].join(' '))).toEqual([
        'systemctl start opentruffle-airgap.service',
        'tailscale down',
        'systemctl start opentruffle-airgap-status.service',
      ]);
      expect(v).toMatchObject({ on: true, nft_loaded: true, drop_packets: 12, drop_bytes: 3400 });
      expect(connects).toEqual(['1.1.1.1:443']);

      await sys.setAirgap(false);
      expect(existsSync(airgapMarker(dataDir))).toBe(false);
      expect(settings.get('airgap')).toBe(false);
      expect(
        run.calls.some((c) => c.cmd === 'systemctl' && c.args.join(' ') === 'stop opentruffle-airgap.service'),
      ).toBe(true);
    });

    it('rolls the marker back when the unit refuses', async () => {
      run.on((cmd, args) => cmd === 'systemctl' && args[1] === 'opentruffle-airgap.service', {
        code: 1,
        stderr: 'Access denied',
      });
      const sys = service({ systemd: true });
      await expect(sys.setAirgap(true)).rejects.toBeInstanceOf(SystemError);
      expect(existsSync(airgapMarker(dataDir))).toBe(false);
      expect(settings.get('airgap')).toBe(false);
    });

    it('only reconciles settings in sync mode and follows the marker on startup', async () => {
      const sys = service({ systemd: true });
      mkdirSync(join(dataDir), { recursive: true });
      writeFileSync(airgapMarker(dataDir), '');
      expect(sys.syncAirgapFromMarker()).toBe(true);
      expect(settings.get('airgap')).toBe(true);
      run.calls.length = 0;
      await sys.setAirgap(false, { syncOnly: true });
      expect(settings.get('airgap')).toBe(false);
      expect(run.calls.filter((c) => c.args[1] === 'opentruffle-airgap.service')).toEqual([]);
    });

    it('never touches systemd in dev', async () => {
      const sys = service({ systemd: false });
      await sys.setAirgap(true);
      expect(run.calls).toEqual([]);
      expect(existsSync(airgapMarker(dataDir))).toBe(true);
    });
  });

  describe('remote access', () => {
    const status = (state: string) =>
      JSON.stringify({ BackendState: state, Self: { DNSName: 'box.tail1234.ts.net.' }, AuthURL: '' });

    it('reports Tailscale missing', async () => {
      const sys = service({ systemd: true });
      expect(await sys.remoteStatus()).toMatchObject({ on: false, tailscale: 'not_installed' });
      await expect(sys.setRemote(true)).rejects.toMatchObject({ status: 409, code: 'tailscale_missing' });
    });

    it('serves the box over HTTPS once the node runs, and resets on off', async () => {
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'status', { stdout: status('Running') });
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'serve', {});
      const sys = service({ systemd: true });
      const on = await sys.setRemote(true);
      expect(on).toMatchObject({ on: true, tailscale: 'running', url: 'https://box.tail1234.ts.net' });
      expect(run.calls.map((c) => [c.cmd, ...c.args].join(' '))).toContain(
        'tailscale serve --bg --https=443 http://127.0.0.1:7300',
      );
      const off = await sys.setRemote(false);
      expect(off.on).toBe(false);
      expect(run.calls.map((c) => c.args.join(' '))).toContain('serve reset');
    });

    it('returns the login URL while the node needs to sign in', async () => {
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'status', { stdout: status('NeedsLogin') });
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'up', {
        stdout: JSON.stringify({ AuthURL: 'https://login.tailscale.com/a/abc' }),
      });
      const sys = service({ systemd: true });
      const r = await sys.setRemote(true, 'https://hs.example');
      expect(r).toMatchObject({ on: false, tailscale: 'needs_login', login_url: 'https://login.tailscale.com/a/abc' });
      expect(run.calls.find((c) => c.args[0] === 'up')?.args).toContain('--login-server=https://hs.example');
      expect(settings.get('remote')).toEqual({ enabled: true, login_server: 'https://hs.example' });
    });

    it('refuses remote access in air-gap mode', async () => {
      const sys = service({ systemd: false });
      await sys.setAirgap(true);
      await expect(sys.setRemote(true)).rejects.toMatchObject({ code: 'airgap_on' });
    });
  });

  describe('logs and reset', () => {
    it('reads the user journal, falling back to core’s own ring', async () => {
      run.on((cmd, args) => cmd === 'journalctl' && args.includes('ot-llm-core.service'), {
        stdout: '-- Logs begin --\nline 1\nline 2\n',
      });
      const sys = service({ systemd: true, recentLogs: (n) => [`ring ${n}`] });
      expect(await sys.logs(50, 'ot-llm-core')).toEqual({
        unit: 'ot-llm-core',
        lines: ['line 1', 'line 2'],
      });
      expect(await sys.logs(5)).toEqual({ unit: 'opentruffle-core', lines: ['ring 5'] });
      await expect(sys.logs(5, 'sshd')).rejects.toMatchObject({ status: 400 });
      await expect(sys.logs(5, 'ot-gufo')).rejects.toMatchObject({ status: 501 });
    });

    it('starts the reset unit only on an installed system', async () => {
      run.on((cmd) => cmd === 'systemctl', {});
      await expect(service({ systemd: false }).factoryReset(true)).rejects.toMatchObject({ status: 501 });
      await service({ systemd: true }).factoryReset(true);
      expect(run.calls.at(-1)?.args).toEqual(['start', '--no-block', 'opentruffle-reset@keep-models.service']);
    });
  });

  describe('engine profile', () => {
    it('switches in the background and refuses a second switch meanwhile', async () => {
      const sys = service({ systemd: false });
      expect(sys.setProfile('standard').started).toBe(false);
      const r = sys.setProfile('turbo');
      expect(r.started).toBe(true);
      expect(sys.profile()).toBe('turbo');
      expect(() => sys.setProfile('max')).toThrow(SystemError);
      await r.done;
      expect(supervisor.applied).toEqual(['turbo']);
      expect(sys.profile()).toBe('turbo');
      expect(sys.profileError()).toBeNull();
    });

    it('refuses to switch while a Dream owns the engines', async () => {
      const sys = service({ systemd: false });
      for (const status of ['generating', 'training', 'evaluating'] as const) {
        night = status;
        expect(() => sys.setProfile('turbo')).toThrow(expect.objectContaining({ status: 409, code: 'dreaming' }));
      }
      expect(supervisor.applied).toEqual([]);
      expect(sys.profile()).toBe('standard');
      night = 'awaiting_review';
      await sys.setProfile('turbo').done;
      expect(supervisor.applied).toEqual(['turbo']);
    });

    it('refuses to switch while a long-context job runs core with its own launch (§1.4 L4)', async () => {
      const sys = service({ systemd: false });
      longJob = true;
      try {
        expect(() => sys.setProfile('turbo')).toThrow(
          expect.objectContaining({ status: 409, code: 'long_context_job' }),
        );
        expect(supervisor.applied).toEqual([]);
      } finally {
        longJob = false;
      }
      const r = sys.setProfile('turbo');
      expect(sys.profileSwitching()).toBe(true);
      await r.done;
      expect(sys.profileSwitching()).toBe(false);
      expect(supervisor.applied).toEqual(['turbo']);
    });

    it('keeps the profile record on disk', () => {
      expect(readProfileRecord(dataDir)).toBeNull();
      writeProfileRecord(dataDir, 'max');
      expect(readProfileRecord(dataDir)).toBe('max');
      writeFileSync(join(dataDir, 'engines', 'profile'), 'bogus\n');
      expect(readProfileRecord(dataDir)).toBeNull();
    });
  });
});
