import { createLogger, loadConfig } from '@opentruffle/kernel';
import type { Logger, OtConfig } from '@opentruffle/shared';
import { createApp, type ServerApp } from './app.js';
import { type Core, type CoreOptions, createCore } from './core.js';
import { type ListenOptions, listen, type RunningServer } from './listen.js';
import { applyStagedRestore } from './restore.js';
import { findWebDir } from './static.js';

const RING = 2000;

const replacer = (_k: string, v: unknown) => {
  if (v instanceof Error) return { name: v.name, message: v.message, stack: v.stack };
  if (typeof v === 'bigint') return v.toString();
  return v;
};

/** JSON lines on stderr (the journal), plus a ring of recent lines for `GET /system/logs` without journald. */
export function createCoreLogger(config: Pick<OtConfig, 'log_level'>): {
  log: Logger;
  recent: (n: number) => string[];
} {
  const ring: string[] = [];
  const log = createLogger({
    level: config.log_level,
    sink: (rec) => {
      const line = JSON.stringify(rec, replacer);
      process.stderr.write(`${line}\n`);
      ring.push(line);
      if (ring.length > RING) ring.splice(0, ring.length - RING);
    },
  });
  return { log, recent: (n) => ring.slice(-n) };
}

export interface StartOptions extends Partial<Omit<CoreOptions, 'config' | 'log'>> {
  config?: OtConfig;
  log?: Logger;
  listen?: ListenOptions;
  /** The PWA build (default: found next to the release or in the workspace). */
  webDir?: string | null;
  trustedOrigins?: string[];
}

export interface Opentruffle {
  core: Core;
  app: ServerApp;
  server: RunningServer;
  stop(): Promise<void>;
}

/** Load the config, compose every package, bind the listeners and start the background work. */
export async function startOpentruffle(o: StartOptions = {}): Promise<Opentruffle> {
  const config = o.config ?? loadConfig();
  const logger = o.log ? { log: o.log, recent: undefined } : createCoreLogger(config);
  const { config: _c, log: _l, listen: listenOpts, webDir, trustedOrigins, ...coreOpts } = o;
  // A restore staged by `POST /system/restore` swaps the database before it is opened.
  if (!coreOpts.db) applyStagedRestore(config.data_dir, logger.log);
  const core = createCore({
    ...coreOpts,
    config,
    log: logger.log,
    system: { ...(logger.recent ? { recentLogs: logger.recent } : {}), ...coreOpts.system },
  });
  const web = webDir === undefined ? findWebDir() : webDir;
  if (!web) logger.log.warn('no PWA build found; serving the API only (build packages/web or set OT_WEB_DIR)');
  const app = createApp(core, { webDir: web, ...(trustedOrigins ? { trustedOrigins } : {}) });
  let server: RunningServer;
  try {
    server = await listen(core, app, {
      ...listenOpts,
      ...(trustedOrigins && !listenOpts?.trustedOrigins ? { trustedOrigins } : {}),
    });
  } catch (err) {
    await app.close();
    await core.stop();
    throw err;
  }
  core.start();
  let stopping: Promise<void> | null = null;
  return {
    core,
    app,
    server,
    stop() {
      stopping ??= (async () => {
        await server.close();
        await app.close();
        await core.stop();
      })();
      return stopping;
    },
  };
}
