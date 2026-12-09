import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  App,
  AppManifestParsed,
  AppSource,
  Connection,
  InstallRequest,
  InstallStepParsed,
  ManifestChange,
  ScheduleSpec,
} from '@opentruffle/shared';
import { stringify as toYaml } from 'yaml';
import { backgroundSchedule, scheduleConnection, unscheduleConnection } from './background.js';
import type { AppRuntimeRow, AppsRuntime, RunnerKind } from './connections.js';
import { isSafeValidatorRegex, type ManifestExtensions } from './manifest.js';
import { commitPreparedSkills, installSkills, type PreparedSkills, prepareSkills } from './skills.js';
import { discoverTools } from './tools.js';

// ---------------------------------------------------------------------------
// Redeploying an installed app in place (§1.6 D9, `truffile deploy --update`): new code and a
// new manifest for an app that keeps its connections, sign-ins, permissions, schedules and data.
// The installer resolves and builds the new source; this module compares the manifests, decides
// whether the update can be applied without asking the user anything, and swaps it in.
//
// Contract: @opentruffle/shared apps.ts (AppUpdateRequest, AppUpdateResult, AppUpdateInfo), served
// as `POST /apps/update` and `GET /apps/:id/update`. A redeploy emits `app.updated`.
// ---------------------------------------------------------------------------

export {
  AppUpdateInfo,
  AppUpdateRequest,
  AppUpdateResult,
  ManifestChange,
} from '@opentruffle/shared';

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
  /** The catalog entry's `unofficial` flag (catalog sources only); other sources fall back to the manifest. */
  unofficial?: boolean;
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

/** Does this regular expression accept the value? (An unsafe or invalid one accepts nothing.) */
const matches = (re: string, value: string) => {
  if (!isSafeValidatorRegex(re) || value.length > 4096) return false;
  try {
    return new RegExp(re).test(value);
  } catch {
    return false;
  }
};

/** Key-order-independent JSON for optional string-map comparisons (treats {} as null). */
const normRecord = (r?: Record<string, string>) => {
  if (!r) return null;
  const keys = Object.keys(r).sort();
  return keys.length ? JSON.stringify(keys.map((k) => [k, r[k]])) : null;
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
  if (before.scope !== after.scope) {
    return `install step ${id} changed scope (${before.scope} to ${after.scope}): reinstall required`;
  }
  switch (after.type) {
    case 'oauth': {
      const b = before as StepOf<'oauth'>;
      const p = b.provider;
      const n = after.provider;
      const added = newScopes(p.scopes, n.scopes);
      if (added.length) return `install step ${id} now asks for more scopes (${added.join(', ')}): sign in again`;
      if (
        p.authorize_url !== n.authorize_url ||
        p.token_url !== n.token_url ||
        p.client_id !== n.client_id ||
        Boolean(p.discover) !== Boolean(n.discover) ||
        normRecord(p.extra_params) !== normRecord(n.extra_params) ||
        b.pkce !== after.pkce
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
    case 'secret': {
      const b = before as StepOf<'secret'>;
      if (b.label.trim().toLowerCase() !== after.label.trim().toLowerCase()) {
        return `install step ${id} asks for a different secret now (${after.label}): reinstall required`;
      }
      return null;
    }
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

  // 2. Validate skills before moving files or committing DB, then swap staging and commit rows.
  const dest = join(rt.appsDir, appId, 'src');
  let sourceDir = target.sourceDir;
  let oldSrc: string | undefined;
  let movedOld = false;
  let movedNew = false;
  let dbCommitted = false;
  let skillsCommitted = false;
  let preparedSkills: PreparedSkills | null = null;

  try {
    const preSkillDir = target.staging ?? sourceDir;
    preparedSkills = await prepareSkills(rt, appId, next, {
      ...(preSkillDir ? { dir: preSkillDir } : {}),
      ...(target.imageRef ? { image: target.imageRef } : {}),
    });

    if (target.staging) {
      mkdirSync(join(rt.appsDir, appId), { recursive: true, mode: 0o700 });
      if (existsSync(dest)) {
        oldSrc = `${dest}.old-${randomBytes(4).toString('hex')}`;
        renameSync(dest, oldSrc);
        movedOld = true;
      }
      renameSync(target.staging, dest);
      movedNew = true;
      if (!sourceDir || sourceDir === target.staging) sourceDir = dest;
    }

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
          ...(target.unofficial !== undefined ? { unofficial: target.unofficial } : {}),
        },
        latest_digest: target.imageDigest ?? null,
      });
    })();
    dbCommitted = true;

    skillsCommitted = true;
    commitPreparedSkills(rt, appId, preparedSkills, sourceDir);
  } catch (err) {
    // Put the old version back exactly as it was.
    if (dbCommitted) {
      rt.db.transaction(() => {
        rt.repo.updateApp(appId, {
          name: app.name,
          version: app.version,
          manifest: prev,
          image_digest: app.image_digest,
          source: app.source,
        });
        if (prevRuntime) {
          rt.repo.upsertRuntime({
            ...prevRuntime,
            latest_digest: prevRuntime.latest_digest,
            checked_at: prevRuntime.checked_at,
          });
        }
      })();
    }
    if (movedNew) {
      rmSync(dest, { recursive: true, force: true });
    }
    if (movedOld && oldSrc && existsSync(oldSrc)) {
      renameSync(oldSrc, dest);
    }
    if (skillsCommitted) {
      await installSkills(rt, appId, prev, {
        ...(prevRuntime?.source_dir ? { dir: prevRuntime.source_dir } : {}),
        ...(prevRuntime?.image_ref ? { image: prevRuntime.image_ref } : {}),
      }).catch((e: unknown) => log.warn('restoring app skills failed', { app: appId, err: String(e) }));
    }
    // A server may have started on the new rows before they were put back.
    for (const c of conns) {
      await rt.foreground.restart(c.id).catch(() => undefined);
      rt.supervisor.ensure(c.id);
    }
    // The new build is not used by anything now (each redeploy builds under its own tag).
    await removeLocalImage(rt, target.imageRef, prevRuntime?.image_ref, log);
    throw err;
  } finally {
    preparedSkills?.cleanup();
  }
  if (oldSrc) rmSync(oldSrc, { recursive: true, force: true });
  try {
    writeFileSync(join(rt.appsDir, appId, 'manifest.yaml'), toYaml(next), { mode: 0o600 });
  } catch (err) {
    log.warn('could not write the manifest copy', { app: appId, err: String(err) });
  }

  // 3. Restart every connection on the new code and re-list its tools (§4.9: tools/list on update).
  // A tool call between step 1 and the commit may have started a server on the old rows: stop
  // it again now, so nothing (tool discovery above all) talks to the old version.
  const scheduleChanged = stable(prev.background?.default_schedule) !== stable(next.background?.default_schedule);
  const liveConns = rt.repo.connections(appId);
  let tools = 0;
  for (const c of liveConns) {
    await rt.foreground.restart(c.id);
    await rt.supervisor.restart(c.id);
    if (!next.background) unscheduleConnection(rt, c.id);
    else if (scheduleChanged || !rt.repo.state(c.id)?.schedule_id) {
      rescheduleConnection(rt, c, next.name, prev.background?.default_schedule);
    }
    if (c.status === 'ok') {
      try {
        tools += (await discoverTools(rt, c.id)).length;
      } catch (err) {
        log.warn('tool discovery after redeploy failed', { connection: c.id, err: String(err) });
      }
    }
    rt.supervisor.ensure(c.id);
  }

  // 4. Remove the previous locally built image only after the new connections are up (pulled images may be shared).
  await removeLocalImage(rt, prevRuntime?.image_ref, target.imageRef, log);

  rt.repo.audit('user', 'app.redeploy', appId, {
    from: app.version,
    to: next.version,
    source: target.sourceRef,
    image: target.imageRef ?? null,
  });
  rt.deps.bus.emit('app.updated', { app_id: appId, from_version: app.version, version: next.version });
  log.info('app redeployed', { app: appId, from: app.version, to: next.version });
  const updated = rt.repo.apps().find((a) => a.id === appId) ?? rt.repo.app(appId)!;
  return { app: updated, tools, connections: liveConns.length };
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
 * and no extra cycle is started. If the user customized the schedule's spec away from the previous
 * manifest's default_schedule, keep their customized schedule intact. A connection without a
 * schedule gets one only when it is ok (one that needs sign-in, errored or is disabled is
 * scheduled when it is reconnected).
 */
function rescheduleConnection(
  rt: AppsRuntime,
  conn: Connection,
  appName: string,
  prevDefaultSchedule?: ScheduleSpec | null,
): void {
  const existing = rt.repo.state(conn.id)?.schedule_id ?? null;
  const row = existing
    ? rt.db.prepare<{ enabled: number; spec: string }>('SELECT enabled, spec FROM schedules WHERE id = ?').get(existing)
    : undefined;
  if (!existing || !row) {
    if (conn.status === 'ok') scheduleConnection(rt, conn, appName);
    else if (existing) rt.repo.patchState(conn.id, { schedule_id: null });
    return;
  }
  const spec = backgroundSchedule(rt, conn.app_id);
  if (!spec) return;
  if (prevDefaultSchedule) {
    try {
      const existingSpec = JSON.parse(row.spec) as ScheduleSpec;
      if (stable(existingSpec) !== stable(prevDefaultSchedule)) {
        // User customized their schedule spec: preserve it (and its enabled state).
        return;
      }
    } catch {
      // Unparseable spec: replace with the new default.
    }
  }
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
