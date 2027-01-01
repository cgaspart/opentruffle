import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate, openDb } from '@opentruffle/db';
import { createFakeClock, createMemoryLogger, createSettings } from '@opentruffle/kernel';
import {
  type DreamRunStatus,
  type DreamStatus,
  type LongContextState,
  OtConfig,
  type SettingsRepo,
  type SqlDb,
  SystemStatus,
} from '@opentruffle/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrationSources } from '../src/core.js';
import {
  airgapMarker,
  REMOTE_REVIVE_MS,
  readProfileRecord,
  type StatFs,
  SystemError,
  SystemService,
  serveRoute,
  writeProfileRecord,
} from '../src/system.js';
import { type FakeRunner, fakeRunner, fakeSupervisor, until } from './helpers.js';
import { createTestPki, hasOpenssl } from './tls.js';

const migrated = () => {
  const d = openDb();
  migrate(d, { sources: migrationSources(), now: () => 0 });
  return d;
};

const serveConfig = (proxy = 'http://127.0.0.1:7300') =>
  JSON.stringify({
    TCP: { '443': { HTTPS: true }, '8443': { TCPForward: '127.0.0.1:8443' } },
    Web: {
      'box.tail1234.ts.net:443': { Handlers: { '/': { Proxy: proxy }, '/other': { Proxy: 'http://127.0.0.1:9090' } } },
    },
  });
const serveStatus = (cmd: string, args: readonly string[]) =>
  cmd === 'tailscale' && args[0] === 'serve' && args[1] === 'status';
const removeRoot = 'serve --https=443 --set-path=/ off';

describe('SystemService', () => {
  let dataDir: string;
  let run: FakeRunner;
  let settings: SettingsRepo;
  let supervisor: ReturnType<typeof fakeSupervisor>;
  let connects: string[];
  let night: DreamRunStatus | null;
  let db: SqlDb;
  let clock: ReturnType<typeof createFakeClock>;

  let longJob = false;
  const service = (o: {
    systemd: boolean;
    statusFile?: string;
    recentLogs?: (n: number) => string[];
    statfs?: StatFs;
    longContext?: () => LongContextState | null;
  }) => {
    clock = createFakeClock();
    db = openDb();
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
      ...(o.statfs ? { statfs: o.statfs } : {}),
      ...(o.longContext ? { longContext: o.longContext } : {}),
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
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  describe('air-gap', () => {
    it('writes the marker, starts the unit, takes Tailscale down and verifies with nft counters', async () => {
      const statusFile = join(dataDir, 'status.json');
      writeFileSync(statusFile, JSON.stringify({ loaded: true, packets: 12, bytes: 3400 }));
      run.on((cmd) => cmd === 'systemctl', {});
      run.on((cmd) => cmd === 'tailscale', {});
      run.on(serveStatus, { stdout: serveConfig() });
      const sys = service({ systemd: true, statusFile });
      settings.set('remote', { enabled: true, login_server: null });

      const v = await sys.setAirgap(true);
      expect(existsSync(airgapMarker(dataDir))).toBe(true);
      expect(settings.get('airgap')).toBe(true);
      expect(settings.get('remote').enabled).toBe(false);
      expect(run.calls.map((c) => [c.cmd, ...c.args].join(' '))).toEqual([
        'systemctl start opentruffle-airgap.service',
        'tailscale serve status --json',
        `tailscale ${removeRoot}`,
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
      settings.set('remote', { enabled: true, login_server: null });
      await sys.setAirgap(true, { syncOnly: true });
      expect(settings.get('remote').enabled).toBe(false);
      expect(run.calls.some((c) => c.cmd === 'tailscale')).toBe(false);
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
      expect((await sys.setRemote(false)).on).toBe(false);
    });

    it('explains how to grant permission when a stopped node denies tailscale up', async () => {
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'status', { stdout: status('Stopped') });
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'up', { code: 1, stderr: 'Access denied' });
      const sys = service({ systemd: false });
      await expect(sys.setRemote(true)).rejects.toThrow('./install.sh tailscale');
      expect(settings.get('remote').enabled).toBe(false);
    });

    it('keeps the switch on if a manually configured route cannot be removed', async () => {
      run.on(serveStatus, { stdout: serveConfig() });
      run.on((cmd, args) => cmd === 'tailscale' && args.at(-1) === 'off', { code: 1, stderr: 'Access denied' });
      const sys = service({ systemd: false });
      settings.set('remote', { enabled: true, login_server: null });
      await expect(sys.setRemote(false)).rejects.toThrow('./install.sh tailscale');
      expect(settings.get('remote').enabled).toBe(true);
    });

    it('serves over HTTPS and removes only its own root path when switched off', async () => {
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'status', { stdout: status('Running') });
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'serve', { stdout: '{}' });
      const sys = service({ systemd: true });
      const on = await sys.setRemote(true);
      expect(on).toMatchObject({ on: true, tailscale: 'running', url: 'https://box.tail1234.ts.net' });
      expect(run.calls.map((c) => [c.cmd, ...c.args].join(' '))).toContain(
        'tailscale serve --bg --https=443 http://127.0.0.1:7300',
      );
      run.on(serveStatus, { stdout: serveConfig() });
      const off = await sys.setRemote(false);
      expect(off.on).toBe(false);
      const commands = run.calls.map((c) => c.args.join(' '));
      expect(commands).toContain(removeRoot);
      expect(commands).not.toContain('serve reset');
    });

    it.each([
      serveConfig('http://127.0.0.1:9999'),
      JSON.stringify({ TCP: { '443': { TCPForward: '127.0.0.1:9000' } } }),
      JSON.stringify({ AllowFunnel: { 'box.tail1234.ts.net:443': true } }),
    ])('leaves a conflicting Serve or Funnel configuration alone on both transitions (%s)', async (stdout) => {
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'status', { stdout: status('Running') });
      run.on(serveStatus, { stdout });
      const sys = service({ systemd: false });
      await expect(sys.setRemote(true)).rejects.toThrow('443');
      expect(settings.get('remote').enabled).toBe(false);
      expect((await sys.setRemote(false)).on).toBe(false);
      expect(run.calls.filter((c) => c.args[0] === 'serve').every((c) => c.args[1] === 'status')).toBe(true);
    });

    it.each([{ code: 1, stderr: 'daemon unavailable' }, { stdout: 'broken' }, { stdout: '' }])(
      'does not rewrite an unreadable configuration or report a successful shutdown (%j)',
      async (result) => {
        run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'status', { stdout: status('Running') });
        run.on(serveStatus, result);
        const sys = service({ systemd: false });
        await expect(sys.setRemote(true)).rejects.toMatchObject({ code: 'tailscale_failed' });
        settings.set('remote', { enabled: true, login_server: null });
        await expect(sys.setRemote(false)).rejects.toMatchObject({ code: 'tailscale_failed' });
        expect(settings.get('remote').enabled).toBe(true);
        expect(run.calls.filter((c) => c.args[0] === 'serve').every((c) => c.args[1] === 'status')).toBe(true);
      },
    );

    it('can add its root beside another port and a non-root path', async () => {
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'status', { stdout: status('Running') });
      run.on(serveStatus, {
        stdout: JSON.stringify({
          TCP: { '8443': { TCPForward: '127.0.0.1:8443' }, '443': { HTTPS: true } },
          Web: { 'box.tail1234.ts.net:443': { Handlers: { '/other': { Text: 'ok' } } } },
        }),
      });
      run.on((cmd, args) => cmd === 'tailscale' && args[1] === '--bg', {});
      const sys = service({ systemd: false });
      expect((await sys.setRemote(true)).url).toBe('https://box.tail1234.ts.net');
      expect(run.calls.filter((c) => c.args[1] === '--bg')).toHaveLength(1);
    });

    it('returns the login URL while the node needs to sign in', async () => {
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'status', { stdout: status('NeedsLogin') });
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'up', {
        stdout: JSON.stringify({ AuthURL: 'https://login.tailscale.com/a/abc' }),
      });
      const sys = service({ systemd: true });
      const r = await sys.setRemote(true, 'https://hs.example');
      // `on` is the switch (Settings keeps showing the sign-in step and polls); no address yet.
      expect(r).toMatchObject({
        on: true,
        tailscale: 'needs_login',
        url: null,
        login_url: 'https://login.tailscale.com/a/abc',
      });
      expect(run.calls.find((c) => c.args[0] === 'up')?.args).toContain('--login-server=https://hs.example');
      expect(settings.get('remote')).toEqual({ enabled: true, login_server: 'https://hs.example' });
      expect(run.calls.some((c) => c.args[0] === 'serve')).toBe(false);
    });

    it('serves the box once a sign-in that finished elsewhere brings the node up', async () => {
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'status', { stdout: status('NeedsLogin') });
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'up', {
        stdout: JSON.stringify({ AuthURL: 'https://login.tailscale.com/a/abc' }),
      });
      const sys = service({ systemd: true });
      await sys.setRemote(true);
      expect((await sys.remoteStatus()).url).toBeNull();
      expect((await sys.status()).remote).toEqual({ on: true, url: null });

      // The owner signs in on their phone: the node is up, but nothing serves :443 yet.
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'status', { stdout: status('Running') });
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'serve' && args[1] === 'status', { stdout: '{}' });
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'serve' && args[1] === '--bg', {});
      run.calls.length = 0;
      const ready = await sys.remoteStatus();
      expect(ready).toMatchObject({
        on: true,
        tailscale: 'running',
        url: 'https://box.tail1234.ts.net',
        login_url: null,
      });
      expect(run.calls.map((c) => [c.cmd, ...c.args].join(' '))).toEqual([
        'tailscale status --json',
        'tailscale serve status --json',
        'tailscale serve --bg --https=443 http://127.0.0.1:7300',
      ]);
      expect((await sys.status()).remote).toEqual({ on: true, url: 'https://box.tail1234.ts.net' });

      // Served: later polls only read the status.
      run.calls.length = 0;
      await sys.remoteStatus();
      expect(run.calls.map((c) => c.args.join(' '))).toEqual(['status --json']);
    });

    it('leaves a serve config that is already right alone (e.g. after a core restart)', async () => {
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'status', { stdout: status('Running') });
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'serve' && args[1] === 'status', {
        stdout: JSON.stringify({
          TCP: { '443': { HTTPS: true } },
          Web: { 'box.tail1234.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:7300' } } } },
        }),
      });
      const sys = service({ systemd: true });
      settings.set('remote', { enabled: true, login_server: null });
      expect(await sys.reconcileRemote()).toBe(true);
      expect(run.calls.some((c) => c.args[0] === 'serve' && c.args[1] === '--bg')).toBe(false);
    });

    it('reconciles at start and on an interval until the address is served', async () => {
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'status', { stdout: status('NeedsLogin') });
      const sys = service({ systemd: true });
      expect(await sys.reconcileRemote()).toBe(false);
      expect(run.calls).toEqual([]);

      settings.set('remote', { enabled: true, login_server: null });
      sys.watchRemote(20);
      try {
        await until(() => run.calls.length > 0);
        expect(run.calls.some((c) => c.args[0] === 'serve')).toBe(false);
        run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'status', { stdout: status('Running') });
        run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'serve', { stdout: '{}' });
        await until(() => run.calls.some((c) => c.args[0] === 'serve' && c.args[1] === '--bg'));
        const n = run.calls.length;
        await new Promise((r) => setTimeout(r, 80));
        // Served: the watcher stops asking.
        expect(run.calls.length).toBe(n);
      } finally {
        sys.unwatchRemote();
      }
    });

    it('reports a serve failure as no address, and undoes the switch when turning on fails', async () => {
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'status', { stdout: status('Running') });
      run.on(serveStatus, { stdout: 'null' });
      run.on((cmd, args) => cmd === 'tailscale' && args[1] === '--bg', {
        code: 1,
        stderr: "Use 'sudo tailscale serve ...'. To not require root, use 'sudo tailscale set --operator=$USER' once.",
      });
      const sys = service({ systemd: true });
      await expect(sys.setRemote(true)).rejects.toMatchObject({
        status: 502,
        code: 'tailscale_failed',
        message: expect.stringContaining('./install.sh tailscale'),
      });
      expect(settings.get('remote').enabled).toBe(false);

      settings.set('remote', { enabled: true, login_server: null });
      expect(await sys.remoteStatus()).toMatchObject({ on: true, tailscale: 'running', url: null });
    });

    it('brings a stopped node back up while the switch is on, at most once per interval', async () => {
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'status', { stdout: status('Stopped') });
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'up', { stdout: '{}' });
      const sys = service({ systemd: true });
      // Off: a stopped node is left alone.
      expect(await sys.remoteStatus()).toMatchObject({ on: false, tailscale: 'stopped' });
      expect(run.calls.some((c) => c.args[0] === 'up')).toBe(false);

      settings.set('remote', { enabled: true, login_server: 'https://hs.example' });
      expect(await sys.remoteStatus()).toMatchObject({ on: true, tailscale: 'stopped', url: null });
      await until(() => run.calls.some((c) => c.args[0] === 'up'));
      expect(run.calls.find((c) => c.args[0] === 'up')?.args).toEqual([
        'up',
        '--json',
        '--timeout=20s',
        '--login-server=https://hs.example',
      ]);
      const ups = () => run.calls.filter((c) => c.args[0] === 'up').length;
      await new Promise((r) => setTimeout(r, 0));
      await sys.remoteStatus();
      await sys.reconcileRemote();
      await new Promise((r) => setTimeout(r, 0));
      expect(ups()).toBe(1);
      clock.advance(REMOTE_REVIVE_MS);
      await sys.remoteStatus();
      await until(() => ups() === 2);

      // The node is back: it is served, and no more `up`.
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'status', { stdout: status('Running') });
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'serve', { stdout: '{}' });
      clock.advance(REMOTE_REVIVE_MS);
      expect(await sys.remoteStatus()).toMatchObject({ tailscale: 'running', url: 'https://box.tail1234.ts.net' });
      expect(ups()).toBe(2);
    });

    it('gets a fresh sign-in link when the node needs a sign-in and has none (expired key)', async () => {
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'status', { stdout: status('NeedsLogin') });
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'up', {
        stdout: JSON.stringify({ AuthURL: 'https://login.tailscale.com/a/again' }),
      });
      const sys = service({ systemd: true });
      settings.set('remote', { enabled: true, login_server: null });
      expect(await sys.remoteStatus()).toMatchObject({ on: true, tailscale: 'needs_login', login_url: null });
      await until(async () => (await sys.remoteStatus()).login_url === 'https://login.tailscale.com/a/again');
      expect(run.calls.filter((c) => c.args[0] === 'up')).toHaveLength(1);
      // Turning it off forgets the link.
      run.on((cmd, args) => cmd === 'tailscale' && args[0] === 'serve', { stdout: '{}' });
      expect(await sys.setRemote(false)).toMatchObject({ on: false, login_url: null });
    });

    it('does not leave the box served when the switch goes off while `tailscale serve` runs', async () => {
      const base = run;
      let release!: () => void;
      const hold = new Promise<void>((r) => {
        release = r;
      });
      run = Object.assign(
        (async (cmd, args, o) => {
          if (cmd === 'tailscale' && args[0] === 'serve' && args[1] === '--bg') {
            base.calls.push({ cmd, args: [...args] });
            await hold;
            return { code: 0, stdout: '', stderr: '' };
          }
          return base(cmd, args, o);
        }) as FakeRunner,
        { calls: base.calls, on: base.on },
      );
      base.on((cmd, args) => cmd === 'tailscale' && args[0] === 'status', { stdout: status('Running') });
      base.on((cmd, args) => cmd === 'tailscale' && args[0] === 'serve', { stdout: '{}' });
      const sys = service({ systemd: true });
      settings.set('remote', { enabled: true, login_server: null });
      const polling = sys.remoteStatus();
      await until(() => base.calls.some((c) => c.args[1] === '--bg'));
      const off = sys.setRemote(false);
      await new Promise((r) => setTimeout(r, 10));
      // Removal waits for the serve in flight.
      expect(base.calls.some((c) => c.args.join(' ') === removeRoot)).toBe(false);
      base.on(serveStatus, { stdout: serveConfig() });
      release();
      expect((await polling).url).toBeNull();
      expect(await off).toMatchObject({ on: false, url: null });
      const lines = base.calls.map((c) => c.args.join(' '));
      expect(lines).not.toContain('serve reset');
      expect(lines.lastIndexOf(removeRoot)).toBeGreaterThan(
        lines.indexOf('serve --bg --https=443 http://127.0.0.1:7300'),
      );
      expect((await sys.status()).remote).toEqual({ on: false, url: null });
    });

    it('discards a serve that starts after the switch went off', async () => {
      const base = run;
      base.on((cmd, args) => cmd === 'tailscale' && args[0] === 'status', { stdout: status('Running') });
      base.on((cmd, args) => cmd === 'tailscale' && args[0] === 'serve', { stdout: '{}' });
      // The first status read is slow; the owner turns remote access off meanwhile.
      let release!: () => void;
      const hold = new Promise<void>((r) => {
        release = r;
      });
      let held = false;
      run = Object.assign(
        (async (cmd, args, o) => {
          const r = await base(cmd, args, o);
          if (!held && cmd === 'tailscale' && args[0] === 'status') {
            held = true;
            await hold;
          }
          return r;
        }) as FakeRunner,
        { calls: base.calls, on: base.on },
      );
      const sys = service({ systemd: true });
      settings.set('remote', { enabled: true, login_server: null });
      const polling = sys.remoteStatus();
      await until(() => held);
      await sys.setRemote(false);
      release();
      expect((await polling).url).toBeNull();
      expect(base.calls.some((c) => c.args[1] === '--bg')).toBe(false);
    });

    it.skipIf(!hasOpenssl)('reports the LAN address and the CA fingerprint', async () => {
      const sys = new SystemService({
        db: openDb(),
        config: OtConfig.parse({
          data_dir: dataDir,
          lan: {
            enabled: true,
            hostname: 'opentruffle.local',
            port: 7443,
            cert_file: join(dataDir, 'tls', 'server.crt'),
          },
        }),
        settings: createSettings({ db: migrated(), clock: createFakeClock() }),
        clock: createFakeClock(),
        log: createMemoryLogger('error').log,
        run,
        supervisor,
        dream: () => undefined,
        version: '1.2.3',
        startedAt: 0,
        systemd: false,
      });
      expect(sys.lanCaPath()).toBe(join(dataDir, 'tls', 'ca.crt'));
      expect(await sys.remoteStatus()).toMatchObject({
        lan_url: 'https://opentruffle.local:7443',
        lan_ca_sha256: null,
      });
      const pki = createTestPki(join(dataDir, 'tls'));
      expect((await sys.remoteStatus()).lan_ca_sha256).toBe(pki.caSha256);
      expect(pki.caSha256).toMatch(/^[0-9a-f]{64}$/);
    });

    it('refuses remote access in air-gap mode', async () => {
      const sys = service({ systemd: false });
      await sys.setAirgap(true);
      await expect(sys.setRemote(true)).rejects.toMatchObject({ code: 'airgap_on' });
    });
  });

  describe('logs and reset', () => {
    it('reads the desktop server journal and uses the ring if the journal is empty', async () => {
      vi.stubEnv('OT_UPDATE_UNIT', 'user:opentruffle-local-update.service');
      const desktop = (cmd: string, args: readonly string[]) =>
        cmd === 'journalctl' && args.includes('opentruffle-local.service');
      const sys = service({ systemd: true, recentLogs: () => ['ring'] });
      run.on(desktop, { stdout: 'switched to turbo\n' });
      expect((await sys.logs(5)).lines).toEqual(['switched to turbo']);
      run.on(desktop, { stdout: '-- No entries --\n' });
      expect((await sys.logs(5)).lines).toEqual(['ring']);
    });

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
    it('reports the pending target, then the active profile and failure until another switch succeeds', async () => {
      const sys = service({ systemd: true });
      const apply = supervisor.applyProfile;
      let reject!: (e: Error) => void;
      supervisor.applyProfile = () =>
        new Promise<void>((_, fail) => {
          reject = fail;
        });
      const request = sys.setProfile('turbo');
      expect(SystemStatus.parse(await sys.status())).toMatchObject({ profile: 'standard', switching_to: 'turbo' });
      reject(new Error('Missing ot-gufo.service'));
      await expect(request.done).rejects.toThrow('Missing ot-gufo.service');
      const result = SystemStatus.parse(await sys.status());
      expect(result).toMatchObject({ profile: 'standard', profile_error: 'Missing ot-gufo.service' });
      expect(result.switching_to).toBeUndefined();
      supervisor.applyProfile = apply;
      await sys.setProfile('turbo').done;
      expect((await sys.status()).profile_error).toBeUndefined();
    });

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

  describe('status: task-completion latency (O9)', () => {
    const addRun = (id: string, trigger: string, status: string, startedAt: number | null, ms: number | null) =>
      db
        .prepare('INSERT INTO runs(id, thread_id, trigger, status, started_at, ended_at) VALUES (?, 0, ?, ?, ?, ?)')
        .run(id, trigger, status, startedAt, startedAt !== null && ms !== null ? startedAt + ms : null);

    it('reports p50/p90/p99 and n per run trigger over the finished runs of the last 7 days', async () => {
      const sys = service({ systemd: false });
      const now = clock.now();
      // 10 user runs: 1..10 s.
      for (let i = 1; i <= 10; i++) addRun(`u${i}`, 'user', 'ok', now - 3_600_000, i * 1000);
      // One schedule run.
      addRun('s1', 'schedule', 'ok', now - 86_400_000, 42_000);
      // Ignored: failed, still running, older than a week.
      addRun('e1', 'user', 'error', now - 1000, 999_000);
      addRun('r1', 'user', 'running', now - 1000, null);
      addRun('old', 'api', 'ok', now - 8 * 86_400_000, 5000);
      const { latency } = await sys.status();
      expect(latency).toEqual({
        user: { p50_ms: 5000, p90_ms: 9000, p99_ms: 10_000, n: 10 },
        schedule: { p50_ms: 42_000, p90_ms: 42_000, p99_ms: 42_000, n: 1 },
      });
    });

    it('is empty before any run finished', async () => {
      expect((await service({ systemd: false }).status()).latency).toEqual({});
    });
  });

  describe('long-context mode in the status', () => {
    const engine: LongContextState = {
      available: true,
      reason: null,
      active: false,
      max_tokens: 1_048_576,
      slot_tokens: 131_072,
    };

    it('reports what the long-context mode can do', async () => {
      const status = await service({ systemd: false, longContext: () => engine }).status();
      expect(SystemStatus.parse(status).long_context).toEqual(engine);
    });

    it('leaves the field out when the agent reports nothing or fails', async () => {
      expect(await service({ systemd: false }).status()).not.toHaveProperty('long_context');
      expect(await service({ systemd: false, longContext: () => null }).status()).not.toHaveProperty('long_context');
      const failing = service({
        systemd: false,
        longContext: () => {
          throw new Error('agent not started');
        },
      });
      expect(await failing.status()).not.toHaveProperty('long_context');
    });
  });

  describe('storage (device health)', () => {
    const GIB = 1024 ** 3;
    const fs =
      (totalGiB: number, freeGiB: number): StatFs =>
      () => ({
        blocks: (totalGiB * GIB) / 4096,
        bavail: BigInt((freeGiB * GIB) / 4096),
        bsize: 4096,
      });

    it('reports free space under the data directory with a level', () => {
      expect(service({ systemd: false, statfs: fs(2000, 1500) }).storage()).toEqual({
        path: dataDir,
        total_bytes: 2000 * GIB,
        free_bytes: 1500 * GIB,
        used_bytes: 500 * GIB,
        level: 'ok',
      });
      expect(service({ systemd: false, statfs: fs(2000, 40) }).storage().level).toBe('low');
      expect(service({ systemd: false, statfs: fs(2000, 4) }).storage().level).toBe('critical');
    });

    it('reads the real disk by default, and reports an unreadable one', () => {
      const real = service({ systemd: false }).storage();
      expect(real.total_bytes).toBeGreaterThan(0);
      expect(real.free_bytes).toBeLessThanOrEqual(real.total_bytes);
      const broken = service({
        systemd: false,
        statfs: () => {
          throw new Error('ENOENT');
        },
      });
      expect(() => broken.storage()).toThrow(SystemError);
    });
  });
});

describe('serveRoute', () => {
  const target = 'http://127.0.0.1:7300';

  it('recognizes the root proxy with or without a trailing slash', () => {
    expect(serveRoute(serveConfig(), target)?.ours).toBe(true);
    expect(serveRoute(serveConfig(`${target}/`), target)?.ours).toBe(true);
  });

  it('ignores another port, recognizes empty state, and rejects broken output', () => {
    expect(serveRoute(serveConfig().replace(':443', ':8443'), target)?.ours).toBe(false);
    for (const json of ['{}', 'null']) expect(serveRoute(json, target)?.available).toBe(true);
    for (const json of ['', 'No serve config', '[]', '{"Web":false}']) expect(serveRoute(json, target)).toBeNull();
  });
});
