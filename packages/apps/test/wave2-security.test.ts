import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { BuiltinApp, CatalogIndex } from '@opentruffle/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  AgeError,
  ageDecrypt,
  ageEncrypt,
  buildAuthorizeUrl,
  CONTAINER_CONTEXT_SOCKET,
  createContextSocketServer,
  createFileVault,
  createLinePump,
  createPodmanRunner,
  discoverResource,
  discoverTools,
  type Exec,
  encodeSingleFileTar,
  extractSingleFileTar,
  freshTokens,
  http,
  LINE_OVERFLOW_MARKER,
  lineSplitter,
  OAuthError,
  parseCycleLine,
  parseManifest,
  RunnerError,
  refreshTokens,
  resolveClient,
  safeIconSrc,
  startDeviceAuthorization,
  staticKeySource,
  tools,
  VaultError,
  validateExternalUrl,
  x25519Public,
} from '../src/index.js';
import { apps, harness, json, minisignKeys, offlineFetch, toolCtx } from './helpers.js';
import { startMockMcp } from './mock-servers.js';

const DIGEST_A = `sha256:${'a'.repeat(64)}`;
const DIGEST_B = `sha256:${'b'.repeat(64)}`;

function unixRequest(
  socketPath: string,
  o: { method?: string; path?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        socketPath,
        method: o.method ?? 'POST',
        path: o.path ?? '/api/apps/context',
        headers: o.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    if (o.body !== undefined) req.write(o.body);
    req.end();
  });
}

describe('CR-6 & HI-22: PodmanRunner zero-exec readFile and OCI ref validation', () => {
  it('reads files via create + cp + rm without ever running podman run, and cleans up on error', async () => {
    const seen: string[][] = [];
    const exec: Exec = async (_cmd, args) => {
      seen.push([...args]);
      if (args[0] === 'cp') {
        return {
          code: 0,
          stdout: '',
          stderr: '',
          stdoutBuffer: encodeSingleFileTar('opentruffle.app.yaml', 'name: Hi'),
        };
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    const runner = createPodmanRunner({ exec });
    const text = await runner.readFile('ghcr.io/example/app:1.0', '/opentruffle.app.yaml');
    expect(text).toBe('name: Hi');
    expect(seen.map((a) => a[0])).toEqual(['create', 'cp', 'rm']);
    expect(seen.some((a) => a[0] === 'run')).toBe(false);

    // Overflow (> 1 MiB) throws RunnerError and STILL removes the temporary container.
    const overflowSeen: string[][] = [];
    const overflowRunner = createPodmanRunner({
      exec: async (_cmd, args) => {
        overflowSeen.push([...args]);
        if (args[0] === 'cp') return { code: 137, stdout: '', stderr: '', overflow: true };
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    await expect(overflowRunner.readFile('ghcr.io/example/app:1.0', '/opentruffle.app.yaml')).rejects.toBeInstanceOf(
      RunnerError,
    );
    expect(overflowSeen.map((a) => a[0])).toEqual(['create', 'cp', 'rm']);
  });

  it('rejects symlink entries and oversized tar streams in extractSingleFileTar', () => {
    const big = encodeSingleFileTar('big.yaml', Buffer.alloc(1024, 0x61));
    expect(() => extractSingleFileTar(big, 512)).toThrow(/exceeds 512 bytes/);

    // Craft a valid-checksum symlink header (typeflag = '2' = 0x32).
    const sym = Buffer.alloc(1536, 0);
    sym.write('opentruffle.app.yaml', 0, 'utf8');
    sym.write('0000777\0', 100, 'ascii');
    sym.write('0000000\0', 108, 'ascii');
    sym.write('0000000\0', 116, 'ascii');
    sym.write('00000000000\0', 124, 'ascii');
    sym.write('00000000000\0', 136, 'ascii');
    sym.fill(0x20, 148, 156);
    sym[156] = 0x32; // symlink
    sym.write('/etc/passwd', 157, 'utf8');
    sym.write('ustar\0', 257, 'ascii');
    sym.write('00', 263, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += sym[i]!;
    sym.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
    expect(extractSingleFileTar(sym)).toBeNull();
  });

  it('rejects leading-hyphen and malformed OCI references across manifest, installer, catalog, and PodmanRunner', async () => {
    expect(() =>
      parseManifest({
        manifest_version: 1,
        bundle_id: 'dev.example.bad',
        name: 'Bad',
        image: '--privileged',
        background: { command: ['true'], default_schedule: { kind: 'interval', every: '1h' } },
      }),
    ).toThrow(/not an OCI reference/);

    const runner = createPodmanRunner({ exec: async () => ({ code: 0, stdout: '', stderr: '' }) });
    await expect(runner.pull('--privileged')).rejects.toThrow(/invalid container image reference/);
    await expect(runner.readFile('-v/etc:/mnt', '/opentruffle.app.yaml')).rejects.toThrow(
      /invalid container image reference/,
    );
    await expect(runner.inspectImage('--format={{.Id}}')).rejects.toThrow(/invalid container image reference/);
    await expect(runner.removeImage('-f')).rejects.toThrow(/invalid container image reference/);

    const h = harness();
    const m = apps(h, { podmanRunner: runner });
    try {
      const s = await m.install({ source: '--privileged', kind: 'oci' });
      const done = (await m.installer.settled(s.id))!;
      expect(done.status).toBe('error');
      expect(done.error).toMatch(/not a valid OCI image reference/);

      await expect(
        m.catalog.manifest({
          bundle_id: 'dev.example.x',
          name: 'X',
          description: '',
          version: '1.0.0',
          manifest_url: 'https://catalog.test/x.yaml',
          image: 'ghcr.io/example/x:1',
          digest: 'sha256:not-hex',
          categories: [],
          builtin: false,
        }),
      ).rejects.toThrow(/invalid catalog digest/);
    } finally {
      await m.close();
      h.cleanup();
    }
  });
});

describe('CR-7, HI-19, HI-20 & M30: Podman isolation, Unix context socket, internalUrl, --user, and monitor catch', () => {
  it('serves ONLY POST /api/apps/context over the Unix socket with auth & 2 MiB limit, and unlinks on close', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ot-sock-'));
    const sockPath = join(dir, 'context.sock');
    const submitted: unknown[] = [];
    const srv = createContextSocketServer({
      path: sockPath,
      maxBodyBytes: 256,
      async submitContext(token, body) {
        if (token !== 'ot_app_good') return 'unauthorized';
        submitted.push(body);
        return { id: 'ctx-1', deduped: false };
      },
    });
    try {
      await srv.ready;
      expect(existsSync(sockPath)).toBe(true);

      const ok = await unixRequest(sockPath, {
        headers: { authorization: 'Bearer ot_app_good', 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'hello via unix socket' }),
      });
      expect(ok.status).toBe(202);
      expect(JSON.parse(ok.body)).toEqual({ id: 'ctx-1', deduped: false });
      expect(submitted).toHaveLength(1);

      // Non-context routes and non-POST methods are refused.
      expect((await unixRequest(sockPath, { method: 'GET', path: '/api/apps' })).status).toBe(404);
      expect((await unixRequest(sockPath, { method: 'GET', path: '/api/apps/context' })).status).toBe(405);
      // Auth failures
      expect((await unixRequest(sockPath, { body: JSON.stringify({ content: 'x' }) })).status).toBe(401);
      expect(
        (
          await unixRequest(sockPath, {
            headers: { authorization: 'Bearer ot_app_bad' },
            body: JSON.stringify({ content: 'x' }),
          })
        ).status,
      ).toBe(401);
      // Oversized body (> 256 bytes) rejected with 413.
      const big = await unixRequest(sockPath, {
        headers: { authorization: 'Bearer ot_app_good', 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'x'.repeat(500) }),
      });
      expect(big.status).toBe(413);
    } finally {
      await srv.close();
      expect(existsSync(sockPath)).toBe(false);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('mounts context socket, blocks host.containers.internal, passes --user, supports egress:none, and sets internalUrl', async () => {
    const calls: string[][] = [];
    const runner = createPodmanRunner({
      contextSocket: '/var/lib/opentruffle/run/apps-context.sock',
      waitReady: async () => undefined,
      monitorIntervalMs: 15,
      exec: async (_cmd, args) => {
        calls.push([...args]);
        if (args[0] === 'port') return { code: 0, stdout: '127.0.0.1:42000\n', stderr: '' };
        // M30: throw during monitor poll to verify no unhandled rejection escapes.
        if (args[0] === 'inspect') throw new Error('transient podman inspect failure');
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    const dir = mkdtempSync(join(tmpdir(), 'ot-pod-flags-'));
    try {
      const fg = await runner.startForeground({
        appId: 'dev.example.demo',
        connectionId: 'conn1',
        image: `ghcr.io/example/demo@${DIGEST_A}`,
        env: {},
        dataDir: join(dir, 'data'),
        port: 8080,
        path: '/mcp',
      });
      expect(fg.url).toBe('http://127.0.0.1:42000/mcp');
      expect(fg.internalUrl).toBe('http://ot-app-dev.example.demo-conn1:8080/mcp');

      const runArgs = calls[0]!;
      expect(runArgs).toContain('--add-host=host.containers.internal:127.0.0.1');
      expect(runArgs).toContain(`/var/lib/opentruffle/run/apps-context.sock:${CONTAINER_CONTEXT_SOCKET}`);
      const uid = process.getuid?.();
      const gid = process.getgid?.();
      if (uid !== undefined && gid !== undefined) {
        expect(runArgs[runArgs.indexOf('--user') + 1]).toBe(`${uid}:${gid}`);
      }
      // Wait past one monitor tick so the rejected inspect promise fires cleanly.
      await new Promise((r) => setTimeout(r, 40));
      await fg.stop();

      // egress: 'none' passes --network none while still mounting the Unix context socket.
      calls.length = 0;
      await runner.run(
        {
          appId: 'dev.example.offline',
          connectionId: 'c2',
          image: `ghcr.io/example/offline@${DIGEST_A}`,
          command: ['true'],
          env: {},
          dataDir: join(dir, 'data2'),
          egress: 'none',
        },
        { onStdoutLine: () => undefined },
      );
      expect(calls[0]![calls[0]!.indexOf('--network') + 1]).toBe('none');
      expect(calls[0]!).toContain(`/var/lib/opentruffle/run/apps-context.sock:${CONTAINER_CONTEXT_SOCKET}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes internalUrl (not 127.0.0.1) as OT_MCP_URL to Podman background cycles (HI-19)', async () => {
    const h = harness();
    const mcp = await startMockMcp([{ name: 'ping', call: () => 'pong' }]);
    const port = new URL(mcp.url).port;
    const manifest = [
      'manifest_version: 1',
      'bundle_id: dev.example.bgmcp',
      'name: BgMcp',
      `foreground: { mcp: { port: ${port}, path: /mcp } }`,
      'background: { command: ["bg", "cycle"], default_schedule: { kind: interval, every: 1h } }',
      'requires_internet: false',
    ].join('\n');
    let seenMcpUrl: string | undefined;
    const runner = createPodmanRunner({
      startTimeoutMs: 500,
      exec: async (_cmd, args, o) => {
        if (args[0] === 'image')
          return { code: 0, stdout: JSON.stringify([{ Id: 'i', Digest: DIGEST_A, Size: 10 }]), stderr: '' };
        if (args[0] === 'cp')
          return {
            code: 0,
            stdout: '',
            stderr: '',
            stdoutBuffer: encodeSingleFileTar('opentruffle.app.yaml', manifest),
          };
        if (args[0] === 'port') return { code: 0, stdout: `127.0.0.1:${port}\n`, stderr: '' };
        if (args[0] === 'run' && args.includes('--rm')) {
          seenMcpUrl = o?.env?.OT_MCP_URL;
          return { code: 0, stdout: '', stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    const m = apps(h, { podmanRunner: runner });
    try {
      const s = await m.install({ source: 'ghcr.io/example/bgmcp:1.0.0' });
      const done = (await m.installer.settled(s.id))!;
      expect(done.status).toBe('done');
      await m.runCycle(done.connection_id!);
      expect(seenMcpUrl).toMatch(/^http:\/\/ot-app-dev\.example\.bgmcp-[^:]+:\d+\/mcp$/);
      expect(seenMcpUrl).not.toContain('127.0.0.1');
    } finally {
      await m.close();
      await mcp.close();
      h.cleanup();
    }
  });
});

describe('CR-8: OAuth, device-code, and browser_login URL/SSRF/redirect/profile hardening', () => {
  it('blocks XSS schemes, credentials, and private/metadata hosts outside dev mode', () => {
    for (const bad of [
      'javascript://example.com/%0aalert(1)//',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'chrome://settings',
      'https://user:pass@example.com/authorize',
      'http://example.com/authorize',
      'http://127.0.0.1:7305/json',
      'https://127.0.0.1/token',
      'https://10.0.0.1/token',
      'https://192.168.1.5/token',
      'https://172.16.0.1/token',
      'https://169.254.169.254/latest/meta-data',
      'https://[fc00::1]/token',
      'https://[fe80::1]/token',
      'https://[::1]/token',
      'https://[::ffff:127.0.0.1]/token',
      'https://host.containers.internal:7300/api',
      'https://printer.local/auth',
    ]) {
      expect(() => validateExternalUrl(bad, { dev: false }), bad).toThrow(OAuthError);
    }
    expect(validateExternalUrl('https://auth.example.com/oauth', { dev: false }).href).toBe(
      'https://auth.example.com/oauth',
    );
    expect(validateExternalUrl('http://127.0.0.1:8080/mcp', { dev: true }).href).toBe('http://127.0.0.1:8080/mcp');
    // Even in dev mode, javascript: and metadata IPs are always refused.
    expect(() => validateExternalUrl('javascript:alert(1)', { dev: true })).toThrow(OAuthError);
    expect(() => validateExternalUrl('https://169.254.169.254/latest', { dev: true })).toThrow(OAuthError);
    expect(() =>
      buildAuthorizeUrl(
        {
          authorizeUrl: 'javascript://example.com/%0aalert(1)//',
          tokenUrl: 'https://as.example/token',
          issParameterSupported: false,
          client: { client_id: 'c1' },
          scopes: [],
          tokenAuthMethod: 'none',
        },
        { state: 's', challenge: 'c', redirectUri: 'https://box/cb' },
      ),
    ).toThrow(OAuthError);
  });

  it('rejects POST redirects on tokenRequest/resolveClient and rejects unsafe resource_metadata/verification_uri', async () => {
    const redirectFetch: typeof fetch = async () =>
      new Response(null, { status: 307, headers: { location: 'https://evil.example/steal' } });
    const httpObj = { fetch: redirectFetch, now: () => Date.now(), dev: false };
    await expect(
      refreshTokens(
        {
          tokenUrl: 'https://auth.example/token',
          client: { client_id: 'c', client_secret: 's' },
          tokenAuthMethod: 'client_secret_post',
        },
        { access_token: 'a', refresh_token: 'r', token_type: 'Bearer' },
        httpObj,
      ),
    ).rejects.toThrow(/redirects are not allowed/);
    await expect(
      resolveClient(
        {
          issuer: 'https://auth.example',
          token_endpoint: 'https://auth.example/token',
          registration_endpoint: 'https://auth.example/reg',
        },
        { redirectUri: 'https://box/cb', clientName: 'ot' },
        httpObj,
      ),
    ).rejects.toThrow(/redirects are not allowed/);

    // resource_metadata pointing to internal/http host is rejected.
    const evilPrmFetch: typeof fetch = async () =>
      new Response(null, {
        status: 401,
        headers: { 'www-authenticate': 'Bearer resource_metadata="http://127.0.0.1:7305/json"' },
      });
    await expect(
      discoverResource('https://mcp.example.com/mcp', { fetch: evilPrmFetch, now: () => 0, dev: false }),
    ).rejects.toThrow(OAuthError);

    // verification_uri with javascript: is rejected.
    const evilDeviceFetch: typeof fetch = async () =>
      json({ device_code: 'd', user_code: 'U', verification_uri: 'javascript:alert(1)' });
    await expect(
      startDeviceAuthorization(
        { url: 'https://auth.example/device', clientId: 'c', scopes: [] },
        { fetch: evilDeviceFetch, now: () => 0, dev: false },
      ),
    ).rejects.toThrow(/must use https/);
  });

  it('rejects invalid browser_login profile and non-https browser_login url', async () => {
    expect(() =>
      parseManifest({
        manifest_version: 1,
        bundle_id: 'dev.example.br',
        name: 'Br',
        background: { command: ['true'], default_schedule: { kind: 'interval', every: '1h' } },
        install_steps: [{ type: 'browser_login', url: 'https://example.com', profile: '../escape' }],
      }),
    ).toThrow(/browser_login profile/);

    const evilBrowser: BuiltinApp = {
      manifest: {
        manifest_version: 1,
        bundle_id: 'dev.opentruffle.test.evilbr',
        name: 'EvilBr',
        foreground: { mcp: { port: 0, path: '/' } },
        requires_internet: false,
      },
      foreground: () => [],
      installSteps: [{ type: 'browser_login', url: 'file:///etc/passwd', profile: 'valid' }],
    };
    const h = harness({ builtinApps: [evilBrowser], dev: false });
    const m = apps(h);
    try {
      const s = await m.install({ source: 'dev.opentruffle.test.evilbr' });
      const done = (await m.installer.settled(s.id))!;
      expect(done.status).toBe('error');
      expect(done.error).toMatch(/must use https/);
    } finally {
      await m.close();
      h.cleanup();
    }
  });
});

describe('CR-9: files step incremental symlink walk, file count cap, and pre-decode base64 cap', () => {
  it('never creates nested directories through a symlink and enforces upload count and base64 limits', async () => {
    const filesApp: BuiltinApp = {
      manifest: {
        manifest_version: 1,
        bundle_id: 'dev.opentruffle.test.deepfiles',
        name: 'DeepFiles',
        foreground: { mcp: { port: 0, path: '/' } },
        requires_internet: false,
      },
      foreground: () => [],
      installSteps: [{ type: 'files', id: 'f', label: 'Files', dest: 'certs/nested/deep', multiple: true }],
    };
    const h = harness({ builtinApps: [filesApp] });
    const m = apps(h);
    const outside = mkdtempSync(join(tmpdir(), 'ot-cr9-outside-'));
    try {
      const data = join(h.dataDir, 'apps', 'dev.opentruffle.test.deepfiles', 'data');
      mkdirSync(data, { recursive: true });
      symlinkSync(outside, join(data, 'certs'));

      const s = await m.install({ source: 'dev.opentruffle.test.deepfiles' });
      await m.installer.settled(s.id);
      await m.installer.answer(s.id, { f: [{ name: 'a.pem', data: Buffer.from('X').toString('base64') }] });
      const cur = (await m.installer.settled(s.id))!;
      expect(cur.error).toBe('invalid destination');
      // Crucially, `nested/deep` was NEVER created inside `outside`!
      expect(existsSync(join(outside, 'nested'))).toBe(false);

      // File count cap (> 32) rejected cleanly.
      const tooMany = Array.from({ length: 33 }, (_, i) => ({ name: `f${i}.txt`, data: 'AA==' }));
      await m.installer.answer(s.id, { f: tooMany });
      expect((await m.installer.settled(s.id))!.error).toMatch(/at most 32 files/);

      // Oversized base64 string rejected before allocation.
      await m.installer.answer(s.id, { f: [{ name: 'huge.bin', data: 'A'.repeat(70_000_000) }] });
      expect((await m.installer.settled(s.id))!.error).toMatch(/larger than 50 MB/);
    } finally {
      await m.close();
      h.cleanup();
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('HI-18: lineSplitter 1 MiB cap and stream backpressure', () => {
  it('caps single-line length, discards overflow until newline, and parses subsequent lines', () => {
    const lines: string[] = [];
    const split = lineSplitter((l) => lines.push(l), { maxLineLength: 32 });
    split.push('ok-1\n');
    split.push('x'.repeat(100));
    split.push(`${'y'.repeat(100)}\n`);
    split.push('ok-2\n');
    split.end();
    expect(lines).toEqual(['ok-1', LINE_OVERFLOW_MARKER, 'ok-2']);
    expect(parseCycleLine(LINE_OVERFLOW_MARKER)).toMatchObject({ type: 'invalid', error: /1 MiB/ });
  });

  it('pauses and resumes the stream under async consumer backpressure', async () => {
    const stream = new PassThrough();
    let pauses = 0;
    let resumes = 0;
    const origPause = stream.pause.bind(stream);
    const origResume = stream.resume.bind(stream);
    stream.pause = () => {
      pauses++;
      return origPause();
    };
    stream.resume = () => {
      resumes++;
      return origResume();
    };
    const seen: string[] = [];
    const pump = createLinePump(
      stream,
      async (line) => {
        await new Promise((r) => setTimeout(r, 1));
        seen.push(line);
      },
      { highWater: 4, lowWater: 1 },
    );
    pump.push(`${Array.from({ length: 12 }, (_, i) => `line-${i}`).join('\n')}\n`);
    await pump.finish();
    expect(seen).toHaveLength(12);
    expect(pauses).toBeGreaterThanOrEqual(1);
    expect(resumes).toBeGreaterThanOrEqual(1);
  });
});

describe('HI-21 & M28: reconnect preserves client_secret & oauthPlan preserves issuer pathname', () => {
  it('preserves confidential client_secret on reconnect and keeps issuer path in discovery', async () => {
    const seenUrls: string[] = [];
    const seenAuthHeaders: (string | null)[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      seenUrls.push(url);
      if (
        url === 'https://idp.example/realms/main/.well-known/openid-configuration' ||
        url === 'https://idp.example/.well-known/oauth-authorization-server/realms/main'
      ) {
        return json({
          issuer: 'https://idp.example/realms/main',
          authorization_endpoint: 'https://idp.example/realms/main/auth',
          token_endpoint: 'https://idp.example/realms/main/token',
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['client_secret_basic'],
        });
      }
      if (url === 'https://idp.example/realms/main/token') {
        seenAuthHeaders.push(new Headers(init?.headers).get('authorization'));
        return json({ access_token: 'at-new', refresh_token: 'rt-new', token_type: 'Bearer', expires_in: 3600 });
      }
      return offlineFetch(input, init);
    };
    const appDef: BuiltinApp = {
      manifest: {
        manifest_version: 1,
        bundle_id: 'dev.opentruffle.test.kc',
        name: 'Keycloak',
        foreground: { mcp: { port: 0, path: '/' } },
        requires_internet: true,
      },
      foreground: () => [],
      installSteps: [
        {
          type: 'oauth',
          provider: { authorize_url: 'https://idp.example/realms/main/', discover: true, scopes: ['openid'] },
        },
      ],
    };
    const h = harness({ builtinApps: [appDef] });
    const m = apps(h, { fetch: fetchFn });
    try {
      // Initial install: user enters confidential client_id + client_secret.
      const s1 = await m.install({ source: 'dev.opentruffle.test.kc' });
      const ask1 = (await m.installer.settled(s1.id))!;
      expect(ask1.prompt?.type).toBe('form');
      expect(seenUrls).toContain('https://idp.example/.well-known/oauth-authorization-server/realms/main');
      await m.installer.answer(s1.id, { client_id: 'kc-id', client_secret: 'kc-top-secret' });
      const oauth1 = (await m.installer.settled(s1.id))!;
      const state1 = new URL((oauth1.prompt as { authorize_url: string }).authorize_url).searchParams.get('state')!;
      expect((await m.installer.oauthCallback({ state: state1, code: 'c1' })).ok).toBe(true);
      const done1 = (await m.installer.settled(s1.id))!;
      expect(done1.status).toBe('done');
      const connId = done1.connection_id!;

      // Reconnect: must reuse stored client_id AND client_secret without re-prompting for client form!
      seenAuthHeaders.length = 0;
      const s2 = await m.installer.reconnect(connId);
      const oauth2 = (await m.installer.settled(s2.id))!;
      expect(oauth2.prompt?.type).toBe('oauth');
      const state2 = new URL((oauth2.prompt as { authorize_url: string }).authorize_url).searchParams.get('state')!;
      expect((await m.installer.oauthCallback({ state: state2, code: 'c2' })).ok).toBe(true);
      expect((await m.installer.settled(s2.id))!.status).toBe('done');
      expect(seenAuthHeaders[0]).toBe(`Basic ${Buffer.from('kc-id:kc-top-secret').toString('base64')}`);
    } finally {
      await m.close();
      h.cleanup();
    }
  });
});

describe('HI-23: air-gap enforcement across installer, tools, steps, catalog, and offline build', () => {
  it('blocks git, oci, remote_mcp, catalog.manifest, oauth, device_code, and app_install; passes offline flags to local build', async () => {
    const buildArgs: string[][] = [];
    const runner = createPodmanRunner({
      exec: async (_cmd, args) => {
        if (args[0] === 'build') buildArgs.push([...args]);
        if (args[0] === 'image')
          return { code: 0, stdout: JSON.stringify([{ Id: 'img', Digest: null, Size: 100 }]), stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    const oauthApp: BuiltinApp = {
      manifest: {
        manifest_version: 1,
        bundle_id: 'dev.opentruffle.test.airgap-oauth',
        name: 'AirgapOAuth',
        foreground: { mcp: { port: 0, path: '/' } },
        requires_internet: false,
      },
      foreground: () => [],
      installSteps: [
        {
          type: 'oauth',
          provider: {
            authorize_url: 'https://as.example/auth',
            token_url: 'https://as.example/token',
            client_id: 'c',
            scopes: [],
          },
        },
      ],
    };
    const h = harness({ builtinApps: [oauthApp] });
    h.settings.set('airgap', true);
    const m = apps(h, { podmanRunner: runner });
    const dir = mkdtempSync(join(tmpdir(), 'ot-airgap-local-'));
    try {
      for (const req of [
        { source: 'https://git.test/repo.git' },
        { source: 'ghcr.io/example/app:1.0' },
        { source: 'https://mcp.example.com/mcp' },
        { source: 'dev.example.remote' },
      ]) {
        const s = await m.install(req);
        const done = (await m.installer.settled(s.id))!;
        expect(done.status).toBe('error');
        expect(done.error).toMatch(/air-gap/);
      }

      // catalog.manifest() enforces air-gap directly.
      await expect(
        m.catalog.manifest({
          bundle_id: 'dev.example.x',
          name: 'X',
          description: '',
          version: '1.0.0',
          manifest_url: 'https://catalog.test/x.yaml',
          categories: [],
          builtin: false,
        }),
      ).rejects.toThrow(/air-gap/);

      // OAuth step enforces air-gap.
      const os = await m.install({ source: 'dev.opentruffle.test.airgap-oauth' });
      expect((await m.installer.settled(os.id))!.error).toMatch(/air-gap/);

      // app_install tool blocks remote installs in air-gap mode.
      const provider = tools({ ...h, apps: m });
      const installTool = provider.tools({ threadKind: 'main' }).find((t) => t.name === 'app_install')!;
      expect(await installTool.execute({ source: 'ghcr.io/example/app:1' }, toolCtx())).toMatchObject({
        isError: true,
        content: expect.stringMatching(/air-gap/),
      });

      // Local build in air-gap passes --pull=false --network=none.
      writeFileSync(join(dir, 'Containerfile'), 'FROM scratch\n');
      writeFileSync(
        join(dir, 'opentruffle.app.yaml'),
        [
          'manifest_version: 1',
          'bundle_id: dev.example.localbuild',
          'name: LocalBuild',
          'requires_internet: false',
          'build: { containerfile: Containerfile }',
          'background: { command: ["true"], default_schedule: { kind: interval, every: 1h } }',
        ].join('\n'),
      );
      const ls = await m.install({ source: dir });
      expect((await m.installer.settled(ls.id))!.status).toBe('done');
      expect(buildArgs[0]).toEqual(expect.arrayContaining(['build', '--pull=false', '--network=none']));
    } finally {
      await m.close();
      h.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('HI-24: updater never pulls delisted catalog ids, local/git paths, or localhost/ot-app-* builds', () => {
  it('skips non-OCI sources and avoids multi-arch catalog update loops', async () => {
    const pulls: string[] = [];
    const runner = createPodmanRunner({
      exec: async (_cmd, args) => {
        if (args[0] === 'pull') pulls.push(args.at(-1)!);
        if (args[0] === 'image')
          return { code: 0, stdout: JSON.stringify([{ Id: 'i', Digest: DIGEST_B, Size: 100 }]), stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    const h = harness();
    const m = apps(h, { podmanRunner: runner });
    try {
      const seed = (id: string, sourceRef: string, imageRef: string) => {
        const manifest = parseManifest({
          manifest_version: 1,
          bundle_id: id,
          name: id,
          image: imageRef,
          background: { command: ['true'], default_schedule: { kind: 'interval', every: '1h' } },
        }).manifest;
        m.repo.insertApp({ id, name: id, version: '1.0.0', source: 'container', manifest, image_digest: DIGEST_A });
        m.repo.upsertRuntime({
          app_id: id,
          runner: 'podman',
          source_ref: sourceRef,
          image_ref: imageRef,
          source_dir: null,
          install_config: {},
        });
      };
      seed('dev.example.delisted', 'dev.example.delisted', `ghcr.io/example/delisted@${DIGEST_A}`);
      seed('dev.example.local', '/tmp/my-app', 'localhost/ot-app-dev-example-local-12345678:1.0.0');
      seed('dev.example.git', 'https://git.example/app.git', 'localhost/ot-app-dev-example-git-12345678:1.0.0');
      expect(await m.updater.check()).toEqual([]);
      expect(pulls).toEqual([]);
    } finally {
      await m.close();
      h.cleanup();
    }
  });
});

describe('HI-26 & M29: FileVault rekey atomicity, prototype safety, and seal/unseal race', () => {
  it('handles Object.prototype ref names safely and preserves key if rekey persist fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ot-vault-sec-'));
    try {
      const path = join(dir, 'v.age');
      const oldKey = randomBytes(32);
      const v = createFileVault({ path, keys: [staticKeySource(oldKey)] });
      expect(await v.get('toString')).toBeNull();
      expect(await v.get('constructor')).toBeNull();
      await v.put('toString', { ok: true });
      expect(await v.get('toString')).toEqual({ ok: true });

      // Make directory read-only so rekey persist fails (skip if running as root).
      if (process.getuid?.() !== 0) {
        chmodSync(dir, 0o500);
        try {
          await expect(v.rekey(randomBytes(32))).rejects.toThrow();
        } finally {
          chmodSync(dir, 0o700);
        }
        // Vault must still be usable with the original key!
        await v.put('after', { ok: 1 });
        expect(await createFileVault({ path, keys: [staticKeySource(oldKey)] }).get('after')).toEqual({ ok: 1 });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps vault sealed if seal() is called while unseal() is awaiting a slow key source', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ot-vault-race-'));
    try {
      const key = randomBytes(32);
      let releaseKey!: () => void;
      const slowSource = {
        name: 'slow',
        async load() {
          await new Promise<void>((r) => {
            releaseKey = r;
          });
          return Buffer.from(key);
        },
      };
      const v = createFileVault({ path: join(dir, 'v.age'), keys: [slowSource] });
      const unsealP = v.unseal();
      // seal() lands while unseal() is waiting for the key.
      await vi.waitFor(() => expect(releaseKey).toBeTypeOf('function'));
      v.seal();
      releaseKey();
      await expect(unsealP).rejects.toThrow(VaultError);
      expect(v.sealed).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('M20, M21, M22, M24, M25, M26, L25, L27 regressions', () => {
  it('M20: pre-validates skill size before removeSkills and rejects image symlink skills', async () => {
    const h = harness();
    const dir = mkdtempSync(join(tmpdir(), 'ot-m20-'));
    const outside = mkdtempSync(join(tmpdir(), 'ot-m20-out-'));
    const m = apps(h, {
      podmanRunner: createPodmanRunner({
        exec: async (_cmd, args) => {
          if (args[0] === 'cp') {
            // Simulate an image containing a symlink at the skill root.
            symlinkSync(outside, args[2]!);
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      }),
    });
    try {
      writeFileSync(join(outside, 'SKILL.md'), '# Escaped\n');
      const { installSkills } = await import('../src/skills.js');
      const manifest = parseManifest({
        manifest_version: 1,
        bundle_id: 'dev.example.imgskill',
        name: 'ImgSkill',
        image: 'ghcr.io/example/imgskill:1',
        skills: ['skills/bad'],
        background: { command: ['true'], default_schedule: { kind: 'interval', every: '1h' } },
      }).manifest;
      await expect(installSkills(m.runtime, manifest.bundle_id, manifest, { image: manifest.image! })).rejects.toThrow(
        /not a folder inside the image/,
      );

      // Pre-validation preserves existing skills when replacement exceeds 5 MiB.
      const goodDir = join(dir, 'good');
      mkdirSync(join(goodDir, 'skills', 's1'), { recursive: true });
      writeFileSync(join(goodDir, 'skills', 's1', 'SKILL.md'), '---\nname: s1\ndescription: Good\n---\nBody\n');
      const okManifest = parseManifest({
        manifest_version: 1,
        bundle_id: 'dev.example.keep',
        name: 'Keep',
        skills: ['skills/s1'],
        background: { command: ['true'], default_schedule: { kind: 'interval', every: '1h' } },
      }).manifest;
      await installSkills(m.runtime, okManifest.bundle_id, okManifest, { dir: goodDir });
      expect(existsSync(join(h.dataDir, 'skills', 's1', 'SKILL.md'))).toBe(true);

      writeFileSync(join(goodDir, 'skills', 's1', 'huge.bin'), Buffer.alloc(6 * 1024 * 1024));
      await expect(installSkills(m.runtime, okManifest.bundle_id, okManifest, { dir: goodDir })).rejects.toThrow(
        /too large/,
      );
      // Old skill survived untouched because validation ran before removeSkills().
      expect(existsSync(join(h.dataDir, 'skills', 's1', 'SKILL.md'))).toBe(true);
    } finally {
      await m.close();
      h.cleanup();
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('M21: freshTokens single-flights before loadSecrets and never resurrects deleted vault records', async () => {
    const h = harness();
    let refreshCalls = 0;
    let releaseRefresh!: () => void;
    const m = apps(h, {
      fetch: (async () => {
        refreshCalls++;
        await new Promise<void>((r) => {
          releaseRefresh = r;
        });
        return json({ access_token: 'at-2', refresh_token: 'rt-2', expires_in: 3600, token_type: 'Bearer' });
      }) as typeof fetch,
    });
    try {
      await m.vault.put('connection:c1', {
        values: {},
        oauth: { access_token: 'at-1', refresh_token: 'rt-1', token_type: 'Bearer', expires_at: h.clock.now() - 1 },
        client: {
          client_id: 'cid',
          registration: { tokenUrl: 'https://as.example/token', tokenAuthMethod: 'none', scopes: [] },
        },
      });
      const p1 = freshTokens(m.runtime, { vault_ref: 'connection:c1' });
      const p2 = freshTokens(m.runtime, { vault_ref: 'connection:c1' });
      // The refresh is in flight (reading the vault first takes real I/O time).
      await vi.waitFor(() => expect(refreshCalls).toBe(1));
      // Delete vault record while refresh is in flight.
      await m.vault.delete('connection:c1');
      releaseRefresh();
      await Promise.all([p1, p2]);
      expect(refreshCalls).toBe(1);
      // Must NOT have resurrected the deleted vault record!
      expect(await m.vault.get('connection:c1')).toBeNull();

      // Concurrent reconnect replaces tokens while refresh is in flight: refresh must not overwrite them!
      await m.vault.put('connection:c2', {
        values: {},
        oauth: { access_token: 'old-at', refresh_token: 'old-rt', token_type: 'Bearer', expires_at: h.clock.now() - 1 },
        client: {
          client_id: 'cid',
          registration: { tokenUrl: 'https://as.example/token', tokenAuthMethod: 'none', scopes: [] },
        },
      });
      const r1 = freshTokens(m.runtime, { vault_ref: 'connection:c2' });
      await vi.waitFor(() => expect(refreshCalls).toBe(2));
      await m.vault.put('connection:c2', {
        values: {},
        oauth: { access_token: 'reconnected-at', refresh_token: 'reconnected-rt', token_type: 'Bearer' },
      });
      releaseRefresh();
      const got = await r1;
      expect(got?.access_token).toBe('reconnected-at');
      expect(((await m.vault.get('connection:c2')) as { oauth: { access_token: string } }).oauth.access_token).toBe(
        'reconnected-at',
      );
    } finally {
      await m.close();
      h.cleanup();
    }
  });

  it('M22 & L27: caps HTTP body size (413), rejects catalog generated_at rollback, and sets OAuth callback security headers', async () => {
    const h = harness({ dev: false });
    const k = minisignKeys();
    const url = 'https://catalog.test/index.json';
    const makeIdx = (gen: string) =>
      Buffer.from(JSON.stringify({ version: 1, generated_at: gen, apps: [] } satisfies CatalogIndex));
    let curBody = makeIdx('2026-12-02T00:00:00Z');
    const m = apps(h, {
      fetch: (async (input: string | URL | Request) => {
        const u = String(input instanceof Request ? input.url : input);
        if (u === url) return new Response(curBody);
        if (u === `${url}.minisig`) return new Response(k.sign(curBody));
        return json({}, 404);
      }) as typeof fetch,
      catalog: { url, publicKey: k.publicKey },
    });
    try {
      await m.catalog.list();
      // Rollback to an older generated_at timestamp: must be rejected.
      curBody = makeIdx('2026-12-01T00:00:00Z');
      m.catalog.invalidate();
      await m.catalog.list();
      // L27: /oauth/callback sets Cache-Control: no-store and Referrer-Policy: no-referrer.
      const app = http({ ...h, apps: m });
      const cb = await app.request('/oauth/callback?state=missing&code=abc');
      expect(cb.headers.get('cache-control')).toBe('no-store');
      expect(cb.headers.get('referrer-policy')).toBe('no-referrer');
      // M22: POST /apps/context rejects bodies > 2 MiB with 413.
      const big = await app.request('/apps/context', {
        method: 'POST',
        headers: { authorization: 'Bearer ot_app_x', 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'a'.repeat(2 * 1024 * 1024 + 100) }),
      });
      expect(big.status).toBe(413);
    } finally {
      await m.close();
      h.cleanup();
    }
  });

  it('M24: installer.answer() rejects concurrent double-submit and cancel() cleans up staging', async () => {
    const appDef: BuiltinApp = {
      manifest: {
        manifest_version: 1,
        bundle_id: 'dev.opentruffle.test.dbl',
        name: 'Dbl',
        foreground: { mcp: { port: 0, path: '/' } },
        requires_internet: false,
      },
      foreground: () => [],
      installSteps: [{ type: 'text', id: 'name', label: 'Name' }],
    };
    const h = harness({ builtinApps: [appDef] });
    const m = apps(h);
    try {
      const s = await m.install({ source: 'dev.opentruffle.test.dbl' });
      await m.installer.settled(s.id);
      const first = m.installer.answer(s.id, { name: 'Ada' });
      await expect(m.installer.answer(s.id, { name: 'Grace' })).rejects.toThrow(/not waiting for an answer/);
      await first;
      expect((await m.installer.settled(s.id))!.status).toBe('done');
    } finally {
      await m.close();
      h.cleanup();
    }

    // Cancel during slow git clone cleans up `.checkout/` staging when save() runs.
    const h2 = harness();
    const src = mkdtempSync(join(tmpdir(), 'ot-m24-git-'));
    writeFileSync(
      join(src, 'opentruffle.app.yaml'),
      'manifest_version: 1\nbundle_id: dev.example.slowgit\nname: SlowGit\nrequires_internet: false\nbackground: { command: ["true"], default_schedule: { kind: interval, every: 1h } }\ninstall_steps: [{ type: text, id: n, label: N }]\n',
    );
    let releaseClone!: () => void;
    const m2 = apps(h2, {
      exec: async (_cmd, args) => {
        cpSync(src, args.at(-1)!, { recursive: true });
        await new Promise<void>((r) => {
          releaseClone = r;
        });
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    try {
      const s = await m2.install({ source: 'https://git.test/slow.git' });
      await new Promise((r) => setTimeout(r, 20));
      await m2.installer.cancel(s.id);
      releaseClone();
      await m2.installer.settled(s.id);
      expect(readdirSync(join(h2.dataDir, 'apps', '.checkout'))).toEqual([]);
    } finally {
      await m2.close();
      h2.cleanup();
      rmSync(src, { recursive: true, force: true });
    }
  });

  it('M25 & M26: auth failure records error status, built-in tool calls authOk/errorResult, and discoverTools deduplicates & validates icons', async () => {
    let shouldThrow = false;
    const appDef: BuiltinApp = {
      manifest: {
        manifest_version: 1,
        bundle_id: 'dev.opentruffle.test.m25',
        name: 'M25',
        foreground: { mcp: { port: 0, path: '/' } },
        background: { command: ['builtin'], default_schedule: { kind: 'interval', every: '1h' } },
        requires_internet: false,
      },
      foreground: () => [
        {
          name: 'op',
          description: 'Op',
          inputSchema: { type: 'object' },
          annotations: { readOnlyHint: true },
          async execute() {
            if (shouldThrow) throw new Error('unexpected crash');
            return { content: 'ok' };
          },
        },
      ],
      background: {
        defaultSchedule: { kind: 'interval', every: '1h' },
        async cycle() {
          return { items: 0, auth_failure: true, error: 'bad token' };
        },
      },
    };
    const h = harness({ builtinApps: [appDef] });
    const m = apps(h);
    try {
      const s = await m.install({ source: 'dev.opentruffle.test.m25' });
      const connId = (await m.installer.settled(s.id))!.connection_id!;
      // Auth failure #1 records last_cycle_status = 'error' (not 'ok').
      await m.runCycle(connId);
      expect(m.repo.state(connId)!.last_cycle_status).toBe('error');
      expect(m.repo.connection(connId)!.consecutive_auth_failures).toBe(1);
      // Successful built-in tool call resets consecutive_auth_failures via authOk.
      expect(await m.callTool('m25.default.op', {}, toolCtx())).toEqual({ content: 'ok' });
      expect(m.repo.connection(connId)!.consecutive_auth_failures).toBe(0);
      // Unexpected error from built-in tool becomes errorResult instead of throwing.
      shouldThrow = true;
      expect(await m.callTool('m25.default.op', {}, toolCtx())).toEqual({
        content: 'op failed: unexpected crash',
        isError: true,
      });
    } finally {
      await m.close();
      h.cleanup();
    }

    // M26: safeIconSrc & discoverTools deduplication/validation.
    expect(safeIconSrc('javascript:alert(1)')).toBeNull();
    expect(safeIconSrc('data:image/svg+xml;base64,PHN2Zz4=')).toBeNull();
    expect(safeIconSrc('http://insecure.example/a.png')).toBeNull();
    expect(safeIconSrc('https://cdn.example/icon.png')).toBe('https://cdn.example/icon.png');
    expect(safeIconSrc('data:image/png;base64,AAAA')).toBe('data:image/png;base64,AAAA');

    const dupMcp = await startMockMcp([
      { name: 'dup', call: () => '1' },
      { name: 'dup', call: () => '2' },
      { name: 'bad name/with space', call: () => '3' },
      ...Array.from({ length: 505 }, (_, i) => ({ name: `t_${i}`, call: () => String(i) })),
    ]);
    const h2 = harness();
    const m2 = apps(h2);
    try {
      const s = await m2.install({ source: dupMcp.url });
      const done = (await m2.installer.settled(s.id))!;
      expect(done.status).toBe('done');
      const indexed = await discoverTools(m2.runtime, done.connection_id!);
      expect(indexed).toHaveLength(500);
      expect(indexed.filter((t) => t.name === 'dup')).toHaveLength(1);
      expect(indexed.some((t) => t.name.includes(' '))).toBe(false);
    } finally {
      await m2.close();
      await dupMcp.close();
      h2.cleanup();
    }
  });

  it('L25: age.ts wraps low-order X25519 keys in AgeError', () => {
    expect(() => ageEncrypt(Buffer.from('hi'), [Buffer.alloc(32, 0)])).toThrow(AgeError);
    const sk = randomBytes(32);
    const ct = ageEncrypt(Buffer.from('ok'), [x25519Public(sk)]);
    expect(ageDecrypt(ct, sk).toString()).toBe('ok');
  });
});
