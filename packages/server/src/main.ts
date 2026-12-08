#!/usr/bin/env node
/**
 * opentruffle core entry point (opentruffle-core.service runs `server/main.js`, which imports
 * this module): importing it starts the server. Configuration comes from $OT_CONFIG
 * (/etc/opentruffle/opentruffle.toml) and OT_* environment overrides.
 *
 * Signals: SIGTERM/SIGINT stop gracefully; SIGHUP reloads the LAN certificate and re-reads the
 * installer's air-gap marker.
 */
import { type Opentruffle, startOpentruffle } from './start.js';

const STOP_TIMEOUT_MS = 25_000;

function fail(err: unknown): never {
  process.stderr.write(
    `${JSON.stringify({ ts: Date.now(), level: 'error', msg: 'opentruffle core failed to start', err: String((err as Error)?.stack ?? err) })}\n`,
  );
  process.exit(1);
}

let running: Opentruffle;
try {
  const trusted = process.env.OT_TRUSTED_ORIGINS?.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  running = await startOpentruffle(trusted?.length ? { trustedOrigins: trusted } : {});
} catch (err) {
  fail(err);
}

const shutdown = (signal: string) => {
  running.core.log.info('stopping', { signal });
  const timer = setTimeout(() => {
    running.core.log.error('shutdown timed out; exiting');
    process.exit(1);
  }, STOP_TIMEOUT_MS);
  timer.unref();
  running
    .stop()
    .then(() => process.exit(0))
    .catch((err) => {
      running.core.log.error('shutdown failed', { err });
      process.exit(1);
    });
};
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
process.on('SIGHUP', () => {
  running.server.reloadTls();
  running.core.resync();
});
process.on('unhandledRejection', (err) => running.core.log.error('unhandled rejection', { err }));
