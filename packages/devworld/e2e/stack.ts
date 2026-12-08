/**
 * The end-to-end stack (§7.1 "E2E UI"): the REAL server, every package composed with its real
 * `create*`, against mock-llm, serving the built PWA, seeded with the devworld. Only what needs
 * hardware or the outside world is faked: the engine supervisor, the Dream trainer, speech, the
 * sandbox, Podman, Tailscale/systemd commands and the update download.
 *
 *   node packages/devworld/e2e/stack.ts      (after `pnpm build`)
 *
 * Start-up builds a seeded box once (its clock travels back through the devworld's 90 days so
 * mail, chats, memories and two past dreams each land at their own time), then snapshots it:
 * `fresh` (never set up: onboarding) and `ready` (passphrase set, onboarding done). Each test
 * resets the box to one of them through the control server, so journeys never see each other.
 *
 * The stack is hermetic: the server's `fetch` reaches only loopback (mock-llm, the mock push
 * service); anything else (the apps catalog, GitHub releases, link previews) fails as it would
 * with no network.
 *
 * Environment:
 *   E2E_PORT          core HTTP port the browser uses (default 7480)
 *   E2E_CONTROL_PORT  control server (default 7481): /state, /reset, /push, plus the mock push
 *                     service the browser's subscriptions point at
 *   E2E_DAYS          devworld history in days (default 90)
 *   E2E_SEED          devworld seed (default 1)
 *   E2E_DATA_DIR      where the box lives (default a temp dir, removed on exit; a temp dir
 *                     left behind by a stack that was killed is removed by the next start)
 *   E2E_LOG_LEVEL     core log level on stderr (default warn); everything goes to <data>/core.log
 */
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  addDays,
  DAY,
  DEFAULT_DREAM_NIGHTS,
  DEFAULT_EVENING_DAYS,
  type DevworldTarget,
  devworldScenarios,
  devworldTools,
  generateDevworld,
  isoDate,
  localDate,
  PERSONA,
  type SeedReport,
  seedDevworld,
} from '@opentruffle/devworld';
import { createFakeTrainer, dreamPaths, splitForDay } from '@opentruffle/dream';
import { createFakeSupervisor, initialAdapterScales } from '@opentruffle/inference';
import { createLogger } from '@opentruffle/kernel';
import { createMockLlm, type ScenarioInput } from '@opentruffle/mock-llm';
import { type Core, createCore, type Opentruffle, startOpentruffle } from '@opentruffle/server';
import {
  type Clock,
  type EngineProfile,
  type Logger,
  type LogLevel,
  OtConfig,
  type OtConfigInput,
} from '@opentruffle/shared';
import { createFakeSpeechEngine } from '@opentruffle/speech';
import { E2E_CONTROL_PORT, E2E_PASSPHRASE, E2E_PORT } from './config.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../../..');
const env = process.env;
const port = E2E_PORT;
const controlPort = E2E_CONTROL_PORT;
const days = Number(env.E2E_DAYS ?? 90);
const seed = Number(env.E2E_SEED ?? 1);
const logLevel = (env.E2E_LOG_LEVEL ?? 'warn') as LogLevel;
const ownsRoot = !env.E2E_DATA_DIR;
const ROOT_PREFIX = 'ot-e2e-';
const PID_FILE = 'stack.pid';
sweepStaleRoots();
const root = env.E2E_DATA_DIR ? resolve(env.E2E_DATA_DIR) : mkdtempSync(join(tmpdir(), ROOT_PREFIX));
if (ownsRoot) writeFileSync(join(root, PID_FILE), String(process.pid));
const live = join(root, 'live');
const templates = { fresh: join(root, 'template-fresh'), ready: join(root, 'template-ready') };
const webDir = join(repo, 'packages/web/dist/app');
const baseUrl = `http://127.0.0.1:${port}`;
const controlUrl = `http://127.0.0.1:${controlPort}`;

if (!existsSync(join(webDir, 'index.html'))) {
  process.stderr.write(`[stack] no PWA build at ${webDir}; run \`pnpm build\` first\n`);
  process.exit(1);
}

/**
 * Remove temp roots of stacks that died without cleaning up (SIGKILL, a crash): each holds a
 * seeded box plus two templates. A root is stale when the pid it records is no longer running.
 */
function sweepStaleRoots(): void {
  const tmp = tmpdir();
  let names: string[];
  try {
    names = readdirSync(tmp).filter((n) => n.startsWith(ROOT_PREFIX));
  } catch {
    return;
  }
  for (const name of names) {
    const dir = join(tmp, name);
    let pid: number;
    try {
      pid = Number(readFileSync(join(dir, PID_FILE), 'utf8'));
    } catch {
      continue; // not ours, or still being created
    }
    if (Number.isInteger(pid) && pid > 0 && alive(pid)) continue;
    rmSync(dir, { recursive: true, force: true });
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// ---- logging ------------------------------------------------------------------------------------
const LEVELS: Record<string, number> = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, silent: 99 };
mkdirSync(root, { recursive: true });
const logFile = join(root, 'core.log');
const log: Logger = createLogger({
  level: 'info',
  sink: (rec) => {
    const line = JSON.stringify(rec, (_k, v) => (v instanceof Error ? { message: v.message, stack: v.stack } : v));
    appendFileSync(logFile, `${line}\n`);
    if ((LEVELS[rec.level] ?? 0) >= (LEVELS[logLevel] ?? 40)) process.stderr.write(`[core] ${line}\n`);
  },
});
const say = (msg: string) => process.stdout.write(`[stack] ${msg}\n`);

// ---- fakes for what needs hardware or the outside world -----------------------------------------
/**
 * The inference FakeSupervisor plus profile switching, as the server expects. Restarting the core
 * engine with adapters reloads mock-llm's LoRA table, as llama-server relaunched with those
 * `--lora` flags would (active first at scale 1), so Dream's scale swaps (rollback) hit real ids.
 */
function fakeSupervisor() {
  const fake = createFakeSupervisor();
  const restartCore = fake.restartCore.bind(fake);
  let profile: EngineProfile = 'standard';
  return Object.assign(fake, {
    profile: () => profile,
    applyProfile: async (p: EngineProfile) => {
      profile = p;
    },
    async restartCore(a: AdapterPaths) {
      await restartCore(a);
      mock.loadAdapters(launchAdapters(a));
    },
  });
}

type AdapterPaths = Parameters<ReturnType<typeof createFakeSupervisor>['restartCore']>[0];

/** The LoRA table llama-server starts with for these adapters (load order, initial scales). */
function launchAdapters(a: AdapterPaths): { path: string; scale: number }[] {
  const paths = [a.activePath, a.previousPath, a.candidatePath].filter((p): p is string => !!p);
  const scales = initialAdapterScales(a);
  return paths.map((path, i) => ({ path, scale: scales[i]?.scale ?? 0 }));
}

/**
 * The outside world is not there: only loopback (mock-llm, the mock push service on the control
 * port) is reachable; any other host fails like a fetch with no network (undici's TypeError).
 */
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const blockedHosts = new Set<string>();
const loopbackFetch: typeof fetch = (input, init) => {
  const target = new URL(input instanceof Request ? input.url : String(input));
  if (LOOPBACK.has(target.hostname)) return globalThis.fetch(input, init);
  if (!blockedHosts.has(target.host)) {
    blockedHosts.add(target.host);
    say(`blocked a request to ${target.host} (the e2e stack has no outside network)`);
  }
  const cause = Object.assign(new Error(`connect ENETUNREACH ${target.host}`), { code: 'ENETUNREACH' });
  return Promise.reject(new TypeError('fetch failed', { cause }));
};

/** systemctl, tailscale and journalctl are not installed here: every command exits 127. */
const noCommands = async (cmd: string) => ({ code: 127, stdout: '', stderr: `${cmd}: not found` });

/** A clock that can be moved (seeding only): wall time plus an offset. */
function travellingClock(): Clock & { travel(at: number): void } {
  let offset = 0;
  return {
    now: () => Date.now() + offset,
    setTimeout(fn, ms) {
      const t = setTimeout(fn, Math.max(0, ms));
      t.unref?.();
      return () => clearTimeout(t);
    },
    travel(at) {
      offset = at - Date.now();
    },
  };
}

// ---- mock-llm -----------------------------------------------------------------------------------
const mock = createMockLlm({ scenarios: devworldScenarios() as ScenarioInput[], tokensPerSecond: 0 });
const mockHandle = await mock.listen({ port: 0, host: '127.0.0.1' });
const closedPort = 'http://127.0.0.1:9';

function config(dataDir: string, listenPort: number): OtConfig {
  const input: OtConfigInput = {
    data_dir: dataDir,
    dev: true,
    log_level: 'info',
    server: { host: '127.0.0.1', port: listenPort },
    lan: { enabled: false },
    engines: {
      core_url: mockHandle.url,
      embed_url: mockHandle.url,
      gufo_url: mockHandle.url,
      searxng_url: closedPort,
      browser_url: closedPort,
      novnc_url: closedPort,
      supervisor: 'none',
    },
  };
  return OtConfig.parse(input);
}

/** Options shared by the seeding core and the serving box. */
function fakes(dataDir: string) {
  return {
    log,
    run: noCommands,
    supervisor: fakeSupervisor(),
    trainer: createFakeTrainer(dreamPaths(dataDir), { outcome: 'promote' }),
    speechEngine: createFakeSpeechEngine(),
    sandboxRunner: {
      kind: 'process' as const,
      start(): never {
        throw new Error('the sandbox is not available in the e2e stack');
      },
    },
    podman: false,
    mapRunner: 'inline' as const,
    argon2: { memoryCost: 1024, timeCost: 1, parallelism: 1 },
    dreamTuning: { minLessons: 1, minScoredTokens: 1, minUserAnchors: 1 },
    system: { connector: async () => ({ connected: false, detail: 'ENETUNREACH' }) },
    fetch: loopbackFetch,
    updates: { download: false, apiBase: closedPort },
  };
}

// ---- build the seeded box once ------------------------------------------------------------------
/**
 * Pick the two past nights (days ago of the evening before each) so both can promote whatever
 * today's date: Dream judges a candidate on the user's messages from held-out days (§4.7.5: 15 %
 * of days, by date hash) in the 30 days before the night, and trains on lessons from train days
 * since the previous night. Most dates keep the default [5, 2].
 */
function dreamNights(now: number): number[] {
  const today = localDate(PERSONA.timezone, now);
  const eveningDays = Math.min(DEFAULT_EVENING_DAYS, days - 1);
  const split = (n: number) => splitForDay(isoDate(addDays(today, -n)));
  const chatted = (n: number) => n >= 1 && n <= eveningDays;
  const judgeable = (night: number) => {
    for (let n = night; n < night + 30; n++) if (chatted(n) && split(n) === 'heldout') return true;
    return false;
  };
  const trainsBetween = (newer: number, older: number) => {
    for (let n = newer; n < older; n++) if (chatted(n) && split(n) === 'train') return true;
    return false;
  };
  const [older0, newer0] = DEFAULT_DREAM_NIGHTS as [number, number];
  for (let newer = newer0; newer <= 12; newer++) {
    for (let older = Math.max(newer + 2, older0); older <= newer + 10; older++) {
      if (
        judgeable(older) &&
        judgeable(newer) &&
        trainsBetween(newer, older) &&
        trainsBetween(older, eveningDays + 1)
      ) {
        return [older, newer];
      }
    }
  }
  say('no pair of nights can promote on this date; using the defaults');
  return [older0, newer0];
}

async function buildTemplates(): Promise<SeedReport> {
  rmSync(live, { recursive: true, force: true });
  mkdirSync(live, { recursive: true });
  const started = Date.now();
  const world = generateDevworld({ seed, now: started, days, dreamNights: dreamNights(started) });
  const clock = travellingClock();
  clock.travel(world.now - world.days * DAY);
  const core: Core = createCore({
    ...fakes(live),
    config: config(live, 0),
    clock,
    dreamAutoStart: false,
  });
  core.settings.set('timezone', PERSONA.timezone);
  core.start();
  const target: DevworldTarget = {
    sink: core.proactive,
    cards: core.proactive.cards,
    agent: core.agent,
    attachments: core.agent.attachments,
    settings: core.settings,
    memory: {
      write: (m) =>
        core.memory.writer.write(
          {
            text: m.text,
            ...(m.kind ? { kind: m.kind } : {}),
            tags: m.tags ?? [],
            entity_ids: m.entity_ids ?? [],
            ...(m.importance !== undefined ? { importance: m.importance } : {}),
            ...(m.confidence !== undefined ? { confidence: m.confidence } : {}),
            valid_from: m.valid_from ?? null,
            valid_to: m.valid_to ?? null,
            created_by: 'user',
            trust: 'user',
          },
          { cause: 'user_edit' },
        ),
      setProfile: (key, value) => core.memory.writer.setProfile(key, value, { trust: 'user', cause: 'user_edit' }),
      setCustomInstructions: (text) => core.settings.set('custom_instructions', text),
    },
    map: core.map,
    dream: core.dream,
    travel: (at) => clock.travel(at),
    settle: () => core.jobs.drain(),
    log: say,
  };
  let report: SeedReport;
  try {
    report = await seedDevworld(world, target);
  } finally {
    await core.stop();
  }
  say(`seeded in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  pruneDreamIntermediates(live);

  rmSync(templates.fresh, { recursive: true, force: true });
  cpSync(live, templates.fresh, { recursive: true });

  // The `ready` box: the same world after first-run setup through the real API.
  const box = await serve();
  try {
    const setup = await fetch(`${baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ passphrase: E2E_PASSPHRASE, device_name: 'e2e stack' }),
    });
    if (setup.status !== 201) throw new Error(`setup failed: ${setup.status} ${await setup.text()}`);
    const cookie = setup.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
    const settings = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie },
      body: JSON.stringify(world.settings),
    });
    if (!settings.ok) throw new Error(`settings failed: ${settings.status} ${await settings.text()}`);
    await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST', headers: { origin: baseUrl, cookie } });
  } finally {
    await box.stop();
  }
  rmSync(templates.ready, { recursive: true, force: true });
  cpSync(live, templates.ready, { recursive: true });
  writeFileSync(join(root, 'seed-report.json'), JSON.stringify({ ...report, cards: report.cards.map((c) => c.id) }));
  return report;
}

/**
 * Drop what the finished nights no longer need before snapshotting: each `dream/<night>/` keeps
 * its training set (hundreds of MB of top-k targets), read again only to resume an aborted night.
 * The seeded nights all finished, and every reset copies a template, so this keeps resets cheap.
 */
function pruneDreamIntermediates(dataDir: string): void {
  const dir = dreamPaths(dataDir).dream;
  if (!existsSync(dir)) return;
  for (const night of readdirSync(dir)) rmSync(join(dir, night, 'dataset.jsonl'), { force: true });
}

// ---- the serving box ------------------------------------------------------------------------------
let running: Opentruffle | null = null;

async function serve(): Promise<Opentruffle> {
  const ot = await startOpentruffle({
    ...fakes(live),
    config: config(live, port),
    webDir,
    trustedOrigins: [baseUrl, `http://localhost:${port}`],
    listen: { controlSocket: null },
  });
  // The devworld's coffee shop: the Home coffee card's "Order it" calls it.
  ot.core.agent.registerProvider(devworldTools());
  running = ot;
  return ot;
}

async function stopBox(): Promise<void> {
  const ot = running;
  running = null;
  if (ot) await ot.stop();
}

let resetting: Promise<void> = Promise.resolve();
/** mock-llm's LoRA table as the seeded box left it (both templates share it). */
let seededAdapters: { path: string; scale: number }[] = [];

async function reset(template: keyof typeof templates): Promise<void> {
  await stopBox();
  rmSync(live, { recursive: true, force: true });
  cpSync(templates[template], live, { recursive: true });
  mock.reset();
  // A test may have rolled back (reloading the table): the box restarts as seeded.
  mock.loadAdapters(seededAdapters);
  pushes.length = 0;
  await serve();
}

// ---- control server -------------------------------------------------------------------------------
interface CapturedPush {
  subscription: string;
  at: number;
  headers: Record<string, string>;
  /** base64 body (aes128gcm). */
  body: string;
}
const pushes: CapturedPush[] = [];
let ready = false;
let report: SeedReport | null = null;

const readBody = (req: IncomingMessage): Promise<Buffer> =>
  new Promise((ok, fail) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => ok(Buffer.concat(chunks)));
    req.on('error', fail);
  });

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
  res.end(JSON.stringify(body));
};

const control = createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url ?? '/', controlUrl);
    const path = url.pathname;
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, POST, DELETE',
          'access-control-allow-headers': '*',
        });
        return res.end();
      }
      if (req.method === 'GET' && path === '/state') {
        if (!ready) return json(res, 503, { ready: false });
        return json(res, 200, {
          ready: true,
          url: baseUrl,
          mock_llm: mockHandle.url,
          data_dir: live,
          seed,
          days,
          report: report && { ...report, cards: report.cards.map((c) => ({ id: c.id, title: c.title })) },
        });
      }
      if (req.method === 'POST' && path === '/reset') {
        if (!ready) return json(res, 503, { error: 'not ready' });
        const body = JSON.parse((await readBody(req)).toString('utf8') || '{}') as { box?: string };
        const box = body.box === 'fresh' ? 'fresh' : 'ready';
        resetting = resetting.then(() => reset(box));
        await resetting;
        return json(res, 200, { ok: true, box, url: baseUrl });
      }
      if (req.method === 'GET' && path === '/push') return json(res, 200, { pushes });
      if (req.method === 'GET' && path === '/mock-llm/requests') {
        return json(res, 200, {
          requests: mock.requests.map((r) => ({ path: r.path, scenario: r.scenario ?? null, at: r.at })),
        });
      }
      // The mock push service: subscriptions created in the browser point here (§7.3 Push).
      if (req.method === 'POST' && path.startsWith('/push/')) {
        const body = await readBody(req);
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers[k] = v;
        pushes.push({
          subscription: path.slice('/push/'.length),
          at: Date.now(),
          headers,
          body: body.toString('base64'),
        });
        res.writeHead(201);
        return res.end();
      }
      return json(res, 404, { error: 'not found' });
    } catch (err) {
      log.error('control request failed', { path, err });
      return json(res, 500, { error: String((err as Error)?.message ?? err) });
    }
  })();
});

await new Promise<void>((ok) => control.listen(controlPort, '127.0.0.1', ok));
say(`control on ${controlUrl}; building the devworld box in ${root}`);

let shuttingDown = false;
async function shutdown(code: number): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  await stopBox().catch(() => {});
  await mockHandle.close().catch(() => {});
  control.close();
  if (ownsRoot) rmSync(root, { recursive: true, force: true });
  process.exit(code);
}
process.once('SIGINT', () => void shutdown(0));
process.once('SIGTERM', () => void shutdown(0));
process.once('SIGHUP', () => void shutdown(0));
// The runner went away without signalling (killed): shut down instead of serving an orphaned box.
const parent = process.ppid;
setInterval(() => {
  if (process.ppid !== parent) void shutdown(0);
}, 2_000).unref();

try {
  report = await buildTemplates();
  // Restarting a box reloads the adapters it had at launch: the active one enabled.
  seededAdapters = mock.adapters().map((a, i) => ({ path: a.path, scale: i === 0 ? 1 : 0 }));
  await reset('ready');
  ready = true;
  say(`ready: ${baseUrl} (control ${controlUrl})`);
} catch (err) {
  process.stderr.write(`[stack] failed: ${(err as Error)?.stack ?? err}\n`);
  await shutdown(1);
}
