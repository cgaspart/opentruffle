import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  App,
  type AppManifestParsed,
  type AppSource,
  type Connection,
  InstallRequest,
  type InstallStepParsed,
} from '@opentruffle/shared';
import { stringify as toYaml } from 'yaml';
import { z } from 'zod';
import { backgroundSchedule, scheduleConnection, unscheduleConnection } from './background.js';
import type { AppRuntimeRow, AppsRuntime, RunnerKind } from './connections.js';
import type { ManifestExtensions } from './manifest.js';
import { installSkills } from './skills.js';
import { discoverTools } from './tools.js';

// ---------------------------------------------------------------------------
// Redeploying an installed app in place (§1.6 D9, `truffile deploy --update`): new code and a
// new manifest for an app that keeps its connections, sign-ins, permissions, schedules and data.
// The installer resolves and builds the new source; this module compares the manifests, decides
// whether the update can be applied without asking the user anything, and swaps it in.
//
// Contract gap: the request and response below are not in @opentruffle/shared's route table;
// they are served as package routes (`POST /api/apps/update`, `GET /api/apps/:id/update`).
// ---------------------------------------------------------------------------

export const AppUpdateRequest = z.object({
  /** The new version: same forms as an install source. Default: where the app was installed from. */
  source: z.string().min(1).optional(),
  kind: InstallRequest.shape.kind,
  /** The installed app this must update (required without `source`; checked against the new manifest). */
  app_id: z.string().min(1).optional(),
  /** Resolve the source and report the changes without building or changing anything. */
  dry_run: z.boolean().optional(),
});
export type AppUpdateRequest = z.infer<typeof AppUpdateRequest>;

export const ManifestChange = z.object({ field: z.string(), from: z.unknown(), to: z.unknown() });
export type ManifestChange = z.infer<typeof ManifestChange>;

export const AppUpdateResult = z.object({
  app_id: z.string(),
  dry_run: z.boolean(),
  applied: z.boolean(),
  from_version: z.string(),
  to_version: z.string(),
  /** The source the new version came from (an upload is reported as `upload:<sha256>`). */
  source: z.string(),
  changes: z.array(ManifestChange),
  /** Why the update cannot be applied in place (empty when it can). */
  blockers: z.array(z.string()),
  connections: z.number().int(),
  /** Tools indexed after the update (absent on a dry run). */
  tools: z.number().int().optional(),
  app: App.optional(),
});
export type AppUpdateResult = z.infer<typeof AppUpdateResult>;

export const AppUpdateInfo = z.object({
  app_id: z.string(),
  updatable: z.boolean(),
  /** Why it cannot be redeployed in place, when it cannot. */
  reason: z.string().nullable(),
  /** The source a redeploy uses by default (null: give one). */
  source: z.string().nullable(),
  kind: InstallRequest.shape.kind.nullable(),
  runner: z.string().nullable(),
});
export type AppUpdateInfo = z.infer<typeof AppUpdateInfo>;

/** A built (or pulled) new version, as the installer resolved it. */
export interface UpdateTarget {
  manifest: AppManifestParsed;
  ext: ManifestExtensions;
  source: AppSource;
  runner: RunnerKind;
  sourceRef: string;
  imageRef?: string;
  imageDigest?: string | null;
  sourceDir?: string;
  /** A git or upload checkout waiting in `<apps>/.checkout/`, moved to `<apps>/<id>/src`. */
  staging?: string;
  updateStrategy?: 'catalog' | 'oci' | 'none';
}

/** Why an installed app cannot be redeployed at all (null: it can). */
export function notUpdatable(app: Pick<App, 'source' | 'name'>): string | null {
  if (app.source === 'builtin') return `${app.name} is built in; it updates with opentruffle itself`;
  if (app.source === 'remote_mcp') return `${app.name} is a remote MCP server; there is no code on the box to update`;
  return null;
}

const MANIFEST_FIELDS = [
  'name',
  'version',
  'description',
  'icon',
  'phosphor_icon',
  'image',
  'build',
  'connections',
  'foreground',
  'background',
  'remote_mcp',
  'permissions_default',
  'network',
  'skills',
  'categories',
  'homepage',
  'requires_internet',
] as const satisfies readonly (keyof AppManifestParsed)[];

const stable = (v: unknown) => JSON.stringify(v ?? null);
const stepKey = (s: InstallStepParsed) => `${s.type}:${s.id}`;

/** What differs between the installed manifest and the new one (install steps by id). */
export function manifestChanges(prev: AppManifestParsed, next: AppManifestParsed): ManifestChange[] {
  const out: ManifestChange[] = [];
  for (const f of MANIFEST_FIELDS) {
    if (stable(prev[f]) !== stable(next[f])) out.push({ field: f, from: prev[f] ?? null, to: next[f] ?? null });
  }
  const before = new Map(prev.install_steps.map((s) => [stepKey(s), stable(s)]));
  const after = new Map(next.install_steps.map((s) => [stepKey(s), stable(s)]));
  const added = [...after.keys()].filter((k) => !before.has(k));
  const removed = [...before.keys()].filter((k) => !after.has(k));
  const changed = [...after.keys()].filter((k) => before.has(k) && before.get(k) !== after.get(k));
  if (added.length || removed.length || changed.length) {
    out.push({ field: 'install_steps', from: { removed }, to: { added, changed } });
  }
  return out;
}

type StepOf<T extends InstallStepParsed['type']> = Extract<InstallStepParsed, { type: T }>;

/** Scopes a step asks for that its previous version did not. */
const newScopes = (prev: readonly string[], next: readonly string[]) => next.filter((x) => !prev.includes(x));

/** Does this regular expression accept the value? (An invalid one accepts nothing.) */
const matches = (re: string, value: string) => {
  try {
    return new RegExp(re).test(value);
  } catch {
    return false;
  }
};

/**
 * Why a step that kept its id cannot reuse what the installed connections stored for it (null: it
 * can). `answers` are the connections' stored text answers; without them (a preview on another
 * machine) only the changes that never depend on them are checked.
 */
function changedStepBlocker(
  before: InstallStepParsed,
  after: InstallStepParsed,
  answers: readonly Record<string, unknown>[] | undefined,
): string | null {
  const id = `"${after.id}" (${after.type})`;
  switch (after.type) {
    case 'oauth': {
      const p = (before as StepOf<'oauth'>).provider;
      const n = after.provider;
      const added = newScopes(p.scopes, n.scopes);
      if (added.length) return `install step ${id} now asks for more scopes (${added.join(', ')}): sign in again`;
      if (
        p.authorize_url !== n.authorize_url ||
        p.token_url !== n.token_url ||
        p.client_id !== n.client_id ||
        Boolean(p.discover) !== Boolean(n.discover)
      ) {
        return `install step ${id} signs in somewhere else now: sign in again`;
      }
      return null;
    }
    case 'device_code': {
      const p = (before as StepOf<'device_code'>).provider;
      const n = after.provider;
      const added = newScopes(p.scopes, n.scopes);
      if (added.length) return `install step ${id} now asks for more scopes (${added.join(', ')}): sign in again`;
      if (
        p.device_authorization_url !== n.device_authorization_url ||
        p.token_url !== n.token_url ||
        p.client_id !== n.client_id
      ) {
        return `install step ${id} signs in somewhere else now: sign in again`;
      }
      return null;
    }
    case 'bash':
      return (before as StepOf<'bash'>).run !== after.run
        ? `install step ${id} changed what it runs, and it would not run again for the installed app`
        : null;
    case 'text': {
      if (!answers) return null;
      const stored = answers.map((a) => a[after.id]);
      const missing = stored.filter((v) => typeof v !== 'string' || v === '').length;
      if (!after.optional && missing) {
        return `install step ${id} is required now, but ${missing === 1 ? 'a connection has' : `${missing} connections have`} no answer`;
      }
      const re = after.validator;
      if (re !== undefined && re !== (before as StepOf<'text'>).validator) {
        const bad = stored.filter((v) => typeof v === 'string' && v !== '' && !matches(re, v)).length;
        if (bad) {
          return `install step ${id} checks its answer differently now, and ${bad === 1 ? 'a stored answer does' : `${bad} stored answers do`} not pass`;
        }
      }
      return null;
    }
    case 'files':
      return (before as StepOf<'files'>).dest !== after.dest
        ? `install step ${id} puts its files somewhere else now (${after.dest}), where the installed connections have none`
        : null;
    case 'browser_login': {
      const b = before as StepOf<'browser_login'>;
      return b.url !== after.url || b.profile !== after.profile
        ? `install step ${id} signs in to a different site or profile now: sign in again`
        : null;
    }
    default:
      return null;
  }
}

/**
 * What stops an in-place update: a new or changed step would need answers (or a sign-in, or to
 * run once) that the existing connections never gave, or the app changes shape in a way its
 * connections cannot follow. Redeploying with replace (uninstall, then install) is the way out.
 * `answers` are the connections' stored text answers (when known), to check changed text steps.
 */
export function updateBlockers(
  prev: AppManifestParsed,
  next: AppManifestParsed,
  connections: number,
  answers?: readonly Record<string, unknown>[],
): string[] {
  const out: string[] = [];
  const known = new Map(prev.install_steps.map((s) => [stepKey(s), s]));
  for (const s of next.install_steps) {
    if (s.type === 'welcome') continue;
    const before = known.get(stepKey(s));
    if (before) {
      if (stable(before) === stable(s)) continue;
      const why = changedStepBlocker(before, s, answers);
      if (why) out.push(why);
      continue;
    }
    if (s.type === 'text' && s.optional) continue;
    out.push(
      s.type === 'bash'
        ? `new install step "${s.id}" (bash) would not run for the installed app`
        : `new install step "${s.id}" (${s.type}) needs input the installed ${connections === 1 ? 'connection does' : 'connections do'} not have`,
    );
  }
  if (Boolean(prev.remote_mcp) !== Boolean(next.remote_mcp)) {
    out.push(
      next.remote_mcp
        ? 'the new version is a remote MCP server, not local code'
        : 'the app stops being a remote MCP server',
    );
  }
  if (next.connections === 'single' && prev.connections === 'multi' && connections > 1) {
    out.push(`the new version allows a single connection, but ${connections} are connected`);
  }
  return out;
}

/** The default source of a redeploy: where the app was installed from, when that can be read again. */
export function defaultUpdateSource(
  app: Pick<App, 'source' | 'name'>,
  runtime: AppRuntimeRow | undefined,
  detect: (source: string) => NonNullable<InstallRequest['kind']> | 'builtin',
): { source: string | null; kind: InstallRequest['kind'] | null; reason: string | null } {
  const why = notUpdatable(app);
  if (why) return { source: null, kind: null, reason: why };
  const ref = runtime?.source_ref ?? null;
  if (!ref) return { source: null, kind: null, reason: 'the install source was not recorded; give the new source' };
  const kind = runtime?.install_config.update_strategy === 'catalog' ? 'catalog' : detect(ref);
  if (kind === 'upload') {
    return {
      source: null,
      kind: null,
      reason: 'it was uploaded; upload the new version (`ot apps deploy <dir> --update`)',
    };
  }
  if (kind === 'builtin' || kind === 'remote_mcp') return { source: null, kind: null, reason: notUpdatable(app) };
  if (kind === 'local' && !existsSync(ref)) {
    return { source: null, kind: null, reason: `${ref} no longer exists; give the new source` };
  }
  return { source: ref, kind, reason: null };
}

/**
 * Swap a resolved new version in: stop the app's processes, move a staged checkout into place,
 * rewrite the app and runtime rows, skills and manifest copy, then restart every connection and
 * re-list its tools. The rows and source folder are restored when anything before the restart
 * fails; connections, secrets, permissions and data are never touched.
 */
export async function applyUpdate(
  rt: AppsRuntime,
  appId: string,
  target: UpdateTarget,
): Promise<{ app: App; tools: number; connections: number }> {
  const log = rt.deps.log.child({ pkg: 'apps', part: 'redeploy' });
  const app = rt.repo.app(appId);
  if (!app) throw new Error(`app ${appId} is not installed`);
  const prevRuntime = rt.repo.runtime(appId);
  const prev = app.manifest;
  const next = target.manifest;
  const conns = rt.repo.connections(appId);

  // 1. Nothing of the old version may keep running from files that are about to move.
  for (const c of conns) {
    await rt.supervisor.stop(c.id);
    await rt.foreground.restart(c.id);
  }

  // 2. A staged git/upload checkout replaces <apps>/<id>/src (the old one is kept until the rows are in).
  const dest = join(rt.appsDir, appId, 'src');
  let sourceDir = target.sourceDir;
  let oldSrc: string | undefined;
  let moved = false;
  if (target.staging) {
    mkdirSync(join(rt.appsDir, appId), { recursive: true, mode: 0o700 });
    if (existsSync(dest)) {
      oldSrc = `${dest}.old-${randomBytes(4).toString('hex')}`;
      renameSync(dest, oldSrc);
    }
    renameSync(target.staging, dest);
    moved = true;
    if (!sourceDir || sourceDir === target.staging) sourceDir = dest;
  }

  try {
    rt.db.transaction(() => {
      rt.repo.updateApp(appId, {
        name: next.name,
        version: next.version,
        manifest: next,
        image_digest: target.imageDigest ?? null,
        source: target.source,
      });
      rt.repo.upsertRuntime({
        app_id: appId,
        runner: target.runner,
        source_ref: target.sourceRef,
        image_ref: target.imageRef ?? null,
        source_dir: sourceDir ?? null,
        install_config: {
          ...(target.ext.foregroundCommand ? { foreground_command: target.ext.foregroundCommand } : {}),
          explicit_permission: target.ext.explicitPermission,
          ...(target.updateStrategy ? { update_strategy: target.updateStrategy } : {}),
        },
        ...(target.imageDigest ? { latest_digest: target.imageDigest } : {}),
      });
    })();
    await installSkills(rt, appId, next, {
      ...(sourceDir ? { dir: sourceDir } : {}),
      ...(target.imageRef ? { image: target.imageRef } : {}),
    });
  } catch (err) {
    // Put the old version back exactly as it was.
    rt.db.transaction(() => {
      rt.repo.updateApp(appId, {
        name: app.name,
        version: app.version,
        manifest: prev,
        image_digest: app.image_digest,
        source: app.source,
      });
      if (prevRuntime) rt.repo.upsertRuntime(prevRuntime);
    })();
    if (moved) {
      rmSync(dest, { recursive: true, force: true });
      if (oldSrc) renameSync(oldSrc, dest);
    }
    await installSkills(rt, appId, prev, {
      ...(prevRuntime?.source_dir ? { dir: prevRuntime.source_dir } : {}),
      ...(prevRuntime?.image_ref ? { image: prevRuntime.image_ref } : {}),
    }).catch((e: unknown) => log.warn('restoring app skills failed', { app: appId, err: String(e) }));
    // A server may have started on the new rows before they were put back.
    for (const c of conns) {
      await rt.foreground.restart(c.id).catch(() => undefined);
      rt.supervisor.ensure(c.id);
    }
    // The new build is not used by anything now (each redeploy builds under its own tag).
    await removeLocalImage(rt, target.imageRef, prevRuntime?.image_ref, log);
    throw err;
  }
  if (oldSrc) rmSync(oldSrc, { recursive: true, force: true });
  try {
    writeFileSync(join(rt.appsDir, appId, 'manifest.yaml'), toYaml(next), { mode: 0o600 });
  } catch (err) {
    log.warn('could not write the manifest copy', { app: appId, err: String(err) });
  }

  // 3. The previous locally built image is garbage now (pulled images may be shared: keep them).
  await removeLocalImage(rt, prevRuntime?.image_ref, target.imageRef, log);

  // 4. Restart every connection on the new code and re-list its tools (§4.9: tools/list on update).
  // A tool call between step 1 and the commit may have started a server on the old rows: stop
  // it again now, so nothing (tool discovery above all) talks to the old version.
  const scheduleChanged = stable(prev.background?.default_schedule) !== stable(next.background?.default_schedule);
  let tools = 0;
  for (const c of rt.repo.connections(appId)) {
    await rt.foreground.restart(c.id);
    await rt.supervisor.restart(c.id);
    if (!next.background) unscheduleConnection(rt, c.id);
    else if (scheduleChanged || !rt.repo.state(c.id)?.schedule_id) rescheduleConnection(rt, c, next.name);
    if (c.status === 'ok') {
      try {
        tools += (await discoverTools(rt, c.id)).length;
      } catch (err) {
        log.warn('tool discovery after redeploy failed', { connection: c.id, err: String(err) });
      }
    }
    rt.supervisor.ensure(c.id);
  }

  rt.repo.audit('user', 'app.redeploy', appId, {
    from: app.version,
    to: next.version,
    source: target.sourceRef,
    image: target.imageRef ?? null,
  });
  rt.deps.bus.emit('app.installed', { app_id: appId, version: next.version, connection_id: null });
  log.info('app redeployed', { app: appId, from: app.version, to: next.version });
  const updated = rt.repo.apps().find((a) => a.id === appId) ?? rt.repo.app(appId)!;
  return { app: updated, tools, connections: conns.length };
}

/** Remove a locally built app image unless it is the one still in use (pulled images may be shared: kept). */
async function removeLocalImage(
  rt: AppsRuntime,
  image: string | null | undefined,
  inUse: string | null | undefined,
  log: AppsRuntime['deps']['log'],
): Promise<void> {
  if (!image || image === inUse || !image.startsWith('localhost/ot-app-') || !rt.runners.podman) return;
  await rt.runners.podman
    .removeImage(image)
    .catch((err: unknown) => log.warn('could not remove an app image', { image, err: String(err) }));
}

/**
 * Point a connection's app schedule at the new version's default_schedule. The scheduler has no
 * in-place update, so the schedule is recreated with the user's `enabled` choice carried over,
 * and no extra cycle is started. A connection without a schedule gets one only when it is ok
 * (one that needs sign-in, errored or is disabled is scheduled when it is reconnected).
 */
function rescheduleConnection(rt: AppsRuntime, conn: Connection, appName: string): void {
  const existing = rt.repo.state(conn.id)?.schedule_id ?? null;
  const row = existing
    ? rt.db.prepare<{ enabled: number }>('SELECT enabled FROM schedules WHERE id = ?').get(existing)
    : undefined;
  if (!existing || !row) {
    if (conn.status === 'ok') scheduleConnection(rt, conn, appName);
    else if (existing) rt.repo.patchState(conn.id, { schedule_id: null });
    return;
  }
  const spec = backgroundSchedule(rt, conn.app_id);
  if (!spec) return;
  try {
    rt.deps.scheduler.remove(existing);
  } catch {
    // already gone
  }
  const schedule = rt.deps.scheduler.create({
    name: `${appName} (${conn.label})`,
    spec,
    action: { type: 'app_cycle', connection_id: conn.id },
    owner: 'app',
    app_id: conn.app_id,
    enabled: row.enabled === 1,
  });
  rt.repo.patchState(conn.id, { schedule_id: schedule.id });
}
