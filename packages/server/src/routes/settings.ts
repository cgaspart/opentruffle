import { routes, SecretKey, type SettingsRepo, SettingsSchema, type SqlDb } from '@opentruffle/shared';
import { Hono } from 'hono';
import type { AuthEnv } from '../auth/index.js';
import { HttpError, readJson } from '../http-util.js';
import type { Secrets } from '../secrets.js';
import { audit } from '../state.js';
import { SystemError, type SystemService } from '../system.js';

export interface SettingsRoutesDeps {
  db: SqlDb;
  settings: SettingsRepo;
  system: SystemService;
  secrets: Secrets;
  now: () => number;
}

const R = routes;

/** The `:key` of a secret route, or 404 for a key that is not a SecretKey. */
function secretKey(raw: string): SecretKey {
  const k = SecretKey.safeParse(raw);
  if (!k.success) {
    throw new HttpError(404, 'unknown_secret', `unknown secret; one of ${SecretKey.options.join(', ')}`);
  }
  return k.data;
}

/**
 * `GET|PUT /settings` and the vault-backed `GET|PUT|DELETE /secrets[/:key]` (SecretKey). Air-gap
 * and remote access go through their system flows (marker, units, Tailscale), not a bare settings
 * write.
 */
export function settingsRoutes(d: SettingsRoutesDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();

  app.get(R['GET /settings'].path, (c) => c.json(d.settings.all()));

  app.put(R['PUT /settings'].path, async (c) => {
    // SettingsPatch: keys the client left out stay out (a PUT is a patch).
    const body = await readJson(c, R['PUT /settings'].body);
    const { airgap, remote, ...rest } = body;
    if (rest.timezone !== undefined) {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: rest.timezone });
      } catch {
        throw new HttpError(400, 'invalid_timezone', `unknown time zone: ${rest.timezone}`);
      }
    }
    try {
      if (airgap !== undefined && airgap !== d.settings.get('airgap')) await d.system.setAirgap(airgap);
      if (remote !== undefined) {
        const cur = d.settings.get('remote');
        if (remote.enabled !== cur.enabled || (remote.login_server ?? null) !== cur.login_server) {
          await d.system.setRemote(remote.enabled, remote.login_server ?? undefined);
        }
      }
    } catch (err) {
      if (err instanceof SystemError) throw new HttpError(err.status, err.code, err.message);
      throw err;
    }
    if (Object.keys(rest).length) d.settings.patch(rest);
    audit(d.db, { now: d.now }, 'user', 'settings.update', null, { keys: Object.keys(body) });
    return c.json(SettingsSchema.parse(d.settings.all()));
  });

  app.get(R['GET /secrets'].path, async (c) => c.json({ secrets: await d.secrets.status() }));

  app.put(R['PUT /secrets/:key'].path, async (c) => {
    const key = secretKey(c.req.param('key'));
    const { value } = await readJson(c, R['PUT /secrets/:key'].body);
    await d.secrets.set(key, value.trim());
    audit(d.db, { now: d.now }, 'user', 'secret.set', key);
    return c.json({ key, set: true });
  });

  app.delete(R['DELETE /secrets/:key'].path, async (c) => {
    const key = secretKey(c.req.param('key'));
    await d.secrets.delete(key);
    audit(d.db, { now: d.now }, 'user', 'secret.deleted', key);
    return c.json({ ok: true as const });
  });

  return app;
}
