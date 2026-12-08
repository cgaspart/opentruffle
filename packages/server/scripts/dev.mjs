#!/usr/bin/env node
/**
 * `pnpm dev`: the whole stack on a laptop, no GPU needed.
 *
 *   mock-llm   127.0.0.1:7301   stands in for llama-server (chat + embeddings) and Gufo
 *   core       127.0.0.1:7300   this package, built, with engines.supervisor = "none"
 *   vite       localhost:5173   the PWA with hot reload, proxying /api and /v1 to core
 *
 * Data lives in `.data/dev` at the repository root (override with OT_DATA_DIR). The first run
 * builds the server and its workspace dependencies; set OT_DEV_SKIP_BUILD=1 to skip that.
 * Ctrl-C stops all three. If one of them exits, the others are stopped too.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const env = process.env;
const dataDir = resolve(env.OT_DATA_DIR ?? join(root, '.data', 'dev'));
const corePort = Number(env.OT_PORT ?? 7300);
const mockPort = Number(env.MOCK_PORT ?? 7301);
const mockUrl = `http://127.0.0.1:${mockPort}`;
const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';

if (env.OT_DEV_SKIP_BUILD !== '1') {
  process.stdout.write('[dev] building the server, mock-llm and their workspace dependencies…\n');
  const built = spawnSync(
    pnpm,
    ['--filter', '@opentruffle/server...', '--filter', '@opentruffle/mock-llm...', 'build'],
    { cwd: root, stdio: 'inherit' },
  );
  if (built.status !== 0) process.exit(built.status ?? 1);
}

mkdirSync(dataDir, { recursive: true });
const configFile = join(dataDir, 'opentruffle.toml');
writeFileSync(
  configFile,
  [
    '# Written by packages/server/scripts/dev.mjs on every `pnpm dev`.',
    `data_dir = ${JSON.stringify(dataDir)}`,
    'dev = true',
    `log_level = ${JSON.stringify(env.OT_LOG_LEVEL ?? 'info')}`,
    '',
    '[server]',
    'host = "127.0.0.1"',
    `port = ${corePort}`,
    '',
    '[lan]',
    'enabled = false',
    '',
    '[engines]',
    'supervisor = "none"',
    `core_url = ${JSON.stringify(mockUrl)}`,
    `embed_url = ${JSON.stringify(mockUrl)}`,
    `gufo_url = ${JSON.stringify(mockUrl)}`,
    '',
  ].join('\n'),
);

const children = new Map();
let stopping = false;

function stopAll(code) {
  if (stopping) return;
  stopping = true;
  for (const child of children.values()) if (child.exitCode === null) child.kill('SIGTERM');
  const force = setTimeout(() => {
    for (const child of children.values()) if (child.exitCode === null) child.kill('SIGKILL');
    process.exit(code);
  }, 10_000);
  force.unref();
  const wait = () => {
    if ([...children.values()].every((c) => c.exitCode !== null || c.signalCode !== null)) process.exit(code);
    else setTimeout(wait, 100);
  };
  wait();
}

function prefixed(stream, name, out) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buf += chunk;
    let i = buf.indexOf('\n');
    while (i >= 0) {
      out.write(`[${name}] ${buf.slice(0, i)}\n`);
      buf = buf.slice(i + 1);
      i = buf.indexOf('\n');
    }
  });
  stream.on('end', () => {
    if (buf) out.write(`[${name}] ${buf}\n`);
  });
}

function run(name, cmd, args, extraEnv) {
  const child = spawn(cmd, args, { cwd: root, env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
  children.set(name, child);
  prefixed(child.stdout, name, process.stdout);
  prefixed(child.stderr, name, process.stderr);
  child.on('exit', (code, signal) => {
    if (stopping) return;
    process.stderr.write(`[dev] ${name} exited (${signal ?? code}); stopping the others\n`);
    stopAll(code ?? 1);
  });
  child.on('error', (err) => {
    process.stderr.write(`[dev] could not start ${name}: ${err.message}\n`);
    stopAll(1);
  });
}

run('mock-llm', process.execPath, [join(root, 'packages/mock-llm/dist/index.js')], {
  MOCK_PORT: String(mockPort),
  MOCK_HOST: '127.0.0.1',
});
run('core', process.execPath, [join(root, 'packages/server/dist/main.js')], {
  OT_CONFIG: configFile,
  OT_TRUSTED_ORIGINS: env.OT_TRUSTED_ORIGINS ?? 'http://localhost:5173,http://127.0.0.1:5173',
});
run('web', pnpm, ['--filter', '@opentruffle/web', 'dev'], { OT_API_URL: `http://127.0.0.1:${corePort}` });

process.stdout.write(`[dev] data in ${dataDir}; open http://localhost:5173 once vite is ready\n`);
process.once('SIGINT', () => stopAll(0));
process.once('SIGTERM', () => stopAll(0));
