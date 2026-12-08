import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { Readable } from 'node:stream';
import {
  type BackupFile,
  type BackupResult,
  type ExportResult,
  LogsQuery,
  type RestoreOutcome,
  type RestoreRequest,
  type RestoreResult,
  routes,
  type SettingsRepo,
  type SqlDb,
} from '@opentruffle/shared';
import { Hono } from 'hono';
import type { AuthEnv } from '../auth/index.js';
import type { ExportDownloads } from '../backup.js';
import { HttpError, readJson, readQuery } from '../http-util.js';
import { RestoreError } from '../restore.js';
import { audit } from '../state.js';
import { caFingerprint, SystemError, type SystemService } from '../system.js';
import { UpdateError, type Updates } from '../updates.js';

export interface SystemRoutesDeps {
  db: SqlDb;
  settings: SettingsRepo;
  system: SystemService;
  updates: Updates;
  backup: () => Promise<BackupResult>;
  exportData: () => Promise<ExportResult>;
  downloads: ExportDownloads;
  /** `GET /system/backups` (absent: an empty list). */
  listBackups?: () => BackupFile[];
  /** `GET /system/backups` `last_restore` (absent: null). */
  lastRestore?: () => RestoreOutcome | null;
  /** `POST /system/restore` (absent: 501). */
  restore?: (req: RestoreRequest) => Promise<RestoreResult>;
  now: () => number;
}

const R = routes;

/**
 * Server extras beside the contract's routes (contract gaps; session auth like every `/api`
 * route not in the table): a forced release check, an on-demand download and the disk figure.
 */
export const SYSTEM_EXTRA_ROUTES = {
  updatesCheck: { method: 'POST', path: '/system/updates/check' },
  updatesDownload: { method: 'POST', path: '/system/updates/download' },
  storage: { method: 'GET', path: '/system/storage' },
} as const;

const UPDATE_ERROR_STATUS: Record<UpdateError['code'], 409 | 501 | 502> = {
  not_staged: 409,
  no_update: 409,
  no_assets: 409,
  airgap: 409,
  download_unsupported: 501,
  check_failed: 502,
  apply_failed: 502,
};

function rethrow(err: unknown): never {
  if (err instanceof SystemError) throw new HttpError(err.status, err.code, err.message);
  if (err instanceof RestoreError) throw new HttpError(err.status, err.code, err.message);
  if (err instanceof UpdateError) throw new HttpError(UPDATE_ERROR_STATUS[err.code], err.code, err.message);
  throw err;
}

/** `/system/*` (§3.4 System). */
export function systemRoutes(d: SystemRoutesDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  const { system } = d;
  const log = (action: string, target?: string, details?: unknown) =>
    audit(d.db, { now: d.now }, 'user', action, target, details);

  app.get(R['GET /system/status'].path, async (c) => c.json(await system.status()));

  app.get(R['GET /system/profile'].path, (c) => c.json({ profile: system.profile() }));

  app.put(R['PUT /system/profile'].path, async (c) => {
    const body = await readJson(c, R['PUT /system/profile'].body);
    try {
      const r = system.setProfile(body.profile);
      r.done.catch(() => {});
      log('system.profile', body.profile);
    } catch (err) {
      rethrow(err);
    }
    return c.json({ profile: body.profile }, 202);
  });

  app.post(R['POST /system/airgap'].path, async (c) => {
    const body = await readJson(c, R['POST /system/airgap'].body);
    try {
      const out = await system.setAirgap(body.on);
      log('system.airgap', body.on ? 'on' : 'off');
      return c.json(out);
    } catch (err) {
      rethrow(err);
    }
  });

  app.get(R['GET /system/airgap/verify'].path, async (c) => c.json(await system.verifyAirgap()));

  app.get(R['GET /system/remote'].path, async (c) => c.json(await system.remoteStatus()));

  app.post(R['POST /system/remote'].path, async (c) => {
    const body = await readJson(c, R['POST /system/remote'].body);
    try {
      const out = await system.setRemote(body.on, body.login_server);
      log('system.remote', body.on ? 'on' : 'off');
      return c.json(out);
    } catch (err) {
      rethrow(err);
    }
  });

  app.get(R['GET /system/updates'].path, (c) => c.json(d.updates.status()));

  app.post(R['POST /system/updates/apply'].path, async (c) => {
    try {
      const info = await d.updates.requestApply();
      log('system.update_apply', info.latest ?? undefined, { downloading: info.downloading });
      return c.json(info, 202);
    } catch (err) {
      rethrow(err);
    }
  });

  // "Check now" (Settings → System, `ot update check`): asks GitHub even when the daily check is
  // off, since the owner asked; never in air-gap.
  app.post(SYSTEM_EXTRA_ROUTES.updatesCheck.path, async (c) => {
    if (d.settings.get('airgap')) throw new HttpError(409, 'airgap', 'update checks are off in air-gap mode');
    try {
      await d.updates.check({ force: true });
    } catch (err) {
      if (err instanceof UpdateError) rethrow(err);
      throw new HttpError(502, 'check_failed', `the release check failed: ${(err as Error).message}`);
    }
    return c.json(d.updates.status());
  });

  app.post(SYSTEM_EXTRA_ROUTES.updatesDownload.path, async (c) => {
    try {
      const info = await d.updates.startDownload();
      log('system.update_download', info.latest ?? undefined);
      return c.json(info, 202);
    } catch (err) {
      rethrow(err);
    }
  });

  app.get(SYSTEM_EXTRA_ROUTES.storage.path, (c) => {
    try {
      return c.json(system.storage());
    } catch (err) {
      rethrow(err);
    }
  });

  app.post(R['POST /system/backup'].path, async (c) => c.json(await d.backup()));

  app.post(R['POST /system/export'].path, async (c) => {
    const out = await d.exportData();
    log('system.export', basename(out.path));
    return c.json(out);
  });

  app.get(R['GET /system/exports/:token'].path, (c) => {
    const path = d.downloads.take(c.req.param('token'));
    if (!path) throw new HttpError(404, 'not_found', 'this download link has expired');
    const size = statSync(path).size;
    return new Response(Readable.toWeb(createReadStream(path)) as ReadableStream, {
      headers: {
        'content-type': 'application/zstd',
        'content-length': String(size),
        'content-disposition': `attachment; filename="${basename(path)}"`,
        'cache-control': 'no-store',
      },
    });
  });

  app.get(R['GET /system/backups'].path, (c) =>
    c.json({ backups: d.listBackups?.() ?? [], last_restore: d.lastRestore?.() ?? null }),
  );

  app.post(R['POST /system/restore'].path, async (c) => {
    const body = await readJson(c, R['POST /system/restore'].body);
    if (!d.restore) throw new HttpError(501, 'not_supported', 'restore is not available here (use: ot restore)');
    try {
      const out = await d.restore(body);
      log('system.restore', out.backup.name, { extras: out.extras });
      return c.json(out, 202);
    } catch (err) {
      rethrow(err);
    }
  });

  app.get(R['GET /system/logs'].path, async (c) => {
    const q = readQuery(c, LogsQuery);
    try {
      return c.json(await system.logs(q.tail, q.unit));
    } catch (err) {
      rethrow(err);
    }
  });

  app.get(R['GET /system/lan/ca.crt'].path, () => {
    // Public (auth 'none'): a client bootstraps trust from it before it can sign in. It is only a
    // certificate; clients pin it by the SHA-256 fingerprint the owner confirms (RemoteStatus
    // `lan_ca_sha256`, shown in Settings → Remote and by `ot status` / `ot remote status`), never
    // by having downloaded it; `ot login --ca-fingerprint` pins only the one certificate checked.
    const path = system.lanCaPath();
    if (!existsSync(path)) throw new HttpError(404, 'not_found', 'no LAN certificate authority on this box');
    const pem = readFileSync(path);
    let sha256: string | null = null;
    try {
      sha256 = caFingerprint(pem);
    } catch {
      // not a parseable certificate: served as is, without the informational header
    }
    return new Response(pem, {
      headers: {
        'content-type': 'application/x-x509-ca-cert',
        'content-disposition': 'attachment; filename="opentruffle-ca.crt"',
        ...(sha256 ? { 'x-ot-ca-sha256': sha256 } : {}),
        'cache-control': 'no-store',
      },
    });
  });

  app.post(R['POST /system/factory-reset'].path, async (c) => {
    const body = await readJson(c, R['POST /system/factory-reset'].body);
    log('system.factory_reset', body.keep_models ? 'keep-models' : 'all');
    try {
      await system.factoryReset(body.keep_models);
    } catch (err) {
      rethrow(err);
    }
    return c.json({ ok: true as const }, 202);
  });

  return app;
}
