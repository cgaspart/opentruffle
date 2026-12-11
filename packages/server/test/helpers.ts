import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeTrainer, dreamPaths, type FakeTrainer } from '@opentruffle/dream';
import { createFakeSupervisor } from '@opentruffle/inference';
import { createMemoryLogger, type LogRecord } from '@opentruffle/kernel';
import { createMockLlm, type MockLlm, type MockLlmServerHandle, type ScenarioInput } from '@opentruffle/mock-llm';
import type { SandboxRunner } from '@opentruffle/sandbox';
import { type BusEvent, type EngineProfile, OtConfig, type OtConfigInput, type Vault } from '@opentruffle/shared';
import { createFakeSpeechEngine } from '@opentruffle/speech';
import type { CommandResult, CommandRunner } from '../src/commands.js';
import { type Opentruffle, type StartOptions, startOpentruffle } from '../src/start.js';
import type { ServerSupervisor } from '../src/system.js';

/** Cheap argon2 parameters for tests. */
export const FAST_ARGON2 = { memoryCost: 1024, timeCost: 1, parallelism: 1 };
export const PASSPHRASE = 'correct horse battery staple';

export function memoryVault(): Vault & { records: Map<string, Record<string, unknown>> } {
  const records = new Map<string, Record<string, unknown>>();
  return {
    records,
    get: async (ref) => records.get(ref) ?? null,
    put: async (ref, value) => {
      records.set(ref, { ...value });
    },
    delete: async (ref) => {
      records.delete(ref);
    },
  };
}

export interface FakeRunner extends CommandRunner {
  calls: { cmd: string; args: string[] }[];
  /** Answer a command (first match wins); unmatched commands exit 127 (not installed). */
  on(match: (cmd: string, args: readonly string[]) => boolean, result: Partial<CommandResult>): void;
}

export function fakeRunner(): FakeRunner {
  const rules: { match: (cmd: string, args: readonly string[]) => boolean; result: CommandResult }[] = [];
  const calls: { cmd: string; args: string[] }[] = [];
  const run = (async (cmd: string, args: readonly string[]) => {
    calls.push({ cmd, args: [...args] });
    const r = rules.find((x) => x.match(cmd, args));
    return r ? r.result : { code: 127, stdout: '', stderr: `${cmd}: not found` };
  }) as FakeRunner;
  run.calls = calls;
  run.on = (match, result) => {
    rules.unshift({ match, result: { code: 0, stdout: '', stderr: '', ...result } });
  };
  return run;
}

/** The inference FakeSupervisor plus profile switching (what the server needs). */
export function fakeSupervisor(initial: EngineProfile = 'standard') {
  const fake = createFakeSupervisor();
  let profile = initial;
  const applied: EngineProfile[] = [];
  const sup = Object.assign(fake, {
    profile: () => profile,
    applyProfile: async (p: EngineProfile) => {
      applied.push(p);
      profile = p;
    },
    applied,
  });
  return sup as typeof sup & ServerSupervisor;
}

/** A sandbox runner for tests that never runs code (nothing in these suites authors tools). */
export const refusingSandbox: SandboxRunner = {
  kind: 'process',
  start() {
    throw new Error('the sandbox is not available in this test');
  },
};

export interface Booted {
  ot: Opentruffle;
  url: string;
  mock: MockLlm;
  mockHandle: MockLlmServerHandle;
  dataDir: string;
  logs: LogRecord[];
  run: FakeRunner;
  vault: ReturnType<typeof memoryVault>;
  supervisor: ReturnType<typeof fakeSupervisor>;
  trainer: FakeTrainer;
  events: BusEvent[];
  close(): Promise<void>;
}

export interface BootOptions {
  scenarios?: ScenarioInput[];
  config?: OtConfigInput;
  start?: Partial<StartOptions>;
}

/** The full server (every package, real create*) against mock-llm on random ports. */
export async function boot(o: BootOptions = {}): Promise<Booted> {
  const mock = createMockLlm({ scenarios: o.scenarios ?? [], tokensPerSecond: 0 });
  const mockHandle = await mock.listen({ port: 0 });
  const dataDir = mkdtempSync(join(tmpdir(), 'ot-server-'));
  const closed = 'http://127.0.0.1:9';
  // Engine overrides merge into the mock-llm URLs below instead of replacing them.
  const { engines: engineOverrides, ...configOverrides } = o.config ?? {};
  const config = OtConfig.parse({
    data_dir: dataDir,
    dev: true,
    log_level: 'warn',
    server: { host: '127.0.0.1', port: 0 },
    lan: { enabled: false },
    engines: {
      core_url: mockHandle.url,
      embed_url: mockHandle.url,
      gufo_url: mockHandle.url,
      searxng_url: closed,
      browser_url: closed,
      novnc_url: closed,
      supervisor: 'none',
      ...engineOverrides,
    },
    ...configOverrides,
  });
  const { log, records } = createMemoryLogger('warn');
  const run = fakeRunner();
  const vault = memoryVault();
  const supervisor = fakeSupervisor();
  const trainer = createFakeTrainer(dreamPaths(dataDir), { outcome: 'promote' });
  const ot = await startOpentruffle({
    config,
    log,
    run,
    vault,
    supervisor,
    trainer,
    speechEngine: createFakeSpeechEngine(),
    sandboxRunner: refusingSandbox,
    podman: false,
    mapRunner: 'inline',
    argon2: FAST_ARGON2,
    dreamTuning: { minLessons: 1, minScoredTokens: 1, minUserAnchors: 1 },
    system: { connector: async () => ({ connected: false, detail: 'ENETUNREACH' }) },
    updates: { download: false },
    webDir: null,
    listen: { controlSocket: join(dataDir, 'run', 'control.sock') },
    ...o.start,
  });
  const events: BusEvent[] = [];
  ot.core.bus.on('*', (e) => events.push(e));
  return {
    ot,
    url: ot.server.url,
    mock,
    mockHandle,
    dataDir,
    logs: records,
    run,
    vault,
    supervisor,
    trainer,
    events,
    async close() {
      await ot.stop();
      await mockHandle.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

export interface Res<T = Record<string, unknown>> {
  status: number;
  body: T;
  headers: Headers;
}

/** A browser-like client: keeps the session cookie and sends the box's Origin on writes. */
export class Client {
  cookie = '';
  constructor(
    readonly base: string,
    readonly o: { bearer?: string; origin?: string | null } = {},
  ) {}

  headers(extra: Record<string, string> = {}, write = false): Record<string, string> {
    const h: Record<string, string> = { ...extra };
    if (this.cookie) h.cookie = this.cookie;
    if (this.o.bearer) h.authorization = `Bearer ${this.o.bearer}`;
    const origin = this.o.origin === undefined ? this.base : this.o.origin;
    if (write && origin) h.origin = origin;
    return h;
  }

  async req<T = Record<string, unknown>>(
    method: string,
    path: string,
    body?: unknown,
    extra: Record<string, string> = {},
  ): Promise<Res<T>> {
    const write = method !== 'GET' && method !== 'HEAD';
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: this.headers({ ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...extra }, write),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    for (const sc of res.headers.getSetCookie()) {
      const m = /^ot_session=([^;]*)/.exec(sc);
      if (m) this.cookie = m[1] ? `ot_session=${m[1]}` : '';
    }
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      // not JSON
    }
    return { status: res.status, body: parsed as T, headers: res.headers };
  }
}

/** Set the box up and return a signed-in client. */
export async function signedIn(url: string): Promise<Client> {
  const c = new Client(url);
  const r = await c.req('POST', '/api/auth/setup', { passphrase: PASSPHRASE, device_name: 'Test phone' });
  if (r.status !== 201) throw new Error(`setup failed: ${r.status} ${JSON.stringify(r.body)}`);
  return c;
}

/** Wait until `pred` holds (real time). */
export async function until(
  pred: () => boolean | Promise<boolean>,
  ms = 10_000,
  what = 'condition',
  everyMs = 10,
): Promise<void> {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

export interface SseFrame {
  id: string | null;
  event: string;
  data: string;
}

/** An SSE connection that collects frames. */
export async function openSse(
  url: string,
  headers: Record<string, string>,
): Promise<{ frames: SseFrame[]; status: number; close(): void }> {
  const ctrl = new AbortController();
  const res = await fetch(url, { headers: { accept: 'text/event-stream', ...headers }, signal: ctrl.signal });
  const frames: SseFrame[] = [];
  if (res.body) {
    void (async () => {
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
      let buf = '';
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += value;
          let i = buf.indexOf('\n\n');
          while (i >= 0) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            let id: string | null = null;
            let event = 'message';
            const data: string[] = [];
            let sawData = false;
            for (const line of block.split('\n')) {
              if (line.startsWith(':')) continue;
              const [field, ...rest] = line.split(':');
              const v = rest.join(':').replace(/^ /, '');
              if (field === 'id') id = v;
              else if (field === 'event') event = v;
              else if (field === 'data') {
                data.push(v);
                sawData = true;
              }
            }
            if (sawData) frames.push({ id, event, data: data.join('\n') });
            i = buf.indexOf('\n\n');
          }
        }
      } catch {
        // aborted
      }
    })();
  }
  return { frames, status: res.status, close: () => ctrl.abort() };
}
