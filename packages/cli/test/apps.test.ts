import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { InstallSession } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { EXIT } from '../src/exit.js';
import { type FakeCore, ot, startFakeCore, type TestEnv, testEnv } from './helpers.js';

const TEMPLATE = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../templates/app-python');

let core: FakeCore | undefined;
let t: TestEnv | undefined;
afterEach(async () => {
  await core?.close();
  t?.cleanup();
  core = undefined;
  t = undefined;
});

function appDir(env: TestEnv): string {
  const dir = join(env.dir, 'hello');
  cpSync(TEMPLATE, dir, { recursive: true });
  return dir;
}

describe('ot apps deploy --dry-run', () => {
  it('plans a local deploy without contacting core', async () => {
    t = testEnv({ env: { OT_URL: 'http://127.0.0.1:1', OT_API_KEY: 'k' } });
    const dir = appDir(t);
    const r = await ot(t, 'apps', 'deploy', dir, '--dry-run', '--answer', 'name=Ada', '--json');
    expect(r.code).toBe(EXIT.ok);
    const plan = r.json<{
      dry_run: boolean;
      ok: boolean;
      request: unknown;
      manifest: { bundle_id: string; foreground_command: string[] };
      steps: { id: string; readiness: string }[];
      problems: string[];
    }>();
    expect(plan.dry_run).toBe(true);
    expect(plan.ok).toBe(true);
    expect(plan.request).toEqual({ source: dir, kind: 'local' });
    expect(plan.manifest.bundle_id).toBe('dev.opentruffle.example.hello');
    expect(plan.steps.map((s) => [s.id, s.readiness])).toEqual([
      ['name', 'provided'],
      [expect.any(String), 'shown'],
    ]);
    expect(plan.problems).toEqual([]);
  });

  it('reports a missing answer and a bad manifest as problems (exit 1)', async () => {
    t = testEnv({ env: { OT_URL: 'http://127.0.0.1:1', OT_API_KEY: 'k' } });
    const dir = appDir(t);
    let r = await ot(t, 'apps', 'deploy', dir, '-n', '--json');
    expect(r.code).toBe(EXIT.error);
    expect(r.json<{ problems: string[] }>().problems.join('\n')).toMatch(/needs --answer name=/);

    const manifest = join(dir, 'opentruffle.app.yaml');
    writeFileSync(
      manifest,
      readFileSync(manifest, 'utf8').replace('bundle_id: dev.opentruffle.example.hello', 'bundle_id: ""'),
    );
    r = await ot(t, 'apps', 'deploy', dir, '--dry-run', '--answer', 'name=Ada');
    expect(r.code).toBe(EXIT.error);
    expect(r.out).toMatch(/nothing was deployed/);
  });

  it('plans an upload of a local directory when core is on another machine', async () => {
    t = testEnv({ env: { OT_URL: 'https://box.tail1234.ts.net', OT_API_KEY: 'k' } });
    const dir = appDir(t);
    const plan = await ot(t, 'apps', 'deploy', dir, '-n', '--answer', 'name=Ada', '--json');
    expect(plan.code).toBe(EXIT.ok);
    expect(plan.json()).toMatchObject({ ok: true, upload: true, problems: [] });
  });

  it('uploads the directory as a bundle and installs the returned source', async () => {
    const sha = 'a'.repeat(64);
    let uploaded: Buffer | null = null;
    let contentType: string | undefined;
    core = await startFakeCore({
      apiKey: 'k',
      handlers: {
        'POST /apps/bundles': (r) => {
          uploaded = r.rawBody;
          contentType = r.headers['content-type'] as string | undefined;
          return {
            status: 201,
            json: {
              source: `upload:${sha}`,
              kind: 'upload',
              sha256: sha,
              bytes: r.rawBody.length,
              files: 3,
              bundle_id: 'dev.opentruffle.example.hello',
              version: '0.1.0',
            },
          };
        },
        'POST /apps/install': () => ({ status: 500, json: { error: { code: 'stop', message: 'stop here' } } }),
      },
    });
    t = testEnv({ env: { OT_URL: core.url, OT_API_KEY: 'k' } });
    const dir = appDir(t);
    const r = await ot(t, 'apps', 'deploy', dir, '--upload', '--answer', 'name=Ada');
    expect(r.err).toMatch(/stop here/);
    expect(contentType).toBe('application/gzip');
    expect(core.callsTo('POST /apps/install')[0]!.body).toEqual({ source: `upload:${sha}`, kind: 'upload' });
    const listing = spawnSync('tar', ['-tzf', '-'], { input: uploaded! }).stdout.toString('utf8');
    expect(listing.split('\n')).toContain('opentruffle.app.yaml');
  });

  it('passes a git source through for core to fetch', async () => {
    t = testEnv({ env: { OT_URL: 'http://127.0.0.1:1', OT_API_KEY: 'k' } });
    const r = await ot(t, 'apps', 'deploy', 'https://github.com/example/notes-app.git', '--dry-run', '--json');
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({
      ok: true,
      request: { source: 'https://github.com/example/notes-app.git', kind: 'git' },
    });
  });
});

describe('ot apps validate / create', () => {
  it('validates the template and fails on a broken manifest', async () => {
    t = testEnv();
    const dir = appDir(t);
    expect((await ot(t, 'apps', 'validate', dir)).code).toBe(0);
    writeFileSync(join(dir, 'opentruffle.app.yaml'), 'manifest_version: 1\nname: x\n');
    const r = await ot(t, 'apps', 'validate', dir, '--json');
    expect(r.code).toBe(1);
    expect(r.json<{ problems: string[] }>().problems.length).toBeGreaterThan(0);
  });

  it('scaffolds a renamed app that validates', async () => {
    t = testEnv({ env: { OT_TEMPLATES_DIR: resolve(TEMPLATE, '..') } });
    const r = await ot(t, 'apps', 'create', 'weather-desk', '--name', 'Weather Desk', '--template', TEMPLATE);
    expect(r.code).toBe(0);
    const dir = join(t.dir, 'weather-desk');
    expect(existsSync(join(dir, 'weather_desk_app'))).toBe(true);
    expect(existsSync(join(dir, 'hello_app'))).toBe(false);
    const manifest = readFileSync(join(dir, 'opentruffle.app.yaml'), 'utf8');
    expect(manifest).toMatch(/name: "Weather Desk"/);
    expect(manifest).toMatch(/bundle_id: dev\.local\.weather-desk/);
    expect(manifest).toMatch(/weather_desk_app/);
    expect((await ot(t, 'apps', 'validate', dir)).code).toBe(0);
  });
});

describe('ot apps deploy', () => {
  it('drives the install session with the given answers', async () => {
    const base: InstallSession = {
      id: 'sess-1',
      app_id: 'dev.opentruffle.example.hello',
      connection_id: null,
      status: 'awaiting_user',
      step_index: 0,
      step_count: 2,
      step_type: 'text',
      prompt: { type: 'form', fields: [{ id: 'name', label: 'Name', secret: false }] },
      error: null,
    };
    core = await startFakeCore({
      handlers: {
        'POST /apps/install': () => ({ json: base }),
        'POST /apps/install/:session/step': () => ({
          json: {
            ...base,
            status: 'done',
            step_index: 2,
            connection_id: 'conn-1',
            prompt: { type: 'welcome', markdown: '**Hello is connected.**' },
          },
        }),
      },
    });
    t = testEnv({ env: { OT_URL: core.url, OT_API_KEY: 'test-key' } });
    const dir = appDir(t);
    const r = await ot(t, 'apps', 'deploy', dir, '--answer', 'name=Ada', '--json');
    expect(r.code).toBe(0);
    expect(core.callsTo('POST /apps/install')[0]!.body).toEqual({ source: dir, kind: 'local' });
    expect(core.callsTo('POST /apps/install/:session/step')[0]!.body).toEqual({ answers: { name: 'Ada' } });
    expect(r.json()).toMatchObject({ ok: true });
  });
});
