import { join } from 'node:path';
import { createAgentBrowserDriver } from '../agent-browser.js';
import { ensureControlToken } from '../driver.js';
import { createControlServer } from './server.js';

// ---------------------------------------------------------------------------
// Entry point of the ot-browser container's control server (deploy/containers/browser.Containerfile).
// Configuration comes from the environment:
//   OT_BROWSER_HOST / OT_BROWSER_PORT      listen address (default 0.0.0.0:7305)
//   OT_BROWSER_PROFILES                    profiles volume (default /profiles)
//   OT_BROWSER_TOKEN_FILE                  control token (default <profiles>/.control-token)
//   OT_BROWSER_LAUNCH_ARGS                 comma-separated Chromium args
//   OT_BROWSER_EXECUTABLE                  browser binary (default: agent-browser's own)
//   AGENT_BROWSER_BIN                      agent-browser binary (default agent-browser)
//   DISPLAY                                X display noVNC shows for sign-in sessions
// ---------------------------------------------------------------------------

const env = process.env;
const profilesDir = env.OT_BROWSER_PROFILES ?? '/profiles';
const token = ensureControlToken(env.OT_BROWSER_TOKEN_FILE ?? join(profilesDir, '.control-token'));
const driver = createAgentBrowserDriver({
  profilesDir,
  bin: env.AGENT_BROWSER_BIN ?? 'agent-browser',
  launchArgs: (env.OT_BROWSER_LAUNCH_ARGS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  ...(env.OT_BROWSER_EXECUTABLE ? { executablePath: env.OT_BROWSER_EXECUTABLE } : {}),
  ...(env.DISPLAY ? { display: env.DISPLAY } : {}),
});
const server = createControlServer({ driver, token });
const port = Number(env.OT_BROWSER_PORT ?? 7305);
const host = env.OT_BROWSER_HOST ?? '0.0.0.0';
server.listen(port, host, () => {
  process.stdout.write(`ot-browser control server on ${host}:${port}\n`);
});

const stop = () => {
  server.close();
  driver
    .close()
    .catch(() => {})
    .finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 10_000).unref();
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
