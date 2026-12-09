import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AppManifest, type AppManifestParsed, JOB_TYPES, type JobCtx } from '@opentruffle/shared';
import { stringify as toYaml } from 'yaml';
import type { Catalog } from './catalog.js';
import { type AppsRuntime, withAppLock } from './connections.js';
import { imageRepository, isValidOciRef, SHA256_DIGEST_RE } from './manifest.js';
import { installSkills } from './skills.js';
import { discoverTools } from './tools.js';

// ---------------------------------------------------------------------------
// App updates (§6.4 "App updates", A8, O6): daily digest check, then pull, then restart the
// container. Catalog apps follow the digest pinned in the signed index; apps installed from an
// OCI tag follow the tag. A Home card announces each update.
// ---------------------------------------------------------------------------

export interface UpdateOutcome {
  app_id: string;
  from: string | null;
  to: string;
  version: string;
}

export interface Updater {
  /** Check every container app; apply updates when `apply` (default true). */
  check(o?: { apply?: boolean; signal?: AbortSignal }): Promise<UpdateOutcome[]>;
}

export const updateCardKey = (appId: string) => `app-update:${appId}`;

export function createUpdater(rt: AppsRuntime, catalog: Catalog): Updater {
  const log = rt.deps.log.child({ pkg: 'apps', part: 'updater' });

  const apply = async (
    appId: string,
    next: {
      imageRef: string;
      digest: string;
      manifest?: AppManifestParsed;
      unofficial?: boolean;
      fromCatalog?: boolean;
    },
  ): Promise<UpdateOutcome | null> =>
    withAppLock(rt, appId, async () => {
      const app = rt.repo.app(appId);
      const runtime = rt.repo.runtime(appId);
      if (!app || !runtime) return null;
      const manifest = next.manifest ?? AppManifest.parse(app.manifest);
      manifest.image = next.imageRef;
      const installConfig = { ...runtime.install_config };
      if (next.unofficial !== undefined) installConfig.unofficial = next.unofficial;
      else if (next.fromCatalog) delete installConfig.unofficial;
      rt.db.transaction(() => {
        rt.repo.updateApp(appId, {
          version: manifest.version,
          manifest,
          image_digest: next.digest,
          name: manifest.name,
        });
        rt.repo.upsertRuntime({
          ...runtime,
          image_ref: next.imageRef,
          install_config: installConfig,
          latest_digest: next.digest,
        });
      })();
      try {
        writeFileSync(join(rt.appsDir, appId, 'manifest.yaml'), toYaml(manifest), { mode: 0o600 });
      } catch {
        // the copy on disk is informational
      }
      await installSkills(rt, appId, manifest, { image: next.imageRef }).catch((err: unknown) =>
        log.warn('updating app skills failed', { app: appId, err: String(err) }),
      );
      for (const c of rt.repo.connections(appId)) {
        await rt.foreground.restart(c.id);
        await rt.supervisor.restart(c.id);
        if (c.status === 'ok') {
          await discoverTools(rt, c.id).catch((err: unknown) =>
            log.warn('tool discovery after update failed', { connection: c.id, err: String(err) }),
          );
        }
      }
      rt.repo.audit('system', 'app.update', appId, {
        from: app.image_digest,
        to: next.digest,
        version: manifest.version,
      });
      try {
        rt.deps.cards.upsert({
          kind: 'text',
          app_id: appId,
          title: `${manifest.name} updated`,
          body: `Now on version ${manifest.version}.`,
          data: {
            markdown: `**${manifest.name}** was updated to ${manifest.version} and restarted.`,
            icon: 'ArrowCircleUp',
          },
          priority: 20,
          dedupe_key: updateCardKey(appId),
          expires_at: rt.deps.clock.now() + 3 * 24 * 3600_000,
        });
      } catch (err) {
        log.warn('update card failed', { err: String(err) });
      }
      return { app_id: appId, from: app.image_digest, to: next.digest, version: manifest.version };
    });

  return {
    async check(o = {}) {
      const podman = rt.runners.podman;
      if (!podman || rt.deps.settings.get('airgap')) return [];
      const out: UpdateOutcome[] = [];
      for (const app of rt.repo.apps()) {
        if (o.signal?.aborted) break;
        const runtime = rt.repo.runtime(app.id);
        if (app.source !== 'container' || runtime?.runner !== 'podman' || !runtime.source_ref) continue;
        const strategy = runtime.install_config.update_strategy;
        if (strategy === 'none') continue;
        try {
          const isCatalogId = strategy === 'catalog' || /^[a-z0-9]+(\.[a-z0-9-]+)+$/.test(runtime.source_ref);
          if (isCatalogId) {
            const entry = await catalog.find(runtime.source_ref);
            // Never fall through from a catalog bundle id to `podman.pull()` when offline or delisted.
            if (!entry || entry.builtin) continue;
            rt.repo.markChecked(app.id, entry.digest ?? null);
            if (
              !entry.digest ||
              !SHA256_DIGEST_RE.test(entry.digest) ||
              entry.digest === app.image_digest ||
              entry.digest === runtime.latest_digest
            ) {
              continue;
            }
            if (o.apply === false) {
              out.push({ app_id: app.id, from: app.image_digest, to: entry.digest, version: entry.version });
              continue;
            }
            const loaded = await catalog.manifest(entry);
            await podman.pull(loaded.manifest.image!, o.signal ? { signal: o.signal } : {});
            // Record the catalog's pinned digest (may be a multi-arch manifest list digest) so
            // comparing `entry.digest === app.image_digest` next run does not loop daily.
            const digest = entry.digest;
            const outcome = await apply(app.id, {
              imageRef: `${imageRepository(loaded.manifest.image!)}@${digest}`,
              digest,
              manifest: loaded.manifest,
              fromCatalog: true,
              ...(entry.unofficial !== undefined ? { unofficial: entry.unofficial } : {}),
            });
            if (outcome) out.push(outcome);
            continue;
          }
          // Skip locally built images, local paths, git URLs, digest-pinned refs, and non-OCI refs.
          if (
            runtime.image_ref?.startsWith('localhost/ot-app-') ||
            runtime.source_ref.startsWith('localhost/ot-app-') ||
            runtime.source_ref.includes('@sha256:') ||
            /^(file:\/\/|\/|\.\.?\/|~\/|git\+|git@|ssh:\/\/|https?:\/\/)/.test(runtime.source_ref) ||
            !isValidOciRef(runtime.source_ref)
          ) {
            continue;
          }
          // Installed from an OCI reference: follow its tag (a digest-pinned reference never changes).
          const info = await podman.pull(runtime.source_ref, o.signal ? { signal: o.signal } : {});
          rt.repo.markChecked(app.id, info.digest);
          if (!info.digest || info.digest === app.image_digest) continue;
          if (o.apply === false) {
            out.push({ app_id: app.id, from: app.image_digest, to: info.digest, version: app.version });
            continue;
          }
          const outcome = await apply(app.id, {
            imageRef: `${imageRepository(runtime.source_ref)}@${info.digest}`,
            digest: info.digest,
          });
          if (outcome) out.push(outcome);
        } catch (err) {
          log.warn('app update check failed', { app: app.id, err: String(err) });
        }
      }
      if (out.length) log.info('apps updated', { apps: out.map((u) => u.app_id) });
      return out;
    },
  };
}

/** Daily run time of the update check (after the 03:30 backup, §4.8). */
export const UPDATE_CHECK_TIME = '04:45';

/**
 * Make sure the daily `owner:'system'` schedule that enqueues `JOB_TYPES.appUpdateCheck` exists
 * (§6.4 "App updates: daily digest check"). Idempotent across restarts: it looks for the row the
 * scheduler persisted. Returns the schedule id.
 */
export function ensureUpdateSchedule(rt: AppsRuntime): string | null {
  try {
    const existing = rt.db
      .prepare<{ id: string }>(
        "SELECT id FROM schedules WHERE owner = 'system' AND json_extract(action, '$.type') = 'job' AND json_extract(action, '$.job') = ? LIMIT 1",
      )
      .get(JOB_TYPES.appUpdateCheck);
    if (existing) return existing.id;
    const s = rt.deps.scheduler.create({
      name: 'App updates',
      spec: { kind: 'times', run_times: [UPDATE_CHECK_TIME] },
      action: { type: 'job', job: JOB_TYPES.appUpdateCheck },
      owner: 'system',
      app_id: null,
    });
    return s.id;
  } catch (err) {
    rt.deps.log.warn('could not schedule the daily app update check', { err: String(err) });
    return null;
  }
}

export function registerUpdateJob(rt: AppsRuntime, updater: Updater): void {
  rt.deps.jobs.register(JOB_TYPES.appUpdateCheck, async (_payload: unknown, ctx: JobCtx) => {
    ctx.extendLease(60 * 60_000);
    return updater.check({ signal: ctx.signal });
  });
}
