import { existsSync, readdirSync, rmSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { join, resolve, sep } from 'node:path';
import {
  type ApiError,
  type BrowserApi,
  type BrowserDeps,
  type CreateBrowser,
  DATA_SUBDIRS,
  type EventBus,
  type ToolProvider,
} from '@opentruffle/shared';
import { Hono } from 'hono';
import { storeAttachment } from './attachments.js';
import { type BrowserDriver, checkProfile, ensureControlToken, PROFILE_RE, vncToken } from './driver.js';
import { createHttpDriver } from './http-driver.js';
import { browserToolProvider } from './tools.js';
import type { HostLookup } from './urls.js';
import { createVncRoutes, createVncUpgradeHandler } from './vnc.js';

export * from './agent-browser.js';
export * from './attachments.js';
export * from './container/server.js';
export * from './driver.js';
export * from './http-driver.js';
export * from './tools.js';
export * from './urls.js';
export * from './vnc.js';

/**
 * Vault record holding credentials for `{{secret:key}}` in browser_type: `browser.<profile>`,
 * shaped `{ origins: ["https://www.amctheatres.com"], username: "…", password: "…" }`. The values
 * are only typed into a text field of a page on one of `origins` (see BrowserCredentials).
 */
export const browserVaultRef = (profile: string) => `browser.${profile}`;
/** Control token shared with the ot-browser container, on the profiles volume. */
export const CONTROL_TOKEN_FILE = '.control-token';

export interface BrowserOptions {
  /** Default: the ot-browser container's control server at config.engines.browser_url. */
  driver?: BrowserDriver;
  /** Default `<data_dir>/browser-profiles`. */
  profilesDir?: string;
  /** Default `<data_dir>/blobs/sha256`. */
  blobsDir?: string;
  fetch?: typeof fetch;
  /** Host name resolution for the URL checks (default: dns.lookup). */
  lookup?: HostLookup;
}

export type BrowserModuleDeps = BrowserDeps & BrowserOptions;

export interface BrowserModule extends BrowserApi {
  readonly driver: BrowserDriver;
  readonly provider: ToolProvider;
  /** The sign-in page for a profile, optionally opening `url` (absolute when public_url is set). */
  loginUrl(profile: string, url?: string): string;
  /** Profiles with stored browser data. */
  profiles(): string[];
  /** Close the profile's browser and delete its data (signs out of every site in it). */
  deleteProfile(profile: string): Promise<boolean>;
  /** The websockify token of the noVNC stream (derived from the control token). */
  vncToken(): string;
  /**
   * The noVNC WebSocket proxy for the core HTTP server's `upgrade` event, with the stream token
   * filled in. `authorize` is the server's session check.
   */
  upgradeHandler(o: {
    authorize: (req: IncomingMessage) => boolean | Promise<boolean>;
    path?: string;
  }): ReturnType<typeof createVncUpgradeHandler>;
}

const instances = new WeakMap<EventBus, BrowserModule>();

/**
 * The local browser (§4.10, A16): agent-browser + Chromium in the ot-browser container, one
 * persistent profile per site or account, sign-in through noVNC, and the browser_* tools.
 */
export const createBrowser = ((deps: BrowserModuleDeps): BrowserModule => {
  const existing = instances.get(deps.bus);
  if (existing) return existing;
  const log = deps.log.child({ pkg: 'browser' });
  const profilesDir = resolve(deps.profilesDir ?? join(deps.config.data_dir, DATA_SUBDIRS.browserProfiles));
  const blobsDir = deps.blobsDir ?? join(deps.config.data_dir, DATA_SUBDIRS.blobs);
  let token: string | null = null;
  const controlToken = () => {
    token ??= ensureControlToken(join(profilesDir, CONTROL_TOKEN_FILE));
    return token;
  };
  const driver =
    deps.driver ??
    createHttpDriver({
      baseUrl: deps.config.engines.browser_url,
      token: controlToken,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    });
  const publicBase = deps.config.server.public_url?.replace(/\/+$/, '') ?? '';

  const vncUrl = (profile: string) => `/api/browser/vnc?${new URLSearchParams({ profile: checkProfile(profile) })}`;
  const loginUrl = (profile: string, url?: string) => {
    const q = new URLSearchParams({ profile: checkProfile(profile), ...(url ? { url } : {}) });
    return `${publicBase}/api/browser/vnc?${q.toString()}`;
  };

  const module: BrowserModule = {
    driver,
    vncUrl,
    loginUrl,
    vncToken: () => vncToken(controlToken()),
    upgradeHandler: (u) =>
      createVncUpgradeHandler({
        novncUrl: deps.config.engines.novnc_url,
        authorize: u.authorize,
        token: () => vncToken(controlToken()),
        ...(u.path ? { path: u.path } : {}),
        log,
      }),
    async close(profile) {
      await driver.close(profile);
    },
    profiles() {
      if (!existsSync(profilesDir)) return [];
      return readdirSync(profilesDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && PROFILE_RE.test(d.name))
        .map((d) => d.name)
        .sort();
    },
    async deleteProfile(profile) {
      checkProfile(profile);
      const dir = resolve(profilesDir, profile);
      if (!dir.startsWith(profilesDir + sep) || !existsSync(dir)) return false;
      await driver.close(profile).catch((err) => log.warn('could not close the browser before deleting', { err }));
      rmSync(dir, { recursive: true, force: true });
      await deps.vault?.delete(browserVaultRef(profile)).catch(() => {});
      log.info('browser profile deleted', { profile });
      return true;
    },
    provider: browserToolProvider({
      driver,
      airgap: () => deps.settings.get('airgap'),
      loginUrl,
      saveScreenshot: async (png, page) => {
        const o = {
          mime: 'image/png',
          filename: `screenshot-${page.profile}-${deps.clock.now()}.png`,
          caption: `Screenshot of ${page.title || page.url}`,
        };
        // The shared AttachmentWriter (agent's store) when composed; direct blob + row standalone.
        if (deps.attachments) {
          const meta = await deps.attachments.put(png, o);
          return { id: meta.id, mime: meta.mime, bytes: meta.bytes };
        }
        return storeAttachment(deps.db, deps.clock, blobsDir, png, o);
      },
      secrets: async (profile) => (deps.vault ? deps.vault.get(browserVaultRef(profile)) : null),
      ...(deps.lookup ? { lookup: deps.lookup } : {}),
    }),
  };
  instances.set(deps.bus, module);
  return module;
}) satisfies CreateBrowser;

const apiError = (code: string, message: string): ApiError => ({ error: { code, message } });

/**
 * The noVNC sign-in routes (`GET /browser/vnc` is listed under the server in api.ts; the server
 * mounts these) plus profile management:
 *   GET    /browser/profiles             {profiles: string[]}
 *   DELETE /browser/profiles/:profile    {ok: true}
 * The VNC WebSocket is not a Hono route: wire `createVncUpgradeHandler` on the HTTP server.
 */
export function http(deps: BrowserModuleDeps): Hono {
  const browser = createBrowser(deps);
  const app = new Hono();
  app.route(
    '/',
    createVncRoutes({
      driver: browser.driver,
      novncUrl: deps.config.engines.novnc_url,
      airgap: () => deps.settings.get('airgap'),
      log: deps.log.child({ pkg: 'browser' }),
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      ...(deps.lookup ? { lookup: deps.lookup } : {}),
    }),
  );
  app.get('/browser/profiles', (c) => c.json({ profiles: browser.profiles() }));
  app.delete('/browser/profiles/:profile', async (c) => {
    const profile = c.req.param('profile');
    if (!PROFILE_RE.test(profile)) return c.json(apiError('invalid_profile', 'invalid profile'), 400);
    if (!(await browser.deleteProfile(profile))) return c.json(apiError('not_found', 'no such profile'), 404);
    return c.json({ ok: true as const });
  });
  return app;
}

/** browser_open / snapshot / click / type / select / screenshot / close. */
export function tools(deps: BrowserModuleDeps): ToolProvider {
  return createBrowser(deps).provider;
}
