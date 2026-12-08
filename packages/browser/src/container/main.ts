import { closeSync, mkdirSync, openSync, renameSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createAgentBrowserDriver } from '../agent-browser.js';
import { ensureControlToken, vncToken } from '../driver.js';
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
//
// `main.js vnc-token-file <file> <socket>` instead writes websockify's token file (one line
// `<vncToken(control token)>: unix_socket:<socket>`, mode 0600) and exits: the entry point runs it
// before starting websockify, so the VNC stream only opens for core, which derives the same token.
// ---------------------------------------------------------------------------

const env = process.env;
const profilesDir = env.OT_BROWSER_PROFILES ?? '/profiles';
const token = ensureControlToken(env.OT_BROWSER_TOKEN_FILE ?? join(profilesDir, '.control-token'));

if (process.argv[2] === 'vnc-token-file') {
  const [file, socket] = process.argv.slice(3);
  if (!file || !socket) {
    process.stderr.write('usage: main.js vnc-token-file <file> <socket>\n');
    process.exit(2);
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}`;
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeSync(fd, `${vncToken(token)}: unix_socket:${socket}\n`);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
  process.exit(0);
}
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
