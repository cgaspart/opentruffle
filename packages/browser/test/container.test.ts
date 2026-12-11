import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type BrowserDriver, createHttpDriver, vncToken } from '../src/index.js';

// Container tier (§7.1): builds deploy/containers/browser.Containerfile, starts it like the
// ot-browser Quadlet and drives Chromium through the control server, then checks noVNC and a
// headed sign-in session on the X display. Needs podman or docker and the network; opt in with
// OT_CONTAINER_TESTS=1.

const REPO = join(import.meta.dirname, '../../..');
const engine = (['podman', 'docker'] as const).find((b) => spawnSync(b, ['--version']).status === 0);
const enabled = Boolean(process.env.OT_CONTAINER_TESTS) && engine !== undefined;

const HTML = '<title>Container page</title><h1>Hello</h1><label>Name <input name="n"></label><button>Go</button>';

describe.skipIf(!enabled)('browser image (container tier)', () => {
  const image = `localhost/ot-browser-test:${process.pid}`;
  const name = `ot-browser-test-${process.pid}`;
  const token = 'c'.repeat(64);
  let dir: string;
  let control: string;
  let novnc: string;
  let driver: BrowserDriver;
  let pageUrl: string;

  beforeAll(async () => {
    const build = spawnSync(
      engine!,
      ['build', '-q', '-f', 'deploy/containers/browser.Containerfile', '-t', image, '.'],
      {
        cwd: REPO,
        encoding: 'utf8',
      },
    );
    expect(build.status, build.stderr).toBe(0);
    dir = mkdtempSync(join(tmpdir(), 'ot-browser-ct-'));
    chmodSync(dir, 0o777);
    writeFileSync(join(dir, '.control-token'), `${token}\n`, { mode: 0o644 });
    const run = spawnSync(
      engine!,
      [
        'run',
        '-d',
        '--rm',
        '--name',
        name,
        '--publish',
        '127.0.0.1::7305',
        '--publish',
        '127.0.0.1::7306',
        '--volume',
        `${dir}:/profiles`,
        '--tmpfs',
        '/tmp:rw,size=512m,mode=1777',
        '--shm-size',
        '1g',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        image,
      ],
      { encoding: 'utf8' },
    );
    expect(run.status, run.stderr).toBe(0);
    const port = (p: number) => spawnSync(engine!, ['port', name, String(p)], { encoding: 'utf8' }).stdout.trim();
    control = `http://${port(7305).split('\n')[0]}`;
    novnc = `http://${port(7306).split('\n')[0]}`;
    driver = createHttpDriver({ baseUrl: control, token: () => token });
    // The browser opens http(s) pages only and Chromium's policy blocks loopback, so the page is
    // served inside the container and opened at the container's own address.
    const node = (...args: string[]) => {
      const r = spawnSync(engine!, args, { encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout.trim();
    };
    const serve = `require('http').createServer((q, r) => r.setHeader('content-type', 'text/html').end(${JSON.stringify(HTML)})).listen(8099, '0.0.0.0')`;
    node('exec', '-d', name, 'node', '-e', serve);
    const findIp =
      "Object.values(require('os').networkInterfaces()).flat().find((a) => a.family === 'IPv4' && !a.internal).address";
    pageUrl = `http://${node('exec', name, 'node', '-p', findIp)}:8099/`;
    const deadline = Date.now() + 60_000;
    for (;;) {
      try {
        await driver.sessions();
        break;
      } catch (err) {
        if (Date.now() > deadline) throw err;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }, 1_800_000);

  afterAll(() => {
    if (!engine) return;
    spawnSync(engine, ['rm', '-f', name]);
    if (dir) {
      // Under rootless podman the profiles belong to a subordinate uid: only the container's root,
      // not this process, may delete them.
      const empty = ['--entrypoint', 'find', image, '/profiles', '-mindepth', '1', '-delete'];
      spawnSync(engine, ['run', '--rm', '--user', '0', '--volume', `${dir}:/profiles`, ...empty]);
      rmSync(dir, { recursive: true, force: true });
    }
    spawnSync(engine, ['rmi', '-f', image]);
  }, 60_000);

  it('drives Chromium through the control server with a persistent profile', async () => {
    expect(await driver.open('ct', pageUrl)).toMatchObject({ title: 'Container page' });
    const snap = await driver.snapshot('ct');
    expect(snap.text).toContain('Hello');
    const input = Object.entries(snap.refs).find(([, r]) => r.role === 'textbox')![0];
    await driver.type('ct', input, 'Ada');
    const shot = await driver.screenshot('ct');
    expect(shot.png.subarray(0, 4).toString('hex')).toBe('89504e47');
    await driver.close('ct');
    const unauthorised = createHttpDriver({ baseUrl: control, token: () => 'wrong' });
    await expect(unauthorised.sessions()).rejects.toMatchObject({ code: 'unauthorized' });
    expect(spawnSync(engine!, ['exec', name, 'ls', '/profiles/ct'], { encoding: 'utf8' }).status).toBe(0);
  }, 180_000);

  it('serves noVNC and runs sign-in sessions headed on the X display', async () => {
    const page = await fetch(`${novnc}/vnc.html`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('noVNC');
    await driver.login('signin', pageUrl);
    expect(await driver.status('signin')).toMatchObject({ open: true, login: true, title: 'Container page' });
    const windows = spawnSync(engine!, ['exec', name, 'pgrep', '-f', 'chromium.*--headless'], { encoding: 'utf8' });
    const headed = spawnSync(engine!, ['exec', name, 'pgrep', '-c', '-f', 'chromium'], { encoding: 'utf8' });
    expect(Number(headed.stdout.trim())).toBeGreaterThan(0);
    expect(windows.stdout.trim()).toBe('');
    await driver.finishLogin('signin');
    expect(await driver.status('signin')).toMatchObject({ open: false, login: false });
    const health = spawnSync(engine!, ['exec', name, '/usr/local/bin/ot-browser', 'health']);
    expect(health.status).toBe(0);
  }, 180_000);

  it('opens the VNC stream only with the token core derives; x11vnc has no TCP port', async () => {
    const u = new URL(novnc);
    const upgrade = (query: string) =>
      new Promise<string>((resolve) => {
        const sock = connect(Number(u.port), u.hostname);
        let out = '';
        const done = () => {
          sock.destroy();
          resolve(out.split('\r\n')[0] ?? '');
        };
        sock.setTimeout(5000, done);
        sock.on('data', (d) => {
          out += d.toString('latin1');
          if (out.includes('\r\n')) done();
        });
        sock.on('close', done);
        sock.on('error', done);
        sock.write(
          `GET /websockify${query} HTTP/1.1\r\nhost: ${u.host}\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\nsec-websocket-version: 13\r\nsec-websocket-protocol: binary\r\n\r\n`,
        );
      });
    expect(await upgrade('')).not.toContain('101');
    expect(await upgrade('?token=wrong')).not.toContain('101');
    expect(await upgrade(`?token=${vncToken(token)}`)).toContain('101');
    const tcp = spawnSync(
      engine!,
      [
        'exec',
        name,
        'node',
        '-e',
        "require('net').connect(5900,'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))",
      ],
      { encoding: 'utf8' },
    );
    expect(tcp.status).toBe(1);
    const policy = spawnSync(engine!, ['exec', name, 'cat', '/etc/chromium/policies/managed/opentruffle.json'], {
      encoding: 'utf8',
    });
    expect(JSON.parse(policy.stdout).URLBlocklist).toContain('127.0.0.1');
  }, 60_000);
});
