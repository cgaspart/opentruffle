import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  App,
  type AppManifestParsed,
  type AppSource,
  InstallRequest,
  type InstallStepParsed,
} from '@opentruffle/shared';
import { stringify as toYaml } from 'yaml';
import { z } from 'zod';
import { scheduleConnection, unscheduleConnection } from './background.js';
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

/**
 * What stops an in-place update: a new step would need answers (or a sign-in, or to run once)
 * that the existing connections never gave, or the app changes shape in a way its connections
 * cannot follow. Redeploying with replace (uninstall, then install) is the way out.
 */
export function updateBlockers(prev: AppManifestParsed, next: AppManifestParsed, connections: number): string[] {
  const out: string[] = [];
  const known = new Set(prev.install_steps.map(stepKey));
  for (const s of next.install_steps) {
    if (s.type === 'welcome' || known.has(stepKey(s))) continue;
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
    for (const c of conns) rt.supervisor.ensure(c.id);
    throw err;
  }
  if (oldSrc) rmSync(oldSrc, { recursive: true, force: true });
  try {
    writeFileSync(join(rt.appsDir, appId, 'manifest.yaml'), toYaml(next), { mode: 0o600 });
  } catch (err) {
    log.warn('could not write the manifest copy', { app: appId, err: String(err) });
  }

  // 3. The previous locally built image is garbage now (pulled images may be shared: keep them).
  const oldImage = prevRuntime?.image_ref;
  if (oldImage && oldImage !== target.imageRef && oldImage.startsWith('localhost/ot-app-') && rt.runners.podman) {
    await rt.runners.podman
      .removeImage(oldImage)
      .catch((err: unknown) => log.warn('could not remove the old app image', { image: oldImage, err: String(err) }));
  }

  // 4. Restart every connection on the new code and re-list its tools (§4.9: tools/list on update).
  const scheduleChanged = stable(prev.background?.default_schedule) !== stable(next.background?.default_schedule);
  let tools = 0;
  for (const c of rt.repo.connections(appId)) {
    if (!next.background) unscheduleConnection(rt, c.id);
    else if (scheduleChanged || !rt.repo.state(c.id)?.schedule_id) scheduleConnection(rt, c, next.name);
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
