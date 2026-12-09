import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import {
  type BrowserDriver,
  BrowserError,
  cancelled,
  checkProfile,
  classifyError,
  MAX_SCREENSHOT_BYTES,
  normaliseRef,
  originAllowed,
  type PageInfo,
  type RefInfo,
  validateDriverUrl,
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
  /** Killed because the operation's signal aborted. */
  cancelled?: boolean;
}

/** Runs the agent-browser binary; injectable for tests. `signal` kills the command. */
export type CliRunner = (
  args: string[],
  o: { env?: Record<string, string>; timeoutMs: number; signal?: AbortSignal },
) => Promise<CliResult>;

export function nodeCliRunner(bin = 'agent-browser'): CliRunner {
  return (args, o) =>
    new Promise((resolve) => {
      if (o.signal?.aborted) {
        resolve({ code: null, stdout: '', stderr: 'cancelled', cancelled: true });
        return;
      }
      const child = spawn(bin, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...o.env },
      });
      let wasCancelled = false;
      const onAbort = () => {
        wasCancelled = true;
        child.kill('SIGKILL');
      };
      o.signal?.addEventListener('abort', onAbort, { once: true });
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
        o.signal?.removeEventListener('abort', onAbort);
        resolve({ code: null, stdout, stderr: `${stderr}${err.message}` });
      });
      child.once('close', (code) => {
        clearTimeout(t);
        o.signal?.removeEventListener('abort', onAbort);
        resolve({
          code,
          stdout,
          stderr,
          ...(timedOut ? { timedOut } : {}),
          ...(wasCancelled ? { cancelled: true } : {}),
        });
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
  /**
   * Deadline for one whole operation (a click is click + wait + wait for load + url + title),
   * default 75 s: below the HTTP driver's 90 s, so core gets an answer before it gives up.
   */
  operationTimeoutMs?: number;
  /** Pause after a click, submit or select so a navigation it starts can begin (default 300 ms). */
  settleMs?: number;
  /** How long to wait for that navigation's page load before reporting the page (default 15 s). */
  loadTimeoutMs?: number;
  /** Folder for screenshot files (default: a temp dir). */
  tmpDir?: string;
  /** Maximum concurrent open profiles before the least-recently-used non-login profile is closed (default 4; 0 disables). */
  maxOpenProfiles?: number;
  /** Close open non-login profiles idle longer than this (default 15 min; 0 disables). */
  idleTimeoutMs?: number;
}

export const sessionName = (profile: string) => `ot-${profile}`;

interface Envelope {
  success?: boolean;
  data?: Record<string, unknown> | null;
  error?: string | null;
}

function parseEnvelope(r: CliResult, what: string): Record<string, unknown> {
  if (r.cancelled) throw cancelled();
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
  const operationTimeoutMs = o.operationTimeoutMs ?? 75_000;
  const settleMs = o.settleMs ?? 300;
  const loadTimeoutMs = o.loadTimeoutMs ?? 15_000;
  const maxOpenProfiles = o.maxOpenProfiles ?? 4;
  const idleTimeoutMs = o.idleTimeoutMs ?? 15 * 60_000;
  const loginMode = new Set<string>();
  const open = new Set<string>();
  const lastUsed = new Map<string, number>();
  const queues = new Map<string, Promise<unknown>>();
  const shotDir = o.tmpDir ?? mkdtempSync(join(tmpdir(), 'ot-browser-shots-'));
  let shotSeq = 0;
  let idleTimer: ReturnType<typeof setInterval> | null = null;

  const touch = (profile: string) => {
    lastUsed.delete(profile);
    lastUsed.set(profile, Date.now());
  };

  const stopIdleTimerIfEmpty = () => {
    if (open.size === 0 && idleTimer) {
      clearInterval(idleTimer);
      idleTimer = null;
    }
  };

  const ensureIdleTimer = () => {
    if (idleTimeoutMs <= 0 || idleTimer) return;
    const interval = Math.max(1000, Math.min(idleTimeoutMs, 60_000));
    idleTimer = setInterval(() => {
      const cutoff = Date.now() - idleTimeoutMs;
      for (const [p, ts] of [...lastUsed.entries()]) {
        if (!open.has(p) || loginMode.has(p)) continue;
        if (ts <= cutoff) void serial(p, () => closeOne(p).catch(() => {}));
      }
      stopIdleTimerIfEmpty();
    }, interval);
    idleTimer.unref();
  };

  const evictIfFull = async (incoming: string) => {
    if (maxOpenProfiles <= 0 || open.has(incoming) || open.size < maxOpenProfiles) return;
    // Evict least-recently-used non-login profiles until there is room.
    for (const candidate of [...lastUsed.keys()]) {
      if (open.size < maxOpenProfiles) break;
      if (candidate === incoming || !open.has(candidate) || loginMode.has(candidate)) continue;
      await serial(candidate, () => closeOne(candidate).catch(() => {}));
    }
  };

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

  /**
   * One operation for a validated profile: queued behind the profile's other commands, skipped
   * if the caller gave up while it waited, and given its own deadline once it starts. `fn` gets
   * the signal to pass to every CLI step. An invalid profile rejects instead of throwing.
   */
  const guarded = <T>(profile: string, signal: AbortSignal | undefined, fn: (s: AbortSignal) => Promise<T>) => {
    try {
      checkProfile(profile);
    } catch (err) {
      return Promise.reject(err);
    }
    return serial(profile, async () => {
      if (signal?.aborted) throw cancelled();
      const deadline = AbortSignal.timeout(operationTimeoutMs);
      const s = signal ? AbortSignal.any([signal, deadline]) : deadline;
      try {
        return await fn(s);
      } catch (err) {
        if (err instanceof BrowserError && err.code === 'cancelled' && deadline.aborted && !signal?.aborted) {
          throw new BrowserError(
            'timeout',
            `the browser did not finish within ${Math.round(operationTimeoutMs / 1000)} s`,
          );
        }
        throw err;
      }
    });
  };

  const cli = async (
    profile: string,
    cmd: string[],
    what = cmd[0]!,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> => {
    if (signal?.aborted) throw cancelled();
    if (cmd[0] !== 'close') await evictIfFull(profile);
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
    const r = await run(args, { env, timeoutMs, ...(signal ? { signal } : {}) });
    if (signal?.aborted && !r.cancelled && r.code !== 0) throw cancelled();
    const data = parseEnvelope(r, what);
    if (cmd[0] !== 'close') {
      open.add(profile);
      touch(profile);
      ensureIdleTimer();
    }
    return data;
  };

  const page = async (profile: string, known: Partial<PageInfo> = {}, signal?: AbortSignal): Promise<PageInfo> => {
    const url = known.url || str((await cli(profile, ['get', 'url'], 'get url', signal)).url);
    const title = known.title ?? str((await cli(profile, ['get', 'title'], 'get title', signal)).title);
    return { url, title };
  };

  /**
   * After an action that may navigate: give the navigation a moment to start, then wait for the
   * page to load. A slow page is not an error; the caller reports wherever the browser is.
   */
  const settle = async (profile: string, signal?: AbortSignal) => {
    try {
      if (settleMs > 0) await cli(profile, ['wait', String(settleMs)], 'wait', signal);
      await cli(profile, ['wait', '--load', 'load', '--timeout', String(loadTimeoutMs)], 'wait for load', signal);
    } catch (err) {
      if (!(err instanceof BrowserError) || err.code !== 'timeout') throw err;
    }
  };

  const closeOne = async (profile: string) => {
    await cli(profile, ['close'], 'close');
    open.delete(profile);
    lastUsed.delete(profile);
    loginMode.delete(profile);
    stopIdleTimerIfEmpty();
  };

  return {
    open: (profile, url, oo = {}) =>
      guarded(profile, oo.signal, async (signal) => {
        const safeUrl = validateDriverUrl(url, { allowBlank: true });
        const d = await cli(profile, ['open', safeUrl], 'open', signal);
        return page(profile, { url: str(d.url), title: typeof d.title === 'string' ? d.title : undefined }, signal);
      }),
    snapshot: (profile, so = {}) =>
      guarded(profile, so.signal, async (signal) => {
        const d = await cli(profile, so.interactive ? ['snapshot', '-i'] : ['snapshot', '-c'], 'snapshot', signal);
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
        const p = await page(profile, { url: str(d.origin) || undefined }, signal);
        return { ...p, text: str(d.snapshot), refs };
      }),
    click: (profile, ref, co = {}) =>
      guarded(profile, co.signal, async (signal) => {
        await cli(profile, ['click', normaliseRef(ref)], 'click', signal);
        await settle(profile, signal);
        return page(profile, {}, signal);
      }),
    type: (profile, ref, text, to = {}) =>
      guarded(profile, to.signal, async (signal) => {
        const target = normaliseRef(ref);
        if (to.allowedOrigins) {
          // Same queue slot as the fill: if the page navigates after this check, the ref belongs to
          // the old document and the fill fails as a stale ref instead of landing on the new page.
          const here = str((await cli(profile, ['get', 'url'], 'get url', signal)).url);
          if (!originAllowed(here, to.allowedOrigins)) {
            let host = here;
            try {
              host = new URL(here).host || here;
            } catch {
              // keep the raw value
            }
            throw new BrowserError(
              'forbidden',
              `the stored credentials of this profile are not for ${host || 'this page'}; they are only filled on ${to.allowedOrigins.join(', ')}`,
            );
          }
        }
        // fill = clear then type; `--` keeps text that looks like a flag literal.
        await cli(profile, ['fill', target, '--', text], 'type', signal);
        if (to.submit) {
          await cli(profile, ['press', '--', 'Enter'], 'press Enter', signal);
          await settle(profile, signal);
        }
        return page(profile, {}, signal);
      }),
    select: (profile, ref, value, so = {}) =>
      guarded(profile, so.signal, async (signal) => {
        const d = await cli(profile, ['select', normaliseRef(ref), '--', value], 'select', signal);
        const selected = Array.isArray(d.selected) ? d.selected.map(String) : [value];
        await settle(profile, signal);
        return { ...(await page(profile, {}, signal)), selected };
      }),
    screenshot: (profile, so = {}) =>
      guarded(profile, so.signal, async (signal) => {
        mkdirSync(shotDir, { recursive: true, mode: 0o700 });
        const realShotDir = realpathSync(shotDir);
        const file = join(realShotDir, `${profile}-${process.pid}-${++shotSeq}.png`);
        const args = ['screenshot'];
        if (so.fullPage) args.push('--full');
        args.push(file);
        let target = file;
        try {
          const d = await cli(profile, args, 'screenshot', signal);
          const reported = str(d.path);
          if (reported) {
            let resolved: string;
            try {
              resolved = realpathSync(reported);
            } catch {
              throw new BrowserError('failed', 'screenshot file path is unreadable');
            }
            if (!resolved.startsWith(realShotDir + sep)) {
              throw new BrowserError('failed', 'screenshot file path escaped temp directory');
            }
            target = resolved;
          }
          const st = statSync(target);
          if (st.size > MAX_SCREENSHOT_BYTES) {
            throw new BrowserError(
              'failed',
              `screenshot exceeds ${Math.round(MAX_SCREENSHOT_BYTES / (1024 * 1024))} MiB limit`,
            );
          }
          const png = readFileSync(target);
          return { ...(await page(profile, {}, signal)), png };
        } catch (err) {
          if (err instanceof BrowserError) throw err;
          throw new BrowserError('failed', `screenshot file missing: ${(err as Error).message}`);
        } finally {
          rmSync(file, { force: true });
          if (target !== file) rmSync(target, { force: true });
        }
      }),
    async close(profile) {
      if (profile !== undefined) {
        await guarded(profile, undefined, () => closeOne(profile));
        return;
      }
      const all = [...new Set([...open, ...loginMode])];
      await Promise.all(all.map((p) => serial(p, () => closeOne(p).catch(() => {}))));
    },
    login: (profile, url) =>
      guarded(profile, undefined, async () => {
        const safeUrl = url !== undefined ? validateDriverUrl(url) : undefined;
        loginMode.add(profile);
        try {
          const d = await cli(profile, safeUrl ? ['open', safeUrl] : ['open'], 'open (sign-in)');
          return page(profile, { url: str(d.url) || undefined });
        } catch (err) {
          loginMode.delete(profile);
          throw err;
        }
      }),
    finishLogin: (profile) =>
      guarded(profile, undefined, async () => {
        if (!loginMode.has(profile)) return;
        // Closing flushes cookies to the profile; the next command relaunches headless.
        await closeOne(profile);
      }),
    status: (profile) =>
      guarded(profile, undefined, async () => {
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
