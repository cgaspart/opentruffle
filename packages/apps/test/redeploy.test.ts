import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemoryLogger } from '@opentruffle/kernel';
import { AppManifest, JOB_TYPES } from '@opentruffle/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type AppsModule,
  AppUpdateInfo,
  AppUpdateResult,
  createProcessRunner,
  type Exec,
  http,
  InstallError,
  manifestChanges,
  notUpdatable,
  type PodmanRunner,
  updateBlockers,
} from '../src/index.js';
import { apps, type Harness, harness } from './helpers.js';

// `ot apps deploy --update` (§1.6 D9): an installed app gets new code and a new manifest in place,
// keeping its connections, answers, secrets and data.

const log = createMemoryLogger('silent').log;

interface AppFiles {
  version?: string;
  schedule?: string;
  extraSteps?: string[];
  skillText?: string;
  skills?: string[];
  build?: boolean;
  bundle?: string;
  name?: string;
}

function writeApp(dir: string, o: AppFiles = {}) {
  mkdirSync(join(dir, 'skills', 'notes'), { recursive: true });
  writeFileSync(
    join(dir, 'skills', 'notes', 'SKILL.md'),
    `---\nname: notes\ndescription: ${o.skillText ?? 'How to keep notes'}\n---\n\n${o.skillText ?? 'How to keep notes'}\n`,
  );
  if (o.build) writeFileSync(join(dir, 'Containerfile'), 'FROM scratch\n');
  writeFileSync(
    join(dir, 'opentruffle.app.yaml'),
    [
      'manifest_version: 1',
      `bundle_id: ${o.bundle ?? 'dev.example.notes'}`,
      `name: ${o.name ?? 'Notes'}`,
      `version: ${o.version ?? '0.1.0'}`,
      'requires_internet: false',
      'connections: multi',
      ...(o.build ? ['build: { containerfile: Containerfile }'] : []),
      `background: { command: ["true"], default_schedule: ${o.schedule ?? '{ kind: interval, every: 1h }'} }`,
      `skills: [${(o.skills ?? ['skills/notes']).join(', ')}]`,
      'install_steps:',
      '  - { type: text, id: name, label: Name }',
      '  - { type: welcome, markdown: "Hi" }',
      ...(o.extraSteps ?? []),
    ].join('\n'),
  );
}

async function installed(m: AppsModule, source: string, name = 'Ada') {
  const s = await m.install({ source, label: 'Personal' });
  const asking = await m.installer.settled(s.id);
  expect(asking).toMatchObject({ status: 'awaiting_user' });
  await m.installer.answer(s.id, { name });
  const done = (await m.installer.settled(s.id))!;
  expect(done).toMatchObject({ status: 'done', error: null });
  return done.connection_id!;
}

describe('redeploying an installed app in place', () => {
  let h: Harness;
  let m: AppsModule | undefined;
  let dir: string;

  beforeEach(() => {
    h = harness();
    dir = mkdtempSync(join(tmpdir(), 'ot-redeploy-'));
  });
  afterEach(async () => {
    await m?.close();
    m = undefined;
    h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  });

  it('dry-runs, then swaps in the new version keeping the connection, answers and secrets', async () => {
    writeApp(dir);
    m = apps(h, { processRunner: createProcessRunner({ log }) });
    const connectionId = await installed(m, dir);
    const conn = m.repo.connection(connectionId)!;
    const secretsBefore = await m.vault.get(conn.vault_ref!);
    const scheduleBefore = m.repo.state(connectionId)!.schedule_id;
    const skillPath = (
      h.db.prepare('SELECT path FROM skills WHERE app_id = ?').get('dev.example.notes') as { path: string }
    ).path;
    expect(readFileSync(skillPath, 'utf8')).toContain('How to keep notes');

    writeApp(dir, { version: '0.2.0', schedule: '{ kind: interval, every: 30m }', skillText: 'Notes, v2' });

    const dry = AppUpdateResult.parse(await m.installer.update({ source: dir, dry_run: true }));
    expect(dry).toMatchObject({
      app_id: 'dev.example.notes',
      dry_run: true,
      applied: false,
      from_version: '0.1.0',
      to_version: '0.2.0',
      blockers: [],
      connections: 1,
    });
    expect(dry.changes.map((c) => c.field).sort()).toEqual(['background', 'version']);
    // Nothing moved.
    expect(m.repo.app('dev.example.notes')!.version).toBe('0.1.0');

    const before = h.events.length;
    const res = AppUpdateResult.parse(await m.installer.update({ source: dir }));
    expect(res).toMatchObject({ applied: true, dry_run: false, to_version: '0.2.0', connections: 1, tools: 0 });
    expect(res.app).toMatchObject({ id: 'dev.example.notes', version: '0.2.0', source: 'local' });

    // The same connection, with its answers and secrets.
    expect(m.repo.connections('dev.example.notes').map((c) => c.id)).toEqual([connectionId]);
    expect(m.repo.state(connectionId)?.config).toEqual({ name: 'Ada' });
    expect(await m.vault.get(conn.vault_ref!)).toEqual(secretsBefore);
    // The schedule follows the new default; the skill was replaced.
    const scheduleAfter = m.repo.state(connectionId)!.schedule_id;
    expect(scheduleAfter).not.toBe(scheduleBefore);
    expect(h.scheduler.schedules.get(scheduleAfter!)!.spec).toEqual({ kind: 'interval', every: '30m' });
    expect(h.scheduler.schedules.has(scheduleBefore!)).toBe(false);
    const newSkill = h.db.prepare('SELECT path FROM skills WHERE app_id = ?').get('dev.example.notes') as {
      path: string;
    };
    expect(readFileSync(newSkill.path, 'utf8')).toContain('Notes, v2');
    expect(readFileSync(join(h.dataDir, 'apps', 'dev.example.notes', 'manifest.yaml'), 'utf8')).toContain(
      'version: 0.2.0',
    );
    expect(h.events.slice(before)).toContainEqual(
      expect.objectContaining({
        type: 'app.updated',
        payload: { app_id: 'dev.example.notes', from_version: '0.1.0', version: '0.2.0' },
      }),
    );
    expect(h.events.slice(before).some((e) => e.type === 'app.installed')).toBe(false);
    const audit = h.db.prepare('SELECT details FROM audit_log WHERE action = ?').get('app.redeploy') as {
      details: string;
    };
    expect(JSON.parse(audit.details)).toMatchObject({ from: '0.1.0', to: '0.2.0', source: dir });
  });

  it('redeploys from the recorded source when none is given, and reports it in updateInfo', async () => {
    writeApp(dir);
    m = apps(h, { processRunner: createProcessRunner({ log }) });
    await installed(m, dir);
    expect(AppUpdateInfo.parse(m.installer.updateInfo('dev.example.notes'))).toEqual({
      app_id: 'dev.example.notes',
      updatable: true,
      reason: null,
      source: dir,
      kind: 'local',
      runner: 'process',
    });
    expect(m.installer.updateInfo('dev.example.nope')).toBeUndefined();
    writeApp(dir, { version: '0.1.1' });
    const res = await m.installer.update({ app_id: 'dev.example.notes' });
    expect(res).toMatchObject({ applied: true, from_version: '0.1.0', to_version: '0.1.1', source: dir });
  });

  it('refuses new install steps the connections never answered, and changes nothing', async () => {
    writeApp(dir);
    m = apps(h, { processRunner: createProcessRunner({ log }) });
    await installed(m, dir);
    writeApp(dir, {
      version: '0.3.0',
      extraSteps: [
        '  - { type: secret, id: api_key, label: API key }',
        '  - { type: text, id: nickname, label: Nickname, optional: true }',
        '  - { type: bash, scope: install, run: "echo setup" }',
      ],
    });
    const dry = await m.installer.update({ source: dir, dry_run: true });
    expect(dry.blockers).toEqual([
      'new install step "api_key" (secret) needs input the installed connection does not have',
      'new install step "bash" (bash) would not run for the installed app',
    ]);
    const err = await m.installer.update({ source: dir }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InstallError);
    expect(err).toMatchObject({ code: 'conflict', details: { blockers: dry.blockers } });
    expect((err as Error).message).toMatch(/--replace/);
    expect(m.repo.app('dev.example.notes')!.version).toBe('0.1.0');
  });

  it('checks the target: a different bundle id, an app that is not installed', async () => {
    writeApp(dir);
    m = apps(h, { processRunner: createProcessRunner({ log }) });
    await installed(m, dir);
    const other = mkdtempSync(join(tmpdir(), 'ot-redeploy-other-'));
    try {
      writeApp(other, { bundle: 'dev.example.other', name: 'Other' });
      await expect(m.installer.update({ source: other, app_id: 'dev.example.notes' })).rejects.toMatchObject({
        code: 'invalid',
        message: expect.stringMatching(/is the app dev.example.other, not dev.example.notes/),
      });
      await expect(m.installer.update({ source: other })).rejects.toMatchObject({
        code: 'not_found',
        message: expect.stringMatching(/not installed; deploy it without --update first/),
      });
      await expect(m.installer.update({ app_id: 'dev.example.missing' })).rejects.toMatchObject({
        code: 'not_found',
      });
      await expect(m.installer.update({ source: join(other, 'nope') })).rejects.toMatchObject({ code: 'not_found' });
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('puts the old version back when the new one cannot be installed', async () => {
    writeApp(dir);
    m = apps(h, { processRunner: createProcessRunner({ log }) });
    const connectionId = await installed(m, dir);
    const runtimeBefore = m.repo.runtime('dev.example.notes');
    writeApp(dir, { version: '0.4.0', skills: ['skills/notes', 'skills/missing'] });
    await expect(m.installer.update({ source: dir })).rejects.toThrow(/skills\[1\]: skills\/missing is not a folder/);
    expect(m.repo.app('dev.example.notes')).toMatchObject({ version: '0.1.0' });
    expect(m.repo.runtime('dev.example.notes')).toMatchObject({
      runner: runtimeBefore!.runner,
      source_ref: runtimeBefore!.source_ref,
    });
    expect(m.repo.connections('dev.example.notes').map((c) => c.id)).toEqual([connectionId]);
    // A second update is not locked out by the failed one.
    writeApp(dir, { version: '0.4.1' });
    expect((await m.installer.update({ source: dir })).to_version).toBe('0.4.1');
  });

  it('moves a new git checkout into place and leaves no staging behind', async () => {
    const upstream = mkdtempSync(join(tmpdir(), 'ot-redeploy-git-'));
    let clones = 0;
    const exec: Exec = async (cmd, args) => {
      if (cmd === 'git') {
        clones++;
        cpSync(upstream, args.at(-1)!, { recursive: true });
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    try {
      writeApp(upstream);
      m = apps(h, { exec, processRunner: createProcessRunner({ log }) });
      await installed(m, 'https://git.test/notes.git');
      const src = join(h.dataDir, 'apps', 'dev.example.notes', 'src');
      expect(readFileSync(join(src, 'opentruffle.app.yaml'), 'utf8')).toContain('version: 0.1.0');

      writeApp(upstream, { version: '0.2.0' });
      writeFileSync(join(upstream, 'NEW.txt'), 'new file');
      const info = m.installer.updateInfo('dev.example.notes')!;
      expect(info).toMatchObject({ source: 'https://git.test/notes.git', kind: 'git' });
      const res = await m.installer.update({ app_id: 'dev.example.notes' });
      expect(res).toMatchObject({ applied: true, to_version: '0.2.0', source: 'https://git.test/notes.git' });
      expect(clones).toBe(2);
      expect(readFileSync(join(src, 'NEW.txt'), 'utf8')).toBe('new file');
      expect(m.repo.runtime('dev.example.notes')).toMatchObject({ source_dir: src, runner: 'process' });
      expect(readdirSync(join(h.dataDir, 'apps', '.checkout'))).toEqual([]);
      expect(readdirSync(join(h.dataDir, 'apps', 'dev.example.notes')).sort()).toEqual([
        'data',
        'manifest.yaml',
        'src',
      ]);

      // A dry run clones to read the manifest, then cleans up.
      await m.installer.update({ app_id: 'dev.example.notes', dry_run: true });
      expect(readdirSync(join(h.dataDir, 'apps', '.checkout'))).toEqual([]);
    } finally {
      rmSync(upstream, { recursive: true, force: true });
    }
  });

  it('rebuilds a container app with Podman and removes the previous local image', async () => {
    h.cleanup();
    h = harness({ dev: false });
    const builds: string[] = [];
    const removed: string[] = [];
    const podman = {
      kind: 'podman',
      async build(b: { tag: string }) {
        builds.push(b.tag);
        return { id: `id-${builds.length}`, digest: `sha256:${String(builds.length).repeat(64)}`, size: 1 };
      },
      async removeImage(ref: string) {
        removed.push(ref);
      },
      async removeAppContainers() {},
    } as unknown as PodmanRunner;
    writeApp(dir, { build: true, skills: [] });
    m = apps(h, { podmanRunner: podman });
    await installed(m, dir);
    const firstTag = m.repo.runtime('dev.example.notes')!.image_ref!;
    expect(firstTag).toMatch(/^localhost\/ot-app-.*:0-1-0$/);
    expect(m.repo.app('dev.example.notes')).toMatchObject({ source: 'container' });

    writeApp(dir, { build: true, skills: [], version: '0.2.0' });
    const res = await m.installer.update({ source: dir });
    expect(res.applied).toBe(true);
    const runtime = m.repo.runtime('dev.example.notes')!;
    expect(runtime.image_ref).toMatch(/:0-2-0-[0-9a-f]{8}$/);
    expect(runtime.image_ref).not.toBe(firstTag);
    expect(m.repo.app('dev.example.notes')!.image_digest).toBe(`sha256:${'2'.repeat(64)}`);
    expect(removed).toEqual([firstTag]);
  });

  it('builds a same-version redeploy under its own tag, so a failed one keeps the old image', async () => {
    h.cleanup();
    h = harness({ dev: false });
    const builds: string[] = [];
    const removed: string[] = [];
    const podman = {
      kind: 'podman',
      async build(b: { tag: string }) {
        builds.push(b.tag);
        return { id: `id-${builds.length}`, digest: `sha256:${String(builds.length).repeat(64)}`, size: 1 };
      },
      async removeImage(ref: string) {
        removed.push(ref);
      },
      async removeAppContainers() {},
    } as unknown as PodmanRunner;
    writeApp(dir, { build: true, skills: [] });
    m = apps(h, { podmanRunner: podman });
    await installed(m, dir);
    const firstTag = m.repo.runtime('dev.example.notes')!.image_ref!;

    // Same version, new code that fails to install: the old tag still names the old image.
    writeApp(dir, { build: true, skills: ['skills/missing'] });
    await expect(m.installer.update({ source: dir })).rejects.toThrow(/skills\/missing is not a folder/);
    expect(builds).toHaveLength(2);
    expect(builds[1]).toMatch(/:0-1-0-[0-9a-f]{8}$/);
    expect(builds[1]).not.toBe(firstTag);
    expect(m.repo.runtime('dev.example.notes')!.image_ref).toBe(firstTag);
    expect(m.repo.app('dev.example.notes')!.image_digest).toBe(`sha256:${'1'.repeat(64)}`);
    expect(removed).toEqual([builds[1]]);

    // Same version again, and it works: the old image goes.
    writeApp(dir, { build: true, skills: [] });
    expect((await m.installer.update({ source: dir })).applied).toBe(true);
    expect(m.repo.runtime('dev.example.notes')!.image_ref).toBe(builds[2]);
    expect(builds[2]).not.toBe(firstTag);
    expect(removed).toEqual([builds[1], firstTag]);
  });

  it('keeps a disabled app schedule disabled and schedules only connections that are ok', async () => {
    writeApp(dir);
    m = apps(h, { processRunner: createProcessRunner({ log }) });
    const off = await installed(m, dir, 'Ada');
    const pending = await installed(m, dir, 'Bob');
    // The user turned the first connection's schedule off; the second needs to sign in again.
    const offSchedule = m.repo.state(off)!.schedule_id!;
    h.scheduler.schedules.get(offSchedule)!.enabled = false;
    h.db.prepare('UPDATE schedules SET enabled = 0 WHERE id = ?').run(offSchedule);
    h.scheduler.remove(m.repo.state(pending)!.schedule_id!);
    m.repo.patchState(pending, { schedule_id: null });
    m.repo.setStatus(pending, 'needs_auth');
    h.db.prepare('DELETE FROM jobs').run();

    writeApp(dir, { version: '0.2.0', schedule: '{ kind: interval, every: 30m }' });
    expect((await m.installer.update({ source: dir })).applied).toBe(true);

    const next = m.repo.state(off)!.schedule_id!;
    expect(h.scheduler.schedules.get(next)).toMatchObject({ enabled: false, spec: { kind: 'interval', every: '30m' } });
    expect(h.db.prepare('SELECT enabled FROM schedules WHERE id = ?').get(next)).toEqual({ enabled: 0 });
    expect(h.scheduler.schedules.has(offSchedule)).toBe(false);
    expect(m.repo.state(pending)!.schedule_id).toBeNull();
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE type = ?').get(JOB_TYPES.appCycle)).toEqual({ n: 0 });
  });

  it('stops foreground servers again once the new version is committed', async () => {
    writeApp(dir);
    m = apps(h, { processRunner: createProcessRunner({ log }) });
    const connectionId = await installed(m, dir);
    const fg = m.runtime.foreground;
    const restart = fg.restart.bind(fg);
    const seen: string[] = [];
    fg.restart = async (id: string) => {
      seen.push(m!.repo.app('dev.example.notes')!.version);
      return restart(id);
    };
    writeApp(dir, { version: '0.2.0' });
    await m.installer.update({ source: dir });
    expect(seen[0]).toBe('0.1.0');
    expect(seen.at(-1)).toBe('0.2.0');
    expect(m.repo.connections('dev.example.notes').map((c) => c.id)).toEqual([connectionId]);
  });

  it('refuses a changed text step whose new check the stored answers fail', async () => {
    writeApp(dir);
    m = apps(h, { processRunner: createProcessRunner({ log }) });
    await installed(m, dir, 'Ada');
    const withValidator = (re: string) => (yaml: string) =>
      yaml.replace(
        '{ type: text, id: name, label: Name }',
        `{ type: text, id: name, label: Name, validator: "${re}" }`,
      );
    const write = (version: string, edit: (y: string) => string) => {
      writeApp(dir, { version });
      const f = join(dir, 'opentruffle.app.yaml');
      writeFileSync(f, edit(readFileSync(f, 'utf8')));
    };
    write('0.2.0', withValidator('^[a-z]+$'));
    const dry = await m.installer.update({ source: dir, dry_run: true });
    expect(dry.blockers).toEqual([
      'install step "name" (text) checks its answer differently now, and a stored answer does not pass',
    ]);
    await expect(m.installer.update({ source: dir })).rejects.toMatchObject({ code: 'conflict' });
    expect(m.repo.app('dev.example.notes')!.version).toBe('0.1.0');

    write('0.2.1', withValidator('^[A-Z][a-z]+$'));
    expect(await m.installer.update({ source: dir })).toMatchObject({ applied: true, blockers: [] });
  });

  it('serves POST /apps/update and GET /apps/:id/update', async () => {
    writeApp(dir);
    m = apps(h, { processRunner: createProcessRunner({ log }) });
    await installed(m, dir);
    const routes = http({ ...h, apps: m });
    const post = (body: unknown) =>
      routes.request('/apps/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    const info = await routes.request('/apps/dev.example.notes/update');
    expect(info.status).toBe(200);
    expect(AppUpdateInfo.parse(await info.json())).toMatchObject({ updatable: true, source: dir });
    expect((await routes.request('/apps/dev.example.none/update')).status).toBe(404);

    writeApp(dir, { version: '0.2.0' });
    const dry = await post({ source: dir, dry_run: true });
    expect(dry.status).toBe(200);
    expect(AppUpdateResult.parse(await dry.json())).toMatchObject({ dry_run: true, to_version: '0.2.0' });

    expect((await post({ source: 42 })).status).toBe(400);
    const bad = mkdtempSync(join(tmpdir(), 'ot-redeploy-bad-'));
    writeFileSync(join(bad, 'opentruffle.app.yaml'), 'manifest_version: 1\nbundle_id: nope\n');
    const invalid = await post({ source: bad });
    expect(invalid.status).toBe(400);
    expect(((await invalid.json()) as { error: { code: string } }).error.code).toBe('invalid_manifest');
    rmSync(bad, { recursive: true, force: true });

    writeApp(dir, { version: '0.3.0', extraSteps: ['  - { type: secret, id: token, label: Token }'] });
    const blocked = await post({ app_id: 'dev.example.notes', source: dir });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({
      error: { code: 'conflict', details: { blockers: [expect.stringMatching(/"token" \(secret\)/)] } },
    });

    writeApp(dir, { version: '0.3.1' });
    const ok = await post({ app_id: 'dev.example.notes' });
    expect(ok.status).toBe(200);
    expect(AppUpdateResult.parse(await ok.json())).toMatchObject({ applied: true, to_version: '0.3.1' });
    expect(existsSync(dir)).toBe(true);
  });
});

describe('redeploy rules', () => {
  const manifest = (o: Record<string, unknown> = {}) =>
    AppManifest.parse({ manifest_version: 1, bundle_id: 'dev.example.x', name: 'X', ...o });

  it('lists changed fields and install steps', () => {
    const prev = manifest({ install_steps: [{ type: 'text', id: 'a', label: 'A' }] });
    const next = manifest({
      version: '2.0.0',
      network: { egress: ['api.example.com'] },
      install_steps: [
        { type: 'text', id: 'a', label: 'A, renamed' },
        { type: 'welcome', markdown: 'hi' },
      ],
    });
    expect(manifestChanges(prev, next)).toEqual([
      { field: 'version', from: '0.0.0', to: '2.0.0' },
      { field: 'network', from: null, to: { egress: ['api.example.com'] } },
      { field: 'install_steps', from: { removed: [] }, to: { added: ['welcome:welcome'], changed: ['text:a'] } },
    ]);
    expect(manifestChanges(prev, prev)).toEqual([]);
  });

  it('blocks shape changes the connections cannot follow', () => {
    expect(updateBlockers(manifest({ connections: 'multi' }), manifest({ connections: 'single' }), 2)).toEqual([
      'the new version allows a single connection, but 2 are connected',
    ]);
    expect(updateBlockers(manifest({ connections: 'multi' }), manifest({ connections: 'single' }), 1)).toEqual([]);
    expect(
      updateBlockers(manifest(), manifest({ remote_mcp: { url: 'https://mcp.example.com/mcp' } }), 1),
    ).toHaveLength(1);
    expect(
      updateBlockers(
        manifest(),
        manifest({
          install_steps: [{ type: 'oauth', provider: { authorize_url: 'https://a', token_url: 'https://t' } }],
        }),
        3,
      ),
    ).toEqual(['new install step "oauth" (oauth) needs input the installed connections do not have']);
  });

  it('blocks changed steps the stored sign-ins, answers or setup cannot satisfy', () => {
    const oauth = (scopes: string[], token_url = 'https://t') => ({
      type: 'oauth',
      provider: { authorize_url: 'https://a', token_url, scopes },
    });
    const steps = (...s: unknown[]) => manifest({ install_steps: s });
    // More scopes, or another server: sign in again. Fewer scopes: fine.
    expect(updateBlockers(steps(oauth(['read'])), steps(oauth(['read', 'write'])), 1)).toEqual([
      'install step "oauth" (oauth) now asks for more scopes (write): sign in again',
    ]);
    expect(updateBlockers(steps(oauth(['read'])), steps(oauth(['read'], 'https://other')), 1)).toEqual([
      'install step "oauth" (oauth) signs in somewhere else now: sign in again',
    ]);
    expect(updateBlockers(steps(oauth(['read', 'write'])), steps(oauth(['read'])), 1)).toEqual([]);
    const device = (scopes: string[]) => ({
      type: 'device_code',
      provider: { device_authorization_url: 'https://d', token_url: 'https://t', client_id: 'c', scopes },
    });
    expect(updateBlockers(steps(device([])), steps(device(['offline'])), 1)).toHaveLength(1);
    // A setup script that changed would not run again; a new timeout alone is fine.
    expect(updateBlockers(steps({ type: 'bash', run: 'echo 1' }), steps({ type: 'bash', run: 'echo 2' }), 1)).toEqual([
      'install step "bash" (bash) changed what it runs, and it would not run again for the installed app',
    ]);
    expect(
      updateBlockers(steps({ type: 'bash', run: 'echo 1' }), steps({ type: 'bash', run: 'echo 1', timeout_s: 9 }), 1),
    ).toEqual([]);
    // A text step that became required, checked against the stored answers.
    const text = (o: Record<string, unknown> = {}) => ({ type: 'text', id: 'city', label: 'City', ...o });
    const prev = steps(text({ optional: true }));
    expect(updateBlockers(prev, steps(text()), 2, [{ city: 'Oslo' }, {}])).toEqual([
      'install step "city" (text) is required now, but a connection has no answer',
    ]);
    expect(updateBlockers(prev, steps(text()), 2, [{ city: 'Oslo' }, { city: 'Rome' }])).toEqual([]);
    expect(updateBlockers(steps(text()), steps(text({ validator: '^\\d+$' })), 1, [{ city: 'Oslo' }])).toHaveLength(1);
    // Without the stored answers (a preview elsewhere), text checks are left to core.
    expect(updateBlockers(prev, steps(text({ validator: '^\\d+$' })), 1)).toEqual([]);
    // Labels and help text are not blockers.
    expect(updateBlockers(steps(text()), steps(text({ label: 'Town', help: 'where' })), 1, [{ city: 'Oslo' }])).toEqual(
      [],
    );
  });

  it('never redeploys built-in apps or remote MCP servers', () => {
    expect(notUpdatable({ source: 'builtin', name: 'Gmail' })).toMatch(/built in/);
    expect(notUpdatable({ source: 'remote_mcp', name: 'Notion' })).toMatch(/remote MCP server/);
    expect(notUpdatable({ source: 'local', name: 'Mine' })).toBeNull();
    expect(notUpdatable({ source: 'container', name: 'Mine' })).toBeNull();
  });
});
