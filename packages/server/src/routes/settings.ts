import { routes, type Settings, type SettingsRepo, SettingsSchema, type SqlDb } from '@opentruffle/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthEnv } from '../auth/index.js';
import { HttpError, readJson } from '../http-util.js';
import { isSecretKey, SECRET_KEYS, type Secrets } from '../secrets.js';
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
const SecretValue = z.object({ value: z.string().min(1).max(4096) });

/**
 * `GET|PUT /settings`, plus the vault-backed secret routes Settings needs (outside the contract):
 *   GET    /secrets            {secrets: {key, set}[]}
 *   PUT    /secrets/:key       {value}  -> {key, set: true}
 *   DELETE /secrets/:key       -> {ok: true}
 * Air-gap and remote access go through their system flows (marker, units, Tailscale), not a bare
 * settings write.
 */
export function settingsRoutes(d: SettingsRoutesDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();

  app.get(R['GET /settings'].path, (c) => c.json(d.settings.all()));

  app.put(R['PUT /settings'].path, async (c) => {
    const parsed = (await readJson(c, R['PUT /settings'].body)) as Partial<Settings>;
    // The body schema is `SettingsSchema.partial()`, whose fields keep their `.default()`s: zod
    // fills every key the client left out with its default. A PUT is a patch, so keep only the
    // keys that were actually sent (Hono caches the body, so reading it again is free).
    const sent = await c.req.json<Record<string, unknown>>().catch(() => ({}));
    const body = Object.fromEntries(
      Object.entries(parsed).filter(([k]) => Object.hasOwn(sent ?? {}, k)),
    ) as Partial<Settings>;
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

  app.get('/secrets', async (c) => c.json({ secrets: await d.secrets.status() }));

  app.put('/secrets/:key', async (c) => {
    const key = c.req.param('key');
    if (!isSecretKey(key))
      throw new HttpError(404, 'unknown_secret', `unknown secret; one of ${Object.keys(SECRET_KEYS).join(', ')}`);
    const { value } = await readJson(c, SecretValue);
    await d.secrets.set(key, value.trim());
    audit(d.db, { now: d.now }, 'user', 'secret.set', key);
    return c.json({ key, set: true });
  });

  app.delete('/secrets/:key', async (c) => {
    const key = c.req.param('key');
    if (!isSecretKey(key)) throw new HttpError(404, 'unknown_secret', 'unknown secret');
    await d.secrets.delete(key);
    audit(d.db, { now: d.now }, 'user', 'secret.deleted', key);
    return c.json({ ok: true as const });
  });

  return app;
}
