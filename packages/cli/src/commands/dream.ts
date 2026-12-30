import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  DATA_SUBDIRS,
  type DreamStatus,
  type OtConfig,
  type DreamDoctorResult as SharedDreamDoctorResult,
} from '@opentruffle/shared';
import { bool, type Command, intOption, requirePositional } from '../command.js';
import type { Ctx } from '../context.js';
import { missingRoute, reachableCore } from '../core-route.js';
import { CliError, EXIT, errorMessage, isAbortError } from '../exit.js';
import { activeProfile, unitActive, userSystemctl } from '../local.js';
import { formatTime, table } from '../output.js';

/**
 * `ot dream …`: Dream status and controls over the API, and the install/post-update smoke test
 * (`ot dream doctor`, §4.7.3).
 *
 * The smoke test runs in core through `POST /dreams/doctor` with an authenticated API client or
 * over the service user's control socket. Core owns the database, supervisor and trainer, and its
 * settings cache sees the new mode at once. Before core is up, the CLI
 * composes the Dream module itself the way core does, with the agent/memory surfaces stubbed
 * (the smoke test does not use them). That path records the outcome in the `dream` setting
 * (`mode`, `mode_reason`); core caches settings, so when the mode changed the CLI restarts core.
 */

export type DreamDoctorResult = Omit<SharedDreamDoctorResult, 'previous_mode' | 'report' | 'skipped'> & {
  previous_mode: SharedDreamDoctorResult['previous_mode'];
  report: unknown;
  skipped?: boolean;
};

/** Overrides for the composed Dream module (tests inject fakes). */
export interface DreamDoctorDeps {
  supervisor?: unknown;
  chat?: unknown;
  doctorRunner?: unknown;
  trainer?: unknown;
}

const coreUnits = ['opentruffle-core.service', 'opentruffle-local.service'];

function unavailable<T extends object>(name: string): T {
  return new Proxy({} as T, {
    get(_t, prop) {
      if (prop === 'then' || typeof prop === 'symbol') return undefined;
      return () => {
        throw new Error(`${name}.${String(prop)} is not available to the smoke test`);
      };
    },
  });
}

export async function runDreamDoctor(
  ctx: Ctx,
  config: OtConfig,
  o: { steps?: number; maxSeqLen?: number; signal: AbortSignal; onLine?: (line: unknown) => void },
): Promise<DreamDoctorResult> {
  const dbPath = join(config.data_dir, DATA_SUBDIRS.db);
  if (!existsSync(dbPath)) {
    throw new CliError(`no database at ${dbPath}: start core once (it creates the database) before the smoke test`);
  }
  const [{ openDb }, kernel, inference, dreamPkg] = await Promise.all([
    import('@opentruffle/db'),
    import('@opentruffle/kernel'),
    import('@opentruffle/inference'),
    import('@opentruffle/dream'),
  ]);
  const overrides = ctx.hook<DreamDoctorDeps>('dreamDoctorDeps') ?? {};
  const log = kernel.createLogger({
    level: ctx.opts.verbose ? 'debug' : 'warn',
    sink: ({ ts: _ts, level, msg, ...fields }) =>
      ctx.err(`${level}: ${msg}${Object.keys(fields).length ? ` ${JSON.stringify(fields)}` : ''}`),
  });
  const clock = kernel.systemClock;
  const db = openDb(dbPath);
  let lock: ReturnType<typeof openDb> | undefined;
  try {
    // Serialise independent installer processes. SQLite releases the write lock
    // on exit, even after a crash. Never hold a transaction on the user's DB.
    try {
      lock = openDb(join(config.data_dir, 'run', 'dream-doctor.sqlite'), { vec: false, busyTimeoutMs: 0 });
      lock.exec('BEGIN IMMEDIATE');
    } catch (e) {
      if (e instanceof Error && 'code' in e && e.code === 'SQLITE_BUSY') {
        throw new CliError('a standalone Dream smoke test is already running', EXIT.tempfail);
      }
      throw e;
    }
    // The socket can be missing during startup or upgrades. Never bypass a
    // running core's exclusive engine lock by creating a second orchestrator.
    const service = await userSystemctl(ctx, ['is-active', '--quiet', ...coreUnits]);
    if (existsSync(controlSocket(ctx)) || service.code === 0) {
      throw new CliError('core is running but local control is unavailable. Retry when core is ready.', EXIT.tempfail);
    }
    if (service.code !== 3 && service.code !== 4) {
      throw new CliError('could not confirm core is stopped. Check the systemd user service.', EXIT.tempfail);
    }
    const settings = kernel.createSettings({ db, clock, log });
    const previous = settings.get('dream').mode;
    const profile = activeProfile(config);
    const supervisor =
      (overrides.supervisor as ReturnType<typeof inference.createSupervisor> | undefined) ??
      inference.createSupervisor({
        config,
        clock,
        log,
        fetch: ctx.deps.fetch,
        initialProfile: profile,
        run: (cmd, args) => ctx.deps.run(cmd, args, { timeoutMs: 15 * 60_000 }),
      });
    const chat =
      (overrides.chat as ReturnType<typeof inference.createChatEngine> | undefined) ??
      inference.createChatEngine({ baseUrl: config.engines.core_url, config, clock, log, fetch: ctx.deps.fetch });
    const noJobs = { enqueue: () => '', register: () => {}, cancel: () => {} };
    const dream = dreamPkg.createDream({
      db,
      bus: kernel.createEventBus({ clock, log }),
      jobs: noJobs,
      clock,
      log,
      settings,
      config,
      chat,
      supervisor,
      agent: unavailable('agent'),
      memory: unavailable('memory'),
      retriever: unavailable('retriever'),
      notifier: { notify: async () => {} },
      profile: () => profile,
      autoStart: false,
      registerJobs: false,
      ...(overrides.trainer ? { trainer: overrides.trainer as never } : {}),
      ...(overrides.doctorRunner ? { doctorRunner: overrides.doctorRunner as never } : {}),
    });
    const outcome = await dream.doctor({
      ...(o.steps ? { steps: o.steps } : {}),
      ...(o.maxSeqLen ? { maxSeqLen: o.maxSeqLen } : {}),
      signal: o.signal,
    });
    await dream.stop().catch(() => undefined);
    return {
      ok: outcome.ok,
      mode: outcome.mode,
      reason: outcome.reason,
      previous_mode: previous,
      report: outcome.report,
      serve_check: outcome.serveCheck,
    };
  } finally {
    lock?.close();
    db.close();
  }
}

const localControl = {
  local: { type: 'boolean', description: "use the service user's control socket on this box" },
} as const;

const controlSocket = (ctx: Ctx) => join(ctx.config().data_dir, 'run', 'control.sock');

// An explicit socket URL keeps saved API keys, cookies and remote endpoints out of local requests.
function dreamClient(ctx: Ctx, local: boolean) {
  return local ? ctx.client({ baseUrl: `unix:${controlSocket(ctx)}`, auth: false, ca: '' }) : ctx.client();
}

function printStatus(ctx: Ctx, s: DreamStatus): void {
  ctx.out(`mode         ${s.mode}${s.mode_reason ? ` (${s.mode_reason})` : ''}`);
  ctx.out(
    `now          ${s.current ? `${s.current.status}${s.phase ? `, ${s.phase}` : ''}${s.pct !== null ? ` ${Math.round(s.pct)}%` : ''}` : 'idle'}`,
  );
  if (s.back_by) ctx.out(`back by      ${formatTime(s.back_by)}`);
  ctx.out(
    `adapter      ${s.active_adapter_id ?? 'base model'}${s.previous_adapter_id ? ` (previous ${s.previous_adapter_id})` : ''}`,
  );
  ctx.out(`lessons      ${s.pending_lessons} pending`);
  ctx.out(`next window  ${formatTime(s.next_window_start)}`);
}

export const dreamCommand: Command = {
  name: 'dream',
  summary: 'nightly learning: status, run now, wake, roll back, smoke test',
  subcommands: [
    {
      name: 'status',
      summary: 'what Dream is doing, recent nights and adapters',
      maxPositionals: 0,
      options: localControl,
      async run(ctx, a) {
        const r = await dreamClient(ctx, bool(a, 'local')).call('GET /dreams');
        if (ctx.json) ctx.printJson(r);
        else {
          printStatus(ctx, r.status);
          if (r.dreams.length) {
            ctx.out('');
            ctx.out(
              table(
                r.dreams
                  .slice(0, 10)
                  .map((d) => [d.night, d.status, d.lessons_count, d.adapter_id ?? '', d.summary ?? '']),
                ['NIGHT', 'STATUS', 'LESSONS', 'ADAPTER', 'SUMMARY'],
              ),
            );
          }
        }
        return EXIT.ok;
      },
    },
    {
      name: 'run-now',
      summary: 'start a Dream now (outside the window)',
      maxPositionals: 0,
      options: localControl,
      async run(ctx, a) {
        const s = await dreamClient(ctx, bool(a, 'local')).call('POST /dreams/run-now');
        if (ctx.json) ctx.printJson({ status: s });
        else printStatus(ctx, s);
        return EXIT.ok;
      },
    },
    {
      name: 'wake',
      summary: 'abort a Dream in progress and bring the engines back',
      maxPositionals: 0,
      options: localControl,
      async run(ctx, a) {
        const s = await dreamClient(ctx, bool(a, 'local')).call('POST /dreams/wake');
        if (ctx.json) ctx.printJson({ status: s });
        else printStatus(ctx, s);
        return EXIT.ok;
      },
    },
    {
      name: 'activate',
      summary: 'switch to an adapter, or `base` for the base model',
      usage: '<adapter-id|base>',
      maxPositionals: 1,
      async run(ctx, a) {
        const id = requirePositional(a, 0, 'adapter id (or base)');
        const client = ctx.client();
        const s =
          id === 'base'
            ? await client.call('POST /adapters/reset')
            : await client.call('POST /adapters/:id/activate', { params: { id } });
        if (ctx.json) ctx.printJson({ status: s });
        else printStatus(ctx, s);
        return EXIT.ok;
      },
    },
    {
      name: 'doctor',
      summary: 'the Dream smoke test: train 5 steps, convert, serve (in core, or on the box with --local)',
      maxPositionals: 0,
      description: `Runs through core via the logged-in API or the local control socket. With --local it uses
only this box. Before core is up, the service user can run it directly. Stops the core and
embedding engines, runs the trainer container's smoke test (load, LoRA targets, 5 steps, save,
GGUF conversion), serves the adapter once with llama-server, and restarts the engines. On
failure Dream switches to insights-only mode (exit 1); on success weight updates are enabled.`,
      options: {
        steps: { type: 'string', value: '<n>', description: 'training steps (default 5)' },
        'max-seq-len': { type: 'string', value: '<n>', description: 'sequence length for the memory check' },
        'no-restart-core': { type: 'boolean', description: 'do not restart core when the Dream mode changed' },
        local: { type: 'boolean', description: 'run on this box, using the control socket when available' },
      },
      async run(ctx, a) {
        const steps0 = intOption(a, 'steps', { min: 1 });
        const maxSeqLen0 = intOption(a, 'max-seq-len', { min: 128 });
        const remote = bool(a, 'local') ? null : await reachableCore(ctx);
        const client = remote ?? (ctx.deps.uid !== 0 && existsSync(controlSocket(ctx)) ? dreamClient(ctx, true) : null);
        if (client) {
          if (!ctx.json)
            ctx.err('running the Dream smoke test in core (this stops the core engine for a few minutes)…');
          try {
            const r = await ctx.deps.interrupts.scope((signal) =>
              client.call('POST /dreams/doctor', {
                body: { ...(steps0 ? { steps: steps0 } : {}), ...(maxSeqLen0 ? { max_seq_len: maxSeqLen0 } : {}) },
                signal,
                timeoutMs: 60 * 60_000,
              }),
            );
            if (ctx.json) ctx.printJson({ ...r, via: 'core', core_restarted: false });
            else if (r.skipped) ctx.out(r.reason ?? 'nothing to test on this profile');
            else {
              ctx.out(r.ok ? 'smoke test passed: Dream will update weights' : `smoke test failed: ${r.reason}`);
              if (!r.ok) ctx.out('Dream runs in insights-only mode (lessons and insights, no weight updates).');
            }
            return r.ok ? EXIT.ok : EXIT.error;
          } catch (err) {
            if (isAbortError(err)) throw new CliError('smoke test interrupted', EXIT.interrupted);
            if (!missingRoute(err)) throw err;
            throw new CliError(
              'the running core does not support Dream doctor here. Please update core.',
              EXIT.tempfail,
            );
          }
        }
        if (ctx.deps.uid === 0) {
          throw new CliError('run the smoke test as the service user: sudo -u opentruffle ot dream doctor', EXIT.usage);
        }
        const config = ctx.config();
        const profile = activeProfile(config);
        if (profile !== 'standard' && profile !== 'lean' && profile !== 'turbo') {
          const msg = `Dream weight updates need the standard, lean, or turbo profile (active: ${profile}); nothing to test`;
          if (ctx.json) ctx.printJson({ ok: true, skipped: true, reason: msg });
          else ctx.out(msg);
          return EXIT.ok;
        }
        let result: DreamDoctorResult;
        try {
          if (!ctx.json) ctx.err('running the Dream smoke test (this stops the core engine for a few minutes)…');
          const steps = intOption(a, 'steps', { min: 1 });
          const maxSeqLen = intOption(a, 'max-seq-len', { min: 128 });
          result = await ctx.deps.interrupts.scope((signal) =>
            runDreamDoctor(ctx, config, {
              signal,
              ...(steps ? { steps } : {}),
              ...(maxSeqLen ? { maxSeqLen } : {}),
            }),
          );
        } catch (err) {
          if (isAbortError(err)) throw new CliError('smoke test interrupted', EXIT.interrupted);
          if (err instanceof CliError) throw err;
          throw new CliError(`smoke test could not run: ${errorMessage(err)}`);
        }
        let restarted = false;
        if (result.mode !== result.previous_mode && !bool(a, 'no-restart-core')) {
          for (const unit of coreUnits) {
            if (!(await unitActive(ctx, unit))) continue;
            const r = await userSystemctl(ctx, ['try-restart', unit]);
            restarted = r.code === 0;
            if (!restarted) ctx.err(`! could not restart ${unit} (${r.stderr.trim() || `exit ${r.code}`})`);
            break;
          }
        }
        if (ctx.json) ctx.printJson({ ...result, core_restarted: restarted });
        else {
          ctx.out(result.ok ? 'smoke test passed: Dream will update weights' : `smoke test failed: ${result.reason}`);
          if (!result.ok) ctx.out('Dream runs in insights-only mode (lessons and insights, no weight updates).');
          if (restarted) ctx.out('core restarted to pick up the new Dream mode');
        }
        return result.ok ? EXIT.ok : EXIT.error;
      },
    },
  ],
};
