import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import type { InstallSession } from '@opentruffle/shared';
import type { Ctx } from '../context.js';
import { CliError, EXIT, errorMessage, UsageError } from '../exit.js';
import type { ApiClient } from '../http/client.js';

/**
 * Drives an install or connection session (§3.4 Apps: `POST /apps/install`, then
 * `POST /apps/install/:session/step` with answers) from the terminal: forms are filled from
 * `--answer id=value` / `--answers-file`, or asked interactively (secrets without echo); OAuth,
 * device-code and browser sign-ins print where to go and poll until the server moves on.
 */

export interface SessionInputs {
  answers: Record<string, string>;
  /** Files for `files` steps, by step id. */
  files: Record<string, string[]>;
  /** How long to wait for sign-ins that happen elsewhere (OAuth, device code, browser). */
  signInTimeoutMs: number;
  pollMs: number;
}

export function parseAnswers(ctx: Ctx, pairs: string[], answersFile?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (answersFile) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(resolve(ctx.deps.cwd, answersFile), 'utf8'));
    } catch (err) {
      throw new UsageError(`cannot read --answers-file ${answersFile}: ${errorMessage(err)}`);
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      throw new UsageError('--answers-file must hold a JSON object');
    for (const [k, v] of Object.entries(raw)) out[k] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  for (const p of pairs) {
    const eq = p.indexOf('=');
    if (eq <= 0) throw new UsageError(`--answer expects id=value, got "${p}"`);
    out[p.slice(0, eq)] = p.slice(eq + 1);
  }
  return out;
}

export function parseFileAnswers(pairs: string[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const p of pairs) {
    const eq = p.indexOf('=');
    if (eq <= 0) throw new UsageError(`--file expects step-id=path, got "${p}"`);
    const id = p.slice(0, eq);
    out[id] = [...(out[id] ?? []), p.slice(eq + 1)];
  }
  return out;
}

const TERMINAL = new Set<InstallSession['status']>(['done', 'error', 'cancelled']);

export async function driveSession(
  ctx: Ctx,
  client: ApiClient,
  start: InstallSession,
  inputs: SessionInputs,
): Promise<InstallSession> {
  return ctx.deps.interrupts.scope(async (signal) => {
    let s = start;
    const used = new Set<string>();
    let lastProgress = '';
    let lastError: string | null = null;
    let lastDeviceKey: string | null = null;
    let waitingSince: number | null = null;
    const step = async (answers: Record<string, unknown>) => {
      s = await client.call('POST /apps/install/:session/step', {
        params: { session: s.id },
        body: { answers },
        signal,
      });
      waitingSince = null;
    };
    const poll = async () => {
      await ctx.deps.sleep(inputs.pollMs, signal);
      s = await client.call('GET /apps/install/:session', { params: { session: s.id }, signal });
    };
    const waitElsewhere = async (what: string) => {
      waitingSince ??= ctx.deps.now();
      if (ctx.deps.now() - waitingSince > inputs.signInTimeoutMs) {
        throw new CliError(`timed out waiting for ${what}`, EXIT.timeout);
      }
      await poll();
    };
    try {
      while (!TERMINAL.has(s.status)) {
        const p = s.prompt;
        if (s.error && s.error !== lastError) ctx.err(`  ! ${s.error}`);
        lastError = s.error;
        if (!p || s.status === 'running') {
          if (p?.type === 'progress') {
            const msg = [p.message, ...(p.log ?? [])].join('\n');
            if (msg !== lastProgress) ctx.err(`  … ${p.message}`);
            lastProgress = msg;
          }
          await poll();
          continue;
        }
        switch (p.type) {
          case 'form': {
            const answers: Record<string, string> = {};
            for (const f of p.fields) {
              const given = inputs.answers[f.id];
              // An answer the server rejected is not sent twice; ask instead.
              if (given !== undefined && !(s.error && used.has(f.id))) {
                answers[f.id] = given;
                used.add(f.id);
                continue;
              }
              const q = `${f.label}${f.help ? ` (${f.help})` : ''}${f.optional ? ' [optional]' : ''}: `;
              const v = f.secret ? await ctx.io.promptSecret(q) : await ctx.io.prompt(q);
              if (v === null) {
                if (f.optional) continue;
                throw new CliError(
                  `step "${s.step_type ?? 'form'}" needs ${f.id} (${f.label}): pass --answer ${f.id}=…`,
                  EXIT.usage,
                );
              }
              answers[f.id] = v;
              used.add(f.id);
            }
            await step(answers);
            break;
          }
          case 'files': {
            const paths = inputs.files[p.id];
            if (!paths?.length || (s.error && used.has(`file:${p.id}`))) {
              throw new CliError(`step "${p.label}" needs files: pass --file ${p.id}=<path>`, EXIT.usage);
            }
            used.add(`file:${p.id}`);
            const files = paths.map((f) => {
              const path = resolve(ctx.deps.cwd, f);
              try {
                return { name: basename(path), data: readFileSync(path).toString('base64') };
              } catch (err) {
                throw new CliError(`cannot read ${f}: ${errorMessage(err)}`, EXIT.usage);
              }
            });
            await step({ [p.id]: files });
            break;
          }
          case 'oauth': {
            if (waitingSince === null) {
              ctx.err(`Sign in: open this URL in a browser that can reach the box:\n  ${p.authorize_url}`);
              if (ctx.interactive) {
                const pasted = await ctx.io.prompt(
                  'Press Enter once signed in, or paste the URL you were redirected to if it did not load: ',
                );
                if (pasted?.trim()) {
                  const answers = oauthAnswers(pasted.trim());
                  if (!answers) throw new UsageError('that does not look like a redirect URL with code and state');
                  await step(answers);
                  break;
                }
              }
            }
            await waitElsewhere('the OAuth sign-in');
            break;
          }
          case 'device_code': {
            const expired = Boolean(s.error && /expir/i.test(s.error));
            if (expired) {
              if (ctx.interactive) {
                const retry = await ctx.io.prompt('Press Enter to request a new code, or Ctrl+C to cancel: ');
                if (retry !== null) {
                  lastDeviceKey = null;
                  await step({ restart: true });
                  break;
                }
              }
              throw new CliError(s.error ?? 'device sign-in code expired', EXIT.timeout);
            }
            const deviceKey = `${p.verification_uri}\0${p.user_code}`;
            if (deviceKey !== lastDeviceKey) {
              lastDeviceKey = deviceKey;
              waitingSince = null;
              ctx.err(`Sign in: go to ${p.verification_uri} and enter the code ${p.user_code}`);
            }
            await waitElsewhere('the device sign-in');
            break;
          }
          case 'browser_login': {
            if (waitingSince === null) {
              ctx.err(`Sign in through the box's browser: ${p.vnc_url} (profile ${p.profile})`);
              if (ctx.interactive) {
                const done = await ctx.io.prompt('Press Enter when you are signed in: ');
                if (done !== null) {
                  await step({ done: true });
                  break;
                }
              }
            }
            await waitElsewhere('the browser sign-in');
            break;
          }
          case 'welcome':
            await step({ done: true });
            break;
          case 'progress':
            if (p.message !== lastProgress) ctx.err(`  … ${p.message}`);
            lastProgress = p.message;
            await poll();
            break;
        }
      }
      return s;
    } catch (err) {
      if (signal.aborted) {
        await client.call('DELETE /apps/install/:session', { params: { session: s.id } }).catch(() => undefined);
        throw new CliError('install cancelled', EXIT.interrupted);
      }
      throw err;
    }
  });
}

/** `{code, state, iss?, error?}` from a pasted OAuth redirect URL. */
export function oauthAnswers(url: string): Record<string, string> | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const state = u.searchParams.get('state');
  const code = u.searchParams.get('code');
  const error = u.searchParams.get('error');
  if (!state || (!code && !error)) return null;
  const out: Record<string, string> = { state };
  if (code) out.code = code;
  if (error) out.error = error;
  const iss = u.searchParams.get('iss');
  if (iss) out.iss = iss;
  return out;
}

/** Print the outcome of a finished session; returns the exit code. */
export function reportSession(ctx: Ctx, s: InstallSession, what: string): number {
  if (s.status === 'done') {
    if (ctx.json) ctx.printJson({ ok: true, session: s });
    else {
      ctx.out(`${what}: ${s.app_id}${s.connection_id ? ` (connection ${s.connection_id})` : ''}`);
      if (s.prompt?.type === 'welcome') ctx.out(`\n${s.prompt.markdown}`);
    }
    return EXIT.ok;
  }
  const code = s.status === 'cancelled' ? EXIT.interrupted : EXIT.error;
  if (ctx.json) ctx.printJson({ ok: false, session: s, error: s.error });
  else ctx.err(`${what} ${s.status}${s.error ? `: ${s.error}` : ''}`);
  return code;
}
