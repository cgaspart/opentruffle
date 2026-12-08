import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readManifestDir } from '@opentruffle/apps';
import type { App, InstallSession } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { EXIT } from '../src/exit.js';
import { type FakeCore, type Handler, ot, startFakeCore, type TestEnv, testEnv } from './helpers.js';

// `ot apps deploy --update` / `--replace` (§1.6 D9, `truffile deploy --update/--replace`).

const TEMPLATE = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../templates/app-python');
const APP_ID = 'dev.opentruffle.example.hello';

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

/** The template app as core lists it once installed. */
function installed(p: Partial<App> = {}): App {
  return {
    id: APP_ID,
    name: 'Hello',
    version: '0.1.0',
    source: 'local',
    manifest: readManifestDir(TEMPLATE).manifest,
    image_digest: null,
    enabled: true,
    installed_at: 1,
    updated_at: 1,
    connection_count: 2,
    ...p,
  };
}

interface UpdateCall {
  body: Record<string, unknown>;
}

/** A core with GET /apps, the update package route and (optionally) install routes. */
async function setup(
  o: {
    apps?: App[];
    update?: (body: Record<string, unknown>) => { status: number; json: unknown };
    handlers?: Partial<Record<import('@opentruffle/shared').RouteKey, Handler>>;
    apiKey?: string;
  } = {},
) {
  const updates: UpdateCall[] = [];
  core = await startFakeCore({
    ...(o.apiKey ? { apiKey: o.apiKey } : {}),
    handlers: { 'GET /apps': () => ({ json: { apps: o.apps ?? [installed()] } }), ...o.handlers },
    extra: async (req: IncomingMessage, res: ServerResponse, raw: Buffer) => {
      if (req.method !== 'POST' || req.url !== '/api/apps/update') return false;
      const body = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      updates.push({ body });
      const out = o.update?.(body) ?? {
        status: 200,
        json: {
          app_id: APP_ID,
          dry_run: Boolean(body.dry_run),
          applied: !body.dry_run,
          from_version: '0.1.0',
          to_version: '0.2.0',
          source: String(body.source),
          changes: [{ field: 'version', from: '0.1.0', to: '0.2.0' }],
          blockers: [],
          connections: 2,
          ...(body.dry_run ? {} : { tools: 3 }),
        },
      };
      res.writeHead(out.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out.json));
      return true;
    },
  });
  return updates;
}

const bump = (dir: string, edit: (yaml: string) => string = (y) => y) => {
  const f = join(dir, 'opentruffle.app.yaml');
  writeFileSync(f, edit(readFileSync(f, 'utf8').replace('version: 0.1.0', 'version: 0.2.0')));
};

describe('ot apps deploy --update', () => {
  it('redeploys a local directory in place', async () => {
    const updates = await setup();
    t = testEnv({ env: { OT_URL: core!.url, OT_API_KEY: 'test-key' } });
    const dir = appDir(t);
    bump(dir);
    const r = await ot(t, 'apps', 'deploy', dir, '--update');
    expect(r.code).toBe(EXIT.ok);
    expect(updates.map((u) => u.body)).toEqual([{ source: dir, kind: 'local', app_id: APP_ID }]);
    expect(r.out).toMatch(/updated dev\.opentruffle\.example\.hello 0\.1\.0 → 0\.2\.0/);
    expect(r.out).toMatch(/version\s+0\.1\.0 → 0\.2\.0/);
    expect(r.out).toMatch(/kept 2 connections with their sign-ins and data; 3 tools indexed/);
    expect(core!.callsTo('POST /apps/install')).toHaveLength(0);
  });

  it('previews a local update without sending anything', async () => {
    const updates = await setup();
    t = testEnv({ env: { OT_URL: core!.url, OT_API_KEY: 'test-key' } });
    const dir = appDir(t);
    bump(dir, (y) =>
      y.replace('  - type: welcome', '  - type: text\n    id: city\n    label: Which city?\n  - type: welcome'),
    );
    let r = await ot(t, 'apps', 'deploy', dir, '--update', '--dry-run', '--json');
    expect(r.code).toBe(EXIT.error);
    expect(updates).toHaveLength(0);
    expect(r.json()).toMatchObject({
      dry_run: true,
      update: true,
      ok: false,
      app_id: APP_ID,
      from_version: '0.1.0',
      to_version: '0.2.0',
      blockers: [expect.stringMatching(/new install step "city" \(text\) needs input/)],
      problems: [],
    });

    r = await ot(t, 'apps', 'deploy', dir, '--update', '-n');
    expect(r.out).toMatch(/Dry run: would update/);
    expect(r.out).toMatch(/install_steps\s+added text:city/);
    expect(r.out).toMatch(/redeploy with --replace/);
  });

  it('says when the app is not installed yet', async () => {
    await setup({ apps: [] });
    t = testEnv({ env: { OT_URL: core!.url, OT_API_KEY: 'test-key' } });
    const r = await ot(t, 'apps', 'deploy', appDir(t), '--update', '--dry-run', '--json');
    expect(r.code).toBe(EXIT.error);
    expect(r.json<{ problems: string[] }>().problems).toEqual([
      `${APP_ID} is not installed; deploy it without --update`,
    ]);
  });

  it('asks core to preview a git source', async () => {
    const updates = await setup();
    t = testEnv({ env: { OT_URL: core!.url, OT_API_KEY: 'test-key' } });
    const src = 'https://github.com/example/hello.git';
    const r = await ot(t, 'apps', 'deploy', src, '--update', '--dry-run', '--json');
    expect(r.code).toBe(EXIT.ok);
    expect(updates[0]!.body).toEqual({ source: src, kind: 'git', dry_run: true });
    expect(r.json()).toMatchObject({ ok: true, app_id: APP_ID, to_version: '0.2.0' });
  });

  it('turns a 409 into the blockers and a hint to --replace', async () => {
    await setup({
      update: () => ({
        status: 409,
        json: {
          error: {
            code: 'conflict',
            message: 'cannot update in place',
            details: { blockers: ['new install step "city" (text) needs input'], changes: [] },
          },
        },
      }),
    });
    t = testEnv({ env: { OT_URL: core!.url, OT_API_KEY: 'test-key' } });
    const dir = appDir(t);
    let r = await ot(t, 'apps', 'deploy', dir, '--update');
    expect(r.code).toBe(EXIT.error);
    expect(r.err).toMatch(/✗ new install step "city"/);
    expect(r.err).toMatch(/redeploy with --replace/);
    r = await ot(t, 'apps', 'deploy', dir, '--update', '--json');
    expect(r.json()).toMatchObject({
      ok: false,
      error: { details: { blockers: ['new install step "city" (text) needs input'] } },
    });
  });

  it('uploads the directory to a core on another machine', async () => {
    const sha = 'b'.repeat(64);
    const updates = await setup({
      apiKey: 'k',
      handlers: {
        'POST /apps/bundles': (r) => ({
          status: 201,
          json: {
            source: `upload:${sha}`,
            kind: 'upload',
            sha256: sha,
            bytes: r.rawBody.length,
            files: 3,
            bundle_id: APP_ID,
            version: '0.2.0',
          },
        }),
      },
    });
    t = testEnv({ env: { OT_URL: core!.url, OT_API_KEY: 'k' } });
    const r = await ot(t, 'apps', 'deploy', appDir(t), '--update', '--upload', '--json');
    expect(r.code).toBe(EXIT.ok);
    expect(updates[0]!.body).toEqual({ source: `upload:${sha}`, kind: 'upload', app_id: APP_ID });
    expect(r.json()).toMatchObject({ ok: true, applied: true, source: `upload:${sha}` });
  });

  it('reports a box without the update route', async () => {
    core = await startFakeCore({});
    t = testEnv({ env: { OT_URL: core.url, OT_API_KEY: 'test-key' } });
    const r = await ot(t, 'apps', 'deploy', appDir(t), '--update');
    expect(r.code).toBe(EXIT.error);
    expect(r.err).toMatch(/cannot redeploy apps \(no \/apps\/update\); update opentruffle on the box/);
  });

  it('refuses flags that only make sense for a new install', async () => {
    t = testEnv({ env: { OT_URL: 'http://127.0.0.1:1', OT_API_KEY: 'k' } });
    const dir = appDir(t);
    expect((await ot(t, 'apps', 'deploy', dir, '--update', '--replace')).code).toBe(EXIT.usage);
    expect((await ot(t, 'apps', 'deploy', dir, '--update', '--answer', 'name=Ada')).code).toBe(EXIT.usage);
    expect((await ot(t, 'apps', 'deploy', dir, '-u', '--label', 'Work')).code).toBe(EXIT.usage);
  });
});

describe('ot apps deploy --replace', () => {
  const session: InstallSession = {
    id: 'sess-1',
    app_id: APP_ID,
    connection_id: 'conn-9',
    status: 'done',
    step_index: 2,
    step_count: 2,
    step_type: null,
    prompt: { type: 'welcome', markdown: '**Hello is connected.**' },
    error: null,
  };
  const handlers = {
    'DELETE /apps/:id': () => ({ json: { ok: true } }),
    'POST /apps/install': () => ({ json: session }),
  } satisfies Partial<Record<import('@opentruffle/shared').RouteKey, Handler>>;

  it('uninstalls the installed app (keeping data), then installs the new version', async () => {
    await setup({ handlers });
    t = testEnv({ env: { OT_URL: core!.url, OT_API_KEY: 'test-key' } });
    const dir = appDir(t);
    const r = await ot(t, 'apps', 'deploy', dir, '--replace', '--yes', '--answer', 'name=Ada');
    expect(r.code).toBe(EXIT.ok);
    const del = core!.callsTo('DELETE /apps/:id');
    expect(del).toHaveLength(1);
    expect(del[0]!.params).toEqual({ id: APP_ID });
    expect(del[0]!.query.get('purge_data')).toBe('false');
    expect(core!.callsTo('POST /apps/install')[0]!.body).toEqual({ source: dir, kind: 'local' });
    // The uninstall happens before the install.
    expect(core!.calls.map((c) => c.key).filter((k) => k !== 'GET /apps')).toEqual([
      'DELETE /apps/:id',
      'POST /apps/install',
    ]);
    expect(r.err).toMatch(/uninstalled dev\.opentruffle\.example\.hello 0\.1\.0/);
  });

  it('needs --yes without a terminal, and honours a "no"', async () => {
    await setup({ handlers });
    t = testEnv({ env: { OT_URL: core!.url, OT_API_KEY: 'test-key' } });
    const dir = appDir(t);
    let r = await ot(t, 'apps', 'deploy', dir, '--replace', '--answer', 'name=Ada');
    expect(r.code).toBe(EXIT.usage);
    expect(r.err).toMatch(/confirm with --yes/);
    t.deps.io = { ...t.io, prompt: async () => 'n' };
    r = await ot(t, 'apps', 'deploy', dir, '--replace', '--answer', 'name=Ada');
    expect(r.code).toBe(EXIT.error);
    expect(r.err).toMatch(/cancelled/);
    expect(core!.callsTo('DELETE /apps/:id')).toHaveLength(0);
    expect(core!.callsTo('POST /apps/install')).toHaveLength(0);
  });

  it('just installs when the app is not there yet, and never replaces a built-in', async () => {
    await setup({ apps: [], handlers });
    t = testEnv({ env: { OT_URL: core!.url, OT_API_KEY: 'test-key' } });
    const dir = appDir(t);
    let r = await ot(t, 'apps', 'deploy', dir, '--replace', '--answer', 'name=Ada');
    expect(r.code).toBe(EXIT.ok);
    expect(r.err).toMatch(/is not installed yet; installing it/);
    expect(core!.callsTo('DELETE /apps/:id')).toHaveLength(0);
    await core!.close();

    await setup({ apps: [installed({ source: 'builtin' })], handlers });
    t.deps.env.OT_URL = core!.url;
    r = await ot(t, 'apps', 'deploy', dir, '--replace', '--yes', '--answer', 'name=Ada');
    expect(r.code).toBe(EXIT.error);
    expect(r.err).toMatch(/built in and cannot be replaced/);
  });

  const refuse = (message: string) => () => ({
    status: 400,
    json: { error: { code: 'invalid', message } },
  });

  it('replaces a remote MCP server without asking the update route', async () => {
    const id = 'mcp.com.notion.mcp';
    const updates = await setup({
      apps: [installed({ id, name: 'Notion', source: 'remote_mcp' })],
      update: refuse('a remote MCP server has no code on the box to redeploy'),
      handlers: { ...handlers, 'POST /apps/install': () => ({ json: { ...session, app_id: id } }) },
    });
    t = testEnv({ env: { OT_URL: core!.url, OT_API_KEY: 'test-key' } });
    const src = 'https://mcp.notion.com/mcp';
    const r = await ot(t, 'apps', 'deploy', src, '--replace', '--yes');
    expect(r.code).toBe(EXIT.ok);
    expect(updates).toHaveLength(0);
    expect(core!.callsTo('DELETE /apps/:id')[0]!.params).toEqual({ id });
    expect(core!.callsTo('POST /apps/install')[0]!.body).toEqual({ source: src, kind: 'remote_mcp' });
  });

  it('replaces a catalog preset the update route will not redeploy', async () => {
    const id = 'com.example.remote';
    const entry = {
      bundle_id: id,
      name: 'Remote',
      description: 'a remote MCP preset',
      version: '1.0.0',
      manifest_url: 'https://catalog.example/remote.yaml',
      categories: [],
      builtin: false,
    };
    const updates = await setup({
      apps: [installed({ id, name: 'Remote', source: 'remote_mcp' })],
      update: refuse(`${id} in the catalog has no container image to redeploy`),
      handlers: {
        ...handlers,
        'GET /apps/catalog': () => ({ json: { apps: [entry] } }),
        'POST /apps/install': () => ({ json: { ...session, app_id: id } }),
      },
    });
    t = testEnv({ env: { OT_URL: core!.url, OT_API_KEY: 'test-key' } });
    const r = await ot(t, 'apps', 'deploy', id, '--replace', '--yes');
    expect(r.code).toBe(EXIT.ok);
    expect(updates.map((u) => u.body)).toEqual([{ source: id, kind: 'catalog', dry_run: true }]);
    expect(core!.callsTo('GET /apps/catalog')[0]!.query.get('q')).toBe(id);
    expect(core!.callsTo('DELETE /apps/:id')[0]!.params).toEqual({ id });
    expect(core!.callsTo('POST /apps/install')).toHaveLength(1);
  });

  it('replaces a catalog app on a box without the update route', async () => {
    const id = 'com.example.remote';
    core = await startFakeCore({
      handlers: {
        ...handlers,
        'GET /apps': () => ({ json: { apps: [installed({ id, name: 'Remote', source: 'container' })] } }),
        'POST /apps/install': () => ({ json: { ...session, app_id: id } }),
      },
    });
    t = testEnv({ env: { OT_URL: core.url, OT_API_KEY: 'test-key' } });
    const r = await ot(t, 'apps', 'deploy', id, '--replace', '--yes');
    expect(r.code).toBe(EXIT.ok);
    expect(core.callsTo('DELETE /apps/:id')[0]!.params).toEqual({ id });
    expect(core.callsTo('POST /apps/install')).toHaveLength(1);
  });

  it('installs a git source as new when the update route cannot say which app it is', async () => {
    const updates = await setup({
      update: () => ({ status: 501, json: { error: { code: 'not_supported', message: 'no redeploys here' } } }),
      handlers,
    });
    t = testEnv({ env: { OT_URL: core!.url, OT_API_KEY: 'test-key' } });
    const r = await ot(t, 'apps', 'deploy', 'https://github.com/example/hello.git', '--replace', '--yes');
    expect(r.code).toBe(EXIT.ok);
    expect(updates).toHaveLength(1);
    expect(r.err).toMatch(/the app is not installed yet; installing it/);
    expect(core!.callsTo('DELETE /apps/:id')).toHaveLength(0);
    expect(core!.callsTo('POST /apps/install')).toHaveLength(1);
  });

  it('marks a dry run as a replace', async () => {
    t = testEnv({ env: { OT_URL: 'http://127.0.0.1:1', OT_API_KEY: 'k' } });
    const r = await ot(t, 'apps', 'deploy', appDir(t), '--replace', '--dry-run', '--answer', 'name=Ada');
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toMatch(/would uninstall dev\.opentruffle\.example\.hello first \(its data stays\), if installed/);
  });
});
