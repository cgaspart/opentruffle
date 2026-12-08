import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type BrowserDriver,
  BrowserError,
  checkProfile,
  classifyError,
  normaliseRef,
  type PageInfo,
  type RefInfo,
} from './driver.js';

// ---------------------------------------------------------------------------
// BrowserDriver over the agent-browser 0.45.0 CLI (§4.10). Every profile is its own agent-browser
// session (`--session ot-<profile>`) with a persistent Chromium user-data dir
// (`--profile <profilesDir>/<profile>`), so cookies survive restarts and never leave the box.
// Commands use `--json`: `{"success": bool, "data": {...}, "error": string|null}`.
//
// A profile in sign-in mode runs `--headed` on the X display that noVNC shows; agent-browser
// relaunches the browser when that launch setting changes, keeping the profile's state.
// ---------------------------------------------------------------------------

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

/** Runs the agent-browser binary; injectable for tests. */
export type CliRunner = (args: string[], o: { env?: Record<string, string>; timeoutMs: number }) => Promise<CliResult>;

export function nodeCliRunner(bin = 'agent-browser'): CliRunner {
  return (args, o) =>
    new Promise((resolve) => {
      const child = spawn(bin, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...o.env },
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      child.stdout.on('data', (b: Buffer) => {
        if (stdout.length < 16 * 1024 * 1024) stdout += b.toString('utf8');
      });
      child.stderr.on('data', (b: Buffer) => {
        stderr = (stderr + b.toString('utf8')).slice(-64 * 1024);
      });
      const t = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, o.timeoutMs);
      child.once('error', (err) => {
        clearTimeout(t);
        resolve({ code: null, stdout, stderr: `${stderr}${err.message}` });
      });
      child.once('close', (code) => {
        clearTimeout(t);
        resolve({ code, stdout, stderr, ...(timedOut ? { timedOut } : {}) });
      });
    });
}

export interface AgentBrowserDriverOptions {
  /** Folder holding one Chromium user-data dir per profile. */
  profilesDir: string;
  run?: CliRunner;
  /** agent-browser binary for the default runner. */
  bin?: string;
  /** Chromium launch args (`--args`), e.g. ['--no-sandbox'] inside a container. */
  launchArgs?: string[];
  /** Browser binary (`--executable-path`), e.g. /usr/bin/chromium. */
  executablePath?: string;
  /** X display shown through noVNC for sign-in sessions (e.g. ':99'). */
  display?: string;
  /** Per-command timeout (default 45 s). */
  timeoutMs?: number;
  /** Pause after a click, submit or select so a navigation it starts can begin (default 300 ms). */
  settleMs?: number;
  /** How long to wait for that navigation's page load before reporting the page (default 15 s). */
  loadTimeoutMs?: number;
  /** Folder for screenshot files (default: a temp dir). */
  tmpDir?: string;
}

export const sessionName = (profile: string) => `ot-${profile}`;

interface Envelope {
  success?: boolean;
  data?: Record<string, unknown> | null;
  error?: string | null;
}

function parseEnvelope(r: CliResult, what: string): Record<string, unknown> {
  if (r.timedOut) throw new BrowserError('timeout', `${what} timed out`);
  const line = r.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .at(-1);
  let env: Envelope | null = null;
  if (line) {
    try {
      env = JSON.parse(line) as Envelope;
    } catch {
      env = null;
    }
  }
  if (!env || typeof env !== 'object') {
    const why = (r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ').slice(0, 500);
    throw new BrowserError(
      r.code === null ? 'unavailable' : 'failed',
      `${what} failed${r.code !== null ? ` (exit ${r.code})` : ''}: ${why || 'no output'}`,
    );
  }
  if (env.success !== true) {
    const msg = String(env.error ?? 'unknown error');
    throw new BrowserError(classifyError(msg), msg);
  }
  return env.data ?? {};
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');

export function createAgentBrowserDriver(o: AgentBrowserDriverOptions): BrowserDriver {
  const run = o.run ?? nodeCliRunner(o.bin);
  const timeoutMs = o.timeoutMs ?? 45_000;
  const settleMs = o.settleMs ?? 300;
  const loadTimeoutMs = o.loadTimeoutMs ?? 15_000;
  const loginMode = new Set<string>();
  const open = new Set<string>();
  const queues = new Map<string, Promise<unknown>>();
  const shotDir = o.tmpDir ?? mkdtempSync(join(tmpdir(), 'ot-browser-shots-'));
  let shotSeq = 0;

  /** Commands for one profile run one at a time. */
  const serial = <T>(profile: string, fn: () => Promise<T>): Promise<T> => {
    const prev = queues.get(profile) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    queues.set(profile, tail);
    void tail.then(() => {
      if (queues.get(profile) === tail) queues.delete(profile);
    });
    return next;
  };

  /** serial() for a validated profile; an invalid profile rejects instead of throwing. */
  const guarded = <T>(profile: string, fn: () => Promise<T>): Promise<T> => {
    try {
      checkProfile(profile);
    } catch (err) {
      return Promise.reject(err);
    }
    return serial(profile, fn);
  };

  const cli = async (profile: string, cmd: string[], what = cmd[0]!): Promise<Record<string, unknown>> => {
    const dir = join(o.profilesDir, profile);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const headed = loginMode.has(profile);
    const args = ['--session', sessionName(profile), '--profile', dir, '--json'];
    if (headed) args.push('--headed');
    if (o.launchArgs?.length) args.push('--args', o.launchArgs.join(','));
    if (o.executablePath) args.push('--executable-path', o.executablePath);
    args.push(...cmd);
    const env: Record<string, string> = {};
    if (headed && o.display) {
      env.DISPLAY = o.display;
      env.AGENT_BROWSER_NO_XVFB = '1';
    }
    const data = parseEnvelope(await run(args, { env, timeoutMs }), what);
    if (cmd[0] !== 'close') open.add(profile);
    return data;
  };

  const page = async (profile: string, known: Partial<PageInfo> = {}): Promise<PageInfo> => {
    const url = known.url || str((await cli(profile, ['get', 'url'], 'get url')).url);
    const title = known.title ?? str((await cli(profile, ['get', 'title'], 'get title')).title);
    return { url, title };
  };

  /**
   * After an action that may navigate: give the navigation a moment to start, then wait for the
   * page to load. A slow page is not an error; the caller reports wherever the browser is.
   */
  const settle = async (profile: string) => {
    try {
      if (settleMs > 0) await cli(profile, ['wait', String(settleMs)], 'wait');
      await cli(profile, ['wait', '--load', 'load', '--timeout', String(loadTimeoutMs)], 'wait for load');
    } catch (err) {
      if (!(err instanceof BrowserError) || err.code !== 'timeout') throw err;
    }
  };

  const closeOne = async (profile: string) => {
    await cli(profile, ['close'], 'close');
    open.delete(profile);
    loginMode.delete(profile);
  };

  return {
    open: (profile, url) =>
      guarded(profile, async () => {
        const d = await cli(profile, ['open', url], 'open');
        return page(profile, { url: str(d.url), title: typeof d.title === 'string' ? d.title : undefined });
      }),
    snapshot: (profile, so = {}) =>
      guarded(profile, async () => {
        const d = await cli(profile, so.interactive ? ['snapshot', '-i'] : ['snapshot', '-c'], 'snapshot');
        const refs: Record<string, RefInfo> = {};
        if (d.refs && typeof d.refs === 'object') {
          for (const [k, v] of Object.entries(d.refs as Record<string, unknown>)) {
            const r = (v ?? {}) as Record<string, unknown>;
            refs[k] = {
              ...(typeof r.role === 'string' ? { role: r.role } : {}),
              ...(typeof r.name === 'string' ? { name: r.name } : {}),
            };
          }
        }
        const p = await page(profile, { url: str(d.origin) || undefined });
        return { ...p, text: str(d.snapshot), refs };
      }),
    click: (profile, ref) =>
      guarded(profile, async () => {
        await cli(profile, ['click', normaliseRef(ref)], 'click');
        await settle(profile);
        return page(profile);
      }),
    type: (profile, ref, text, to = {}) =>
      guarded(profile, async () => {
        // fill = clear then type; `--` keeps text that looks like a flag literal.
        await cli(profile, ['fill', normaliseRef(ref), '--', text], 'type');
        if (to.submit) {
          await cli(profile, ['press', '--', 'Enter'], 'press Enter');
          await settle(profile);
        }
        return page(profile);
      }),
    select: (profile, ref, value) =>
      guarded(profile, async () => {
        const d = await cli(profile, ['select', normaliseRef(ref), '--', value], 'select');
        const selected = Array.isArray(d.selected) ? d.selected.map(String) : [value];
        await settle(profile);
        return { ...(await page(profile)), selected };
      }),
    screenshot: (profile, so = {}) =>
      guarded(profile, async () => {
        const file = join(shotDir, `${profile}-${process.pid}-${++shotSeq}.png`);
        const args = ['screenshot'];
        if (so.fullPage) args.push('--full');
        args.push(file);
        const d = await cli(profile, args, 'screenshot');
        const path = str(d.path) || file;
        try {
          const png = readFileSync(path);
          return { ...(await page(profile)), png };
        } catch (err) {
          throw new BrowserError('failed', `screenshot file missing: ${(err as Error).message}`);
        } finally {
          rmSync(path, { force: true });
        }
      }),
    async close(profile) {
      if (profile !== undefined) {
        await guarded(profile, () => closeOne(profile));
        return;
      }
      const all = [...new Set([...open, ...loginMode])];
      await Promise.all(all.map((p) => serial(p, () => closeOne(p).catch(() => {}))));
    },
    login: (profile, url) =>
      guarded(profile, async () => {
        loginMode.add(profile);
        try {
          const d = await cli(profile, url ? ['open', url] : ['open'], 'open (sign-in)');
          return page(profile, { url: str(d.url) || undefined });
        } catch (err) {
          loginMode.delete(profile);
          throw err;
        }
      }),
    finishLogin: (profile) =>
      guarded(profile, async () => {
        if (!loginMode.has(profile)) return;
        // Closing flushes cookies to the profile; the next command relaunches headless.
        await closeOne(profile);
      }),
    status: (profile) =>
      guarded(profile, async () => {
        const base = { profile, open: open.has(profile), login: loginMode.has(profile) };
        if (!base.open) return base;
        try {
          return { ...base, ...(await page(profile)) };
        } catch {
          return base;
        }
      }),
    sessions: async () => [...open].sort(),
  };
}
