import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseCycleLine } from '../src/background.js';
import {
  appSlug,
  describeManifest,
  labelKey,
  ManifestError,
  parseManifest,
  qualifiedToolName,
  readManifestDir,
  slugify,
  stepsFor,
} from '../src/manifest.js';
import { MinisignError, parseMinisignPublicKey, verifyMinisign } from '../src/minisign.js';
import { minisignKeys, TEMPLATE_DIR } from './helpers.js';

const base = {
  manifest_version: 1,
  bundle_id: 'dev.example.whoop',
  name: 'Whoop',
  background: { command: ['python3', '-m', 'whoop', 'cycle'], default_schedule: { kind: 'interval', every: '30m' } },
};

describe('manifest', () => {
  it('parses the Python template with defaults and the foreground.command extension', () => {
    const { manifest, ext } = readManifestDir(TEMPLATE_DIR);
    expect(manifest).toMatchObject({
      bundle_id: 'dev.opentruffle.example.hello',
      connections: 'multi',
      foreground: { mcp: { port: 8080, path: '/mcp' } },
      background: { command: ['python3', '-m', 'hello_app', 'cycle'], default_schedule: { every: '1h' } },
      permissions_default: 'read_write',
      requires_internet: false,
    });
    expect(manifest.install_steps.map((s) => [s.type, s.id, s.scope])).toEqual([
      ['text', 'name', 'connection'],
      ['welcome', 'welcome', 'connection'],
    ]);
    expect(ext).toEqual({ foregroundCommand: ['python3', '-m', 'hello_app', 'serve'], explicitPermission: true });
  });

  it('applies schema defaults and remembers whether the permission was explicit', () => {
    const { manifest, ext } = parseManifest(base);
    expect(manifest).toMatchObject({ version: '0.0.0', connections: 'single', permissions_default: 'read_only' });
    expect(ext).toEqual({ explicitPermission: false });
  });

  it('rejects invalid manifests with every issue listed', () => {
    const bad = (m: unknown) => {
      try {
        parseManifest(m);
      } catch (err) {
        expect(err).toBeInstanceOf(ManifestError);
        return (err as ManifestError).issues.join('\n') || (err as Error).message;
      }
      throw new Error('expected a ManifestError');
    };
    expect(bad('a: [')).toMatch(/not valid YAML/);
    expect(bad('- 1')).toMatch(/YAML mapping/);
    expect(bad({ ...base, bundle_id: 'Whoop' })).toMatch(/bundle_id: reverse-DNS/);
    expect(bad({ ...base, background: null })).toMatch(/at least one of foreground, background or remote_mcp/);
    expect(bad({ ...base, remote_mcp: { url: 'https://x' } })).toMatch(/remote_mcp apps cannot/);
    expect(bad({ ...base, image: 'ghcr.io/x/y:1', build: { containerfile: 'Containerfile' } })).toMatch(
      /either image or build/,
    );
    expect(bad({ ...base, image: 'not an image!' })).toMatch(/not an OCI reference/);
    expect(
      bad({
        ...base,
        install_steps: [
          { type: 'text', id: 'a', label: 'A', validator: '(' },
          { type: 'secret', id: 'a', label: 'A again' },
          { type: 'files', id: 'f', label: 'F', dest: '../etc' },
          { type: 'oauth', provider: { scopes: [] }, pkce: false },
        ],
      }),
    ).toBe(
      [
        'install_steps[0]: validator is not a valid regular expression',
        'install_steps[1]: duplicate step id "a"',
        'install_steps[2]: files dest must be a relative path inside /data',
        'install_steps[3]: oauth needs authorize_url and token_url, or discover: true',
        'install_steps[3]: PKCE cannot be disabled (OAuth 2.1)',
      ].join('\n'),
    );
    expect(bad({ ...base, foreground: { mcp: {}, command: [] } })).toMatch(/foreground.command/);
  });

  it('reads opentruffle.app.yml too and errors without a manifest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ot-manifest-'));
    try {
      expect(() => readManifestDir(dir)).toThrow(/no opentruffle.app.yaml/);
      writeFileSync(join(dir, 'opentruffle.app.yml'), readFileSync(join(TEMPLATE_DIR, 'opentruffle.app.yaml')));
      expect(readManifestDir(dir).manifest.name).toBe('Hello');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('selects steps by scope and type', () => {
    const { manifest } = parseManifest({
      ...base,
      install_steps: [
        { type: 'bash', run: 'pip install x' },
        { type: 'secret', id: 'key', label: 'Key' },
        { type: 'text', id: 'region', label: 'Region', scope: 'install' },
      ],
    });
    const ids = (o: Parameters<typeof stepsFor>[1]) => stepsFor(manifest.install_steps, o).map((s) => s.id);
    expect(ids({ install: true, connection: true })).toEqual(['bash', 'key', 'region']);
    expect(ids({ install: false, connection: true })).toEqual(['key']);
    expect(ids({ install: true, connection: true, only: ['secret'] })).toEqual(['key']);
  });

  it('names tools <app>.<label>.<tool>', () => {
    expect(slugify('Work Gmail ✉️')).toBe('work-gmail');
    expect(slugify('Zoë’s')).toBe('zoe-s');
    expect(slugify('!!!')).toBe('default');
    expect(appSlug('dev.example.whoop')).toBe('whoop');
    expect(qualifiedToolName('gmail', { id: 'c1', label: 'Work' }, 'search')).toBe('gmail.work.search');
    // Labels without [a-z0-9] get an id-derived slug, distinct per connection.
    const a = qualifiedToolName('gmail', { id: 'c1', label: '工作' }, 'search');
    const b = qualifiedToolName('gmail', { id: 'c2', label: '個人' }, 'search');
    expect(a).toMatch(/^gmail\.conn-[a-f0-9]{8}\.search$/);
    expect(b).not.toBe(a);
    expect(labelKey('Work Mail')).toBe(labelKey(' work-mail '));
    expect(labelKey('工作')).not.toBe(labelKey('個人'));
    expect(describeManifest(parseManifest(base).manifest)).toBe('Whoop (dev.example.whoop 0.0.0) — background');
  });
});

describe('background JSONL lines', () => {
  it('parses context, auth_failure and log lines with defaults', () => {
    expect(parseCycleLine('{"type":"context","content":"Recovery 82%"}')).toEqual({
      type: 'context',
      content: 'Recovery 82%',
      uris: [],
      priority: 'normal',
    });
    expect(parseCycleLine(' {"type":"auth_failure","detail":"401"} ')).toEqual({ type: 'auth_failure', detail: '401' });
    expect(parseCycleLine('{"type":"log","msg":"hi"}')).toEqual({ type: 'log', level: 'info', msg: 'hi' });
    expect(parseCycleLine('   ')).toBeNull();
  });

  it('flags non-JSON and schema violations as invalid', () => {
    expect(parseCycleLine('debug: starting')).toMatchObject({ type: 'invalid', error: 'not JSON' });
    expect(parseCycleLine('{"type":"context","content":"x","priority":"extreme"}')).toMatchObject({
      type: 'invalid',
      error: expect.stringContaining('priority'),
    });
    expect(parseCycleLine('{"type":"nope"}')).toMatchObject({ type: 'invalid' });
  });
});

describe('minisign', () => {
  const data = Buffer.from('{"version":1,"apps":[]}');

  it('verifies prehashed (ED) and legacy (Ed) signatures', () => {
    const k = minisignKeys();
    const pub = parseMinisignPublicKey(k.publicKey);
    expect(verifyMinisign(data, k.sign(data, { trustedComment: 'tc' }), pub)).toEqual({
      trustedComment: 'tc',
      prehashed: true,
    });
    expect(verifyMinisign(data, k.sign(data, { prehash: false }), pub).prehashed).toBe(false);
  });

  it('rejects tampering, other keys and malformed files', () => {
    const k = minisignKeys();
    const pub = parseMinisignPublicKey(k.publicKey);
    const sig = k.sign(data, { trustedComment: 'tc' });
    expect(() => verifyMinisign(Buffer.from(`${data} `), sig, pub)).toThrow('signature verification failed');
    expect(() => verifyMinisign(data, sig.replace('trusted comment: tc', 'trusted comment: tX'), pub)).toThrow(
      'trusted comment signature verification failed',
    );
    expect(() => verifyMinisign(data, minisignKeys().sign(data), pub)).toThrow(/signed by key/);
    expect(() => verifyMinisign(data, 'garbage', pub)).toThrow(MinisignError);
    expect(() => parseMinisignPublicKey('')).toThrow(MinisignError);
    expect(() => parseMinisignPublicKey(Buffer.alloc(42).toString('base64'))).toThrow(/not a minisign/);
  });

  const version = spawnSync('minisign', ['-v'], { encoding: 'utf8' });
  const hasMinisign = version.status === 0;
  it.skipIf(!hasMinisign)('interoperates with the minisign CLI (Ed25519 keys)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ot-minisign-'));
    // minisign 2 defaults to SLH-DSA keys; -E selects the Ed25519 format minisign 0.x uses.
    const ed = /minisign 0\./.test(version.stdout) ? [] : ['-E'];
    try {
      execFileSync('minisign', ['-G', ...ed, '-W', '-p', join(dir, 'k.pub'), '-s', join(dir, 'k.key')]);
      writeFileSync(join(dir, 'index.json'), data);
      execFileSync('minisign', [
        '-S',
        '-s',
        join(dir, 'k.key'),
        '-x',
        join(dir, 'index.json.minisig'),
        '-m',
        join(dir, 'index.json'),
        '-t',
        'signed',
      ]);
      const pub = parseMinisignPublicKey(readFileSync(join(dir, 'k.pub'), 'utf8'));
      const sig = readFileSync(join(dir, 'index.json.minisig'), 'utf8');
      expect(verifyMinisign(data, sig, pub).trustedComment).toBe('signed');
      if (ed.length) {
        execFileSync('minisign', ['-G', '-W', '-f', '-p', join(dir, 'sl.pub'), '-s', join(dir, 'sl.key')]);
        expect(() => parseMinisignPublicKey(readFileSync(join(dir, 'sl.pub'), 'utf8'))).toThrow(/SLH-DSA/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
