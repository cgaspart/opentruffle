import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import { readManifestDir } from '@opentruffle/apps';
import { openDb } from '@opentruffle/db';
import { nullLogger } from '@opentruffle/kernel';
import type { App } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { localUpdatePreview } from '../src/commands/apps-update.js';
import { caFingerprint } from '../src/commands/auth.js';
import { copyExamples, installSkill, readSkillBundles } from '../src/commands/load.js';
import { validateExtrasListing, validateServiceUser } from '../src/commands/restore.js';
import { EXIT } from '../src/exit.js';
import { ApiClient } from '../src/http/client.js';
import { McpClient } from '../src/http/mcp.js';
import { paxRecord } from '../src/tar-pack.js';
import { type FakeCore, ot, startFakeCore, type TestEnv, testEnv } from './helpers.js';

const TEMPLATE = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../templates/app-python');

let core: FakeCore | undefined;
let t: TestEnv | undefined;
const dirs: string[] = [];

function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(async () => {
  await core?.close();
  t?.cleanup();
  core = undefined;
  t = undefined;
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeValidSqliteZst(): Buffer {
  const d = tempDir('ot-cli-db-');
  const p = join(d, 'bak.sqlite');
  const db = openDb(p);
  db.exec("CREATE TABLE k(v TEXT); INSERT INTO k VALUES ('ok');");
  db.close();
  return zstdCompressSync(readFileSync(p));
}

describe('CR-13: ot restore --local --extras service user, tar-slip & symlink hardening', () => {
  it('validates OT_SERVICE_USER strictly and rejects malicious tar listings', () => {
    expect(validateServiceUser(undefined)).toBe('opentruffle');
    expect(validateServiceUser('opentruffle')).toBe('opentruffle');
    expect(validateServiceUser('ot_svc-1')).toBe('ot_svc-1');
    for (const bad of ['../root', 'foo;id', 'Root', '-dash', 'a b']) {
      expect(() => validateServiceUser(bad), bad).toThrow();
    }

    // Reject symlinks, hardlinks, traversal, absolute paths, and out-of-scope roots.
    expect(() =>
      validateExtrasListing('lrwxrwxrwx 0 root root 0 Dec 9 12:00 adapters/evil -> /etc/passwd\n', 'adapters/evil\n'),
    ).toThrow();
    expect(() =>
      validateExtrasListing('hrw-r--r-- 0 root root 0 Dec 9 12:00 adapters/h link to /etc/shadow\n', 'adapters/h\n'),
    ).toThrow();
    expect(() =>
      validateExtrasListing('-rw-r--r-- 0 root root 5 Dec 9 12:00 adapters/../db/pwn\n', 'adapters/../db/pwn\n'),
    ).toThrow();
    expect(() =>
      validateExtrasListing('-rw-r--r-- 0 root root 5 Dec 9 12:00 /etc/cron.d/pwn\n', '/etc/cron.d/pwn\n'),
    ).toThrow();
    expect(() => validateExtrasListing('-rw-r--r-- 0 root root 5 Dec 9 12:00 db/pwn\n', 'db/pwn\n')).toThrow();

    // Accepts regular files and dirs under adapters/ and vault/.
    expect(() =>
      validateExtrasListing(
        'drwxr-xr-x 0 root root 0 Dec 9 12:00 adapters/\n-rw-r--r-- 0 root root 5 Dec 9 12:00 adapters/a.gguf\n-rw-r--r-- 0 root root 9 Dec 9 12:00 vault/v.enc\n',
        'adapters/\nadapters/a.gguf\nvault/v.enc\n',
      ),
    ).not.toThrow();
  });

  it('rejects real malicious .tar.zst and invalid OT_SERVICE_USER in local restore', async () => {
    const src = tempDir('ot-cr13-src-');
    mkdirSync(join(src, 'adapters'), { recursive: true });
    symlinkSync('/etc/passwd', join(src, 'adapters', 'leak'));
    const badExtras = join(tempDir('ot-cr13-tar-'), 'opentruffle-2026-12-07.extras.tar.zst');
    const tarRes = spawnSync('tar', ['--zstd', '-cf', badExtras, '-C', src, 'adapters'], { encoding: 'utf8' });
    expect(tarRes.status, tarRes.stderr).toBe(0);

    // Run real `tar` for inspection, mock only `systemctl`, as root (uid: 0) to test CR-13 root path.
    t = testEnv({
      uid: 0,
      run: (cmd, args) => {
        if (cmd === 'tar') {
          const r = spawnSync('tar', [...args], { encoding: 'utf8' });
          return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
        }
        return { code: 0, stdout: 'inactive\n', stderr: '' };
      },
    });
    const data = join(t.dir, 'data');
    mkdirSync(join(data, 'db'), { recursive: true });
    mkdirSync(join(data, 'backups'), { recursive: true });
    writeFileSync(join(data, 'db', 'opentruffle.sqlite'), 'live');
    writeFileSync(join(data, 'backups', 'opentruffle-2026-12-07.sqlite.zst'), makeValidSqliteZst());
    writeFileSync(join(data, 'backups', 'opentruffle-2026-12-07.extras.tar.zst'), readFileSync(badExtras));

    const r = await ot(t, 'restore', '2026-12-07', '--local', '--extras', '--yes', '--json');
    expect(r.code).toBe(EXIT.error);
    expect(r.json<{ ok: boolean; error: { message: string } }>().error.message).toMatch(/disallowed|symlink|member/i);
    // Live DB was not overwritten!
    expect(readFileSync(join(data, 'db', 'opentruffle.sqlite'), 'utf8')).toBe('live');

    // Invalid OT_SERVICE_USER rejected before touching anything.
    t.deps.env.OT_SERVICE_USER = '../root';
    const badUser = await ot(t, 'restore', '2026-12-07', '--local', '--yes', '--json');
    expect(badUser.code).toBe(EXIT.usage);
    expect(badUser.json<{ error: { message: string } }>().error.message).toMatch(/OT_SERVICE_USER/i);
  });
});

describe('HI-27: real McpClient against real compiled packages/server/dist/mcp.js (no stub)', () => {
  it('initializes, lists all 6 real tools, and calls tools cleanly against real mcpRoutes', async () => {
    const serverMcpUrl = new URL('../../server/dist/mcp.js', import.meta.url).href;
    const { mcpRoutes } = (await import(serverMcpUrl)) as {
      mcpRoutes: (deps: unknown) => {
        app: { fetch: (req: Request) => Promise<Response> };
        close: () => Promise<void>;
      };
    };

    const mcp = mcpRoutes({
      agent: {
        send: async () => ({ runId: 'r-1', nodeId: 10 }),
        waitRun: async () => ({ run: { id: 'r-1', status: 'ok' }, finalText: 'real reply', nodes: [], approvals: [] }),
        callTool: async (name: string, args: unknown) => ({
          content: `called ${name} with ${JSON.stringify(args)}`,
          data: { ok: true, name },
        }),
      },
      history: () => ({ nodes: [], hasMore: false }),
      cards: () => ({
        active: () => [{ id: 'c1', kind: 'text', title: 'Morning Brief', body: 'Sunny', priority: 50, score: 1 }],
      }),
      version: '1.0.0',
      log: nullLogger,
    });

    const srv = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = Buffer.concat(chunks);
      const url = `http://${req.headers.host ?? '127.0.0.1'}${req.url ?? '/'}`;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) for (const x of v) headers.append(k, x);
        else if (v !== undefined) headers.set(k, v);
      }
      const webReq = new Request(url, {
        method: req.method ?? 'GET',
        headers,
        ...(req.method !== 'GET' && req.method !== 'HEAD' ? { body } : {}),
      });
      const webRes = await mcp.app.fetch(webReq);
      res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
      const buf = Buffer.from(await webRes.arrayBuffer());
      res.end(buf);
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as AddressInfo).port;
    try {
      const api = new ApiClient({ baseUrl: `http://127.0.0.1:${port}`, apiKey: 'test-key' });
      const client = new McpClient(api, '1.0.0');
      const tools = await client.listTools();
      expect(tools.map((x) => x.name).sort()).toEqual([
        'convo_history',
        'convo_send',
        'home_cards',
        'memory_search',
        'memory_write',
        'schedule_create',
      ]);

      const cardsRes = await client.callTool('home_cards', {});
      expect(cardsRes.isError).toBeFalsy();
      expect(cardsRes.content.map((c) => c.text).join('')).toContain('Morning Brief');

      const searchRes = await client.callTool('memory_search', { query: 'coffee' });
      expect(searchRes.isError).toBeFalsy();
      expect(searchRes.content.map((c) => c.text).join('')).toContain('memory_search');
    } finally {
      await mcp.close();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});

describe('MD-34: ot login handles corrupt cli.json and cleans up temporary CLI device', () => {
  it('recovers from corrupt cli.json and deletes temp device before logging out', async () => {
    core = await startFakeCore({
      apiKey: 'otk_new_key',
      handlers: {
        'GET /auth/status': () => ({ json: { setup_complete: true, authenticated: false, device_id: null } }),
        'POST /auth/login': () => ({
          json: { session: { device_id: 'dev-temp-99', expires_at: 2_000_000_000_000 }, token: 'sess-1' },
        }),
        'POST /api-keys': () => ({
          status: 201,
          json: {
            id: 'k-new',
            label: 'ot CLI (testhost)',
            scopes: ['api', 'admin', 'infer', 'mcp'],
            prefix: 'otk_new_',
            created_at: 1,
            last_used_at: null,
            revoked_at: null,
            key: 'otk_new_key',
          },
        }),
        'DELETE /devices/:id': () => ({ json: { ok: true } }),
        'POST /auth/logout': () => ({ json: { ok: true } }),
      },
    });

    t = testEnv({ env: { OT_URL: core.url }, answers: ['my passphrase'] });
    writeFileSync(t.deps.env.OT_CLI_CONFIG!, '{not valid json!!');

    const r = await ot(t, 'login', '--json');
    expect(r.code, r.err).toBe(0);
    expect(core.callsTo('DELETE /devices/:id').map((c) => c.params.id)).toEqual(['dev-temp-99']);
    expect(core.callsTo('POST /auth/logout')).toHaveLength(1);
  });
});

describe('MD-35: JSON error documents under --json on missing subcommands & declined confirmations', () => {
  it('emits valid JSON error docs on missing subcommands and cancelled confirmations', async () => {
    t = testEnv({ answers: ['n', 'n'] });

    for (const args of [
      ['apps', '--json'],
      ['keys', '--json'],
      ['devices', '--json'],
    ]) {
      const r = await ot(t, ...args);
      expect(r.code, args.join(' ')).toBe(EXIT.usage);
      const doc = r.json<{ ok: boolean; exit_code: number; error: { message: string } }>();
      expect(doc.ok).toBe(false);
      expect(doc.exit_code).toBe(EXIT.usage);
      expect(doc.error.message).toBeTruthy();
    }

    // Declined confirmation on `ot reset --json` with tty=true and answer 'n'.
    core = await startFakeCore({ apiKey: 'test-key' });
    const t2 = testEnv({ env: { OT_URL: core.url, OT_API_KEY: 'test-key' }, answers: ['n'], tty: true });
    try {
      const r = await ot(t2, 'reset', '--json');
      expect(r.code).toBe(EXIT.error);
      const doc = r.json<{ ok: boolean; exit_code: number; error: { message: string } }>();
      expect(doc.ok).toBe(false);
      expect(doc.error.message).toMatch(/cancelled/i);
    } finally {
      t2.cleanup();
    }
  });
});

describe('N-HI-1: ot load skills & examples traversal and symlink detection', () => {
  it('rejects skill name traversal, detects symlinks in target skill dir, and rejects symlinked example dest', () => {
    const docsDir = tempDir('ot-load-docs-');
    mkdirSync(join(docsDir, 'agent-skills', 'bad-skill'), { recursive: true });
    writeFileSync(join(docsDir, 'agent-skills', 'README.md'), '# Skills\n');
    writeFileSync(join(docsDir, 'llms.txt'), '# llms\n');
    writeFileSync(
      join(docsDir, 'agent-skills', 'bad-skill', 'SKILL.md'),
      '---\nname: ../evil\ndescription: traversal\n---\n# Bad\n',
    );
    expect(() => readSkillBundles(docsDir)).toThrow(/invalid skill name/i);

    // Symlink inside target skill directory is flagged/refused instead of silently skipped.
    const validDocs = tempDir('ot-load-good-docs-');
    mkdirSync(join(validDocs, 'agent-skills', 'ot-demo'), { recursive: true });
    writeFileSync(join(validDocs, 'agent-skills', 'README.md'), '# Skills\n');
    writeFileSync(join(validDocs, 'llms.txt'), '# llms\n');
    writeFileSync(
      join(validDocs, 'agent-skills', 'ot-demo', 'SKILL.md'),
      '---\nname: ot-demo\ndescription: demo\n---\n# Demo\n',
    );
    const [bundle] = readSkillBundles(validDocs);
    const skillsRoot = tempDir('ot-skills-target-');
    const skillDest = join(skillsRoot, 'ot-demo');
    mkdirSync(skillDest, { recursive: true });
    symlinkSync('/etc/passwd', join(skillDest, 'SKILL.md'));
    const symResult = installSkill(bundle!, skillsRoot, {
      agent: 'claude',
      force: false,
      dryRun: false,
      version: '1.0.0',
      now: Date.now(),
    });
    expect(symResult.action).toBe('skipped');
    expect(symResult.reason).toMatch(/symbolic link/i);

    // Symlinked examples dest directory is rejected.
    const exSrc = tempDir('ot-ex-src-');
    mkdirSync(join(exSrc, 'demo'), { recursive: true });
    writeFileSync(join(exSrc, 'demo', 'opentruffle.app.yaml'), 'bundle_id: dev.local.demo\n');
    const outside = tempDir('ot-ex-outside-');
    const linkDest = join(tempDir('ot-ex-parent-'), 'examples-link');
    symlinkSync(outside, linkDest);
    expect(() =>
      copyExamples({ docsDir: validDocs, templatesDir: exSrc }, linkDest, {
        force: false,
        dryRun: false,
        version: '1.0.0',
        now: Date.now(),
      }),
    ).toThrow(/not a real directory|symlink/i);
  });
});

describe('N-HI-3 CLI: ot infer --attach checks max image count before reading files', () => {
  it('fails with max-8 usage error before touching filesystem when > 8 attachments are given', async () => {
    core = await startFakeCore({ apiKey: 'test-key' });
    t = testEnv({ env: { OT_URL: core.url, OT_API_KEY: 'test-key' } });
    const args = ['infer', '--json'];
    for (let i = 0; i < 9; i++) args.push('--attach', `/nonexistent/does-not-exist-${i}.png`);
    args.push('describe');
    const r = await ot(t, ...args);
    expect(r.code).toBe(EXIT.usage);
    const doc = r.json<{ ok: boolean; error: { message: string } }>();
    expect(doc.error.message).toMatch(/at most 8/i);
  });
});

describe('N-HI-6: ot login --ca-fingerprint always verifies CA before sending credentials', () => {
  it('fails closed on mismatched --ca-fingerprint even with OT_CA_FILE trusting the server, and sends 0 login requests', async () => {
    const pki = tempDir('ot-cli-pki-');
    const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        ...ec,
        '-keyout',
        'ca.key',
        '-out',
        'ca.crt',
        '-days',
        '5',
        '-subj',
        '/CN=test-ca',
        '-addext',
        'basicConstraints=critical,CA:TRUE',
      ],
      { cwd: pki, stdio: 'pipe' },
    );
    writeFileSync(join(pki, 'srv.ext'), 'subjectAltName=IP:127.0.0.1,DNS:localhost\nbasicConstraints=CA:FALSE\n');
    execFileSync('openssl', ['req', ...ec, '-keyout', 'srv.key', '-out', 'srv.csr', '-subj', '/CN=localhost'], {
      cwd: pki,
      stdio: 'pipe',
    });
    execFileSync(
      'openssl',
      [
        'x509',
        '-req',
        '-in',
        'srv.csr',
        '-CA',
        'ca.crt',
        '-CAkey',
        'ca.key',
        '-CAcreateserial',
        '-out',
        'srv.crt',
        '-days',
        '5',
        '-extfile',
        'srv.ext',
      ],
      { cwd: pki, stdio: 'pipe' },
    );
    const caPem = readFileSync(join(pki, 'ca.crt'), 'utf8');
    const realFp = caFingerprint(caPem);
    const wrongFp = '00'.repeat(32);

    core = await startFakeCore({
      tls: { key: readFileSync(join(pki, 'srv.key')), cert: readFileSync(join(pki, 'srv.crt')) },
      apiKey: 'otk_tls_1',
      handlers: {
        'GET /auth/status': () => ({ json: { setup_complete: true, authenticated: false, device_id: null } }),
        'GET /system/lan/ca.crt': () => ({ raw: caPem, contentType: 'application/x-pem-file' }),
        'POST /auth/login': () => ({
          json: { session: { device_id: 'dev-1', expires_at: 2_000_000_000_000 }, token: 'tok-1' },
        }),
        'POST /api-keys': () => ({
          status: 201,
          json: {
            id: 'k-1',
            label: 'ot CLI (testhost)',
            scopes: ['api', 'admin', 'infer', 'mcp'],
            prefix: 'otk_tls_',
            created_at: 1,
            last_used_at: null,
            revoked_at: null,
            key: 'otk_tls_1',
          },
        }),
        'DELETE /devices/:id': () => ({ json: { ok: true } }),
        'POST /auth/logout': () => ({ json: { ok: true } }),
      },
    });

    t = testEnv({
      env: { OT_CA_FILE: join(pki, 'ca.crt') },
      answers: ['my passphrase'],
    });
    const wrong = await ot(t, 'login', core.url, '--ca-fingerprint', wrongFp, '--json');
    expect(wrong.code).toBe(EXIT.auth);
    expect(wrong.json<{ error: { message: string } }>().error.message).toMatch(/fingerprint/i);
    expect(core.callsTo('POST /auth/login')).toHaveLength(0);

    // Matching fingerprint succeeds.
    const tGood = testEnv({ env: { OT_CA_FILE: join(pki, 'ca.crt') }, answers: ['my passphrase'] });
    try {
      const ok = await ot(tGood, 'login', core.url, '--ca-fingerprint', realFp, '--json');
      expect(ok.code, ok.err).toBe(0);
      expect(core.callsTo('POST /auth/login')).toHaveLength(1);
    } finally {
      tGood.cleanup();
    }
  });
});

describe('N-MD-1: ot restore handles 401 after restart cleanly and advises ot login', () => {
  it('verifies core restarted via /auth/status when backup invalidates the API key', async () => {
    let restored = false;
    const backupEntry = {
      name: 'opentruffle-2026-12-01.sqlite.zst',
      bytes: 1024,
      created_at: 1000,
      extras: null,
    };
    core = await startFakeCore({
      apiKey: 'test-key',
      handlers: {
        'GET /auth/status': () => ({
          json: { setup_complete: true, authenticated: !restored, device_id: null },
        }),
        'GET /system/backups': () => {
          if (!restored) return { json: { backups: [backupEntry], last_restore: null } };
          return { status: 401, json: { error: { code: 'unauthorized', message: 'invalid or revoked API key' } } };
        },
        'POST /system/restore': () => {
          restored = true;
          return {
            status: 202,
            json: {
              backup: backupEntry,
              extras: false,
              staged_at: 2000,
              restarting: true,
            },
          };
        },
      },
    });

    t = testEnv({ env: { OT_URL: core.url, OT_API_KEY: 'test-key' } });
    const r = await ot(t, 'restore', '2026-12-01', '--yes', '--json');
    expect(r.code, r.err).toBe(0);
    const doc = r.json<{ ok: boolean; via: string; reauth_required?: boolean }>();
    expect(doc.ok).toBe(true);
    expect(doc.via).toBe('core');
    expect(doc.reauth_required).toBe(true);
  });
});

describe('N-MD-2: paxRecord exact length across decimal digit-length boundaries', () => {
  it('computes exact byte length prefix for lengths crossing 10, 100, and 1000 bytes', () => {
    for (const n of [1, 2, 3, 4, 88, 89, 90, 91, 92, 93, 94, 989, 990, 991, 992, 993, 994, 995]) {
      const rec = paxRecord('path', 'a'.repeat(n));
      const str = rec.toString('utf8');
      const declared = Number(str.slice(0, str.indexOf(' ')));
      expect(declared, `length for n=${n}`).toBe(rec.byteLength);
      expect(str.endsWith('\n')).toBe(true);
    }
  });
});

describe('N-MD-3: ot apps deploy --replace prompts before uploading & localUpdatePreview checks notUpdatable', () => {
  it('does not upload bundle when --replace confirmation is declined', async () => {
    const manifest = readManifestDir(TEMPLATE).manifest;
    const appDir = tempDir('ot-replace-app-');
    cpSync(TEMPLATE, appDir, { recursive: true });

    const installed: App = {
      id: manifest.bundle_id,
      name: manifest.name,
      version: manifest.version,
      source: 'local',
      manifest,
      image_digest: null,
      enabled: true,
      installed_at: 1,
      updated_at: 1,
      connection_count: 1,
    };

    core = await startFakeCore({
      apiKey: 'test-key',
      handlers: {
        'GET /apps': () => ({ json: { apps: [installed] } }),
        'POST /apps/bundles': () => ({ status: 201, json: { bundle_id: 'b-1', bytes: 10, expires_at: 9999 } }),
      },
    });

    t = testEnv({ env: { OT_URL: core.url, OT_API_KEY: 'test-key' }, answers: ['n'], tty: true });
    const r = await ot(t, 'apps', 'deploy', appDir, '--replace', '--upload', '--json');
    expect(r.code).toBe(EXIT.error);
    expect(r.json<{ ok: boolean; error: { message: string } }>().error.message).toMatch(/cancelled/i);
    expect(core.callsTo('POST /apps/bundles')).toHaveLength(0);
  });

  it('reports blocker in localUpdatePreview for builtin and remote_mcp apps', async () => {
    const manifest = readManifestDir(TEMPLATE).manifest;
    const builtinApp: App = {
      id: manifest.bundle_id,
      name: manifest.name,
      version: manifest.version,
      source: 'builtin',
      manifest,
      image_digest: null,
      enabled: true,
      installed_at: 1,
      updated_at: 1,
      connection_count: 1,
    };
    const remoteApp: App = { ...builtinApp, source: 'remote_mcp' };

    const p1 = await localUpdatePreview(builtinApp, manifest, 1);
    expect(p1.blockers.length).toBeGreaterThan(0);
    expect(p1.blockers[0]!).toMatch(/built in/i);

    const p2 = await localUpdatePreview(remoteApp, manifest, 1);
    expect(p2.blockers.length).toBeGreaterThan(0);
    expect(p2.blockers[0]!).toMatch(/remote MCP/i);
  });
});
