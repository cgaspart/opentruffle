import {
  APP_LIMITS,
  AppCycleJobPayload,
  type CardDraft,
  type Connection,
  type ContextItemDraft,
  type ContextSink,
  CycleLine,
  CycleResult,
  JOB_TYPES,
  type JobCtx,
  type ScheduleSpec,
} from '@opentruffle/shared';
import { type AppsRuntime, appDataDir, appEnv, connectionCtx } from './connections.js';

// ---------------------------------------------------------------------------
// Background cycles (§4.9 Runtime, A1–A5): run the app's cycle command (or a built-in app's
// cycle function), parse its JSONL stdout, hand context items to the ContextSink, and count
// auth failures — three consecutive ones set `needs_auth`, upsert a sign-in card and push.
// ---------------------------------------------------------------------------

/** Default wall-clock limit for one cycle. */
export const CYCLE_TIMEOUT_MS = 10 * 60_000;

export type ParsedCycleLine = CycleLine | { type: 'invalid'; raw: string; error: string };

/** Parse one stdout line. Blank lines yield null; anything that is not a valid CycleLine is `invalid`. */
export function parseCycleLine(raw: string): ParsedCycleLine | null {
  const line = raw.trim();
  if (!line) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(line);
  } catch {
    return { type: 'invalid', raw: line.slice(0, 500), error: 'not JSON' };
  }
  const r = CycleLine.safeParse(obj);
  if (!r.success) {
    return {
      type: 'invalid',
      raw: line.slice(0, 500),
      error: r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    };
  }
  return r.data;
}

export const signInCardKey = (connectionId: string) => `app-auth:${connectionId}`;

/** The A5 sign-in card. Navigates to the reconnect flow in Settings. */
export function signInCard(o: { appId: string; appName: string; connection: Connection; detail?: string }): CardDraft {
  return {
    kind: 'action',
    app_id: o.appId,
    connection_id: o.connection.id,
    title: `Sign in to ${o.appName} again`,
    body: `${o.connection.label}: ${o.detail?.trim() || 'the app could not sign in three times in a row'}. I paused it until you reconnect.`,
    data: { prompt: `Reconnect ${o.appName} (${o.connection.label}) so I can keep using it.` },
    actions: [
      {
        type: 'navigate',
        id: 'reconnect',
        label: 'Reconnect',
        style: 'primary',
        icon: 'ArrowsClockwise',
        href: `/settings/apps/${encodeURIComponent(o.appId)}?reconnect=${encodeURIComponent(o.connection.id)}`,
      },
    ],
    priority: 90,
    dedupe_key: signInCardKey(o.connection.id),
  };
}

/** Implementation of `AppsRuntime.authFailed`. */
export async function recordAuthFailure(rt: AppsRuntime, connectionId: string, detail?: string): Promise<boolean> {
  const conn = rt.repo.connection(connectionId);
  if (!conn) return false;
  const n = rt.repo.incrementAuthFailures(connectionId);
  rt.deps.log.warn('app auth failure', { app: conn.app_id, connection: connectionId, count: n, detail });
  if (n < APP_LIMITS.authFailuresBeforeIntervention || conn.status === 'needs_auth') return false;
  rt.repo.setStatus(connectionId, 'needs_auth');
  const app = rt.repo.app(conn.app_id);
  const appName = app?.name ?? conn.app_id;
  rt.repo.audit('system', 'app.needs_auth', connectionId, {
    app_id: conn.app_id,
    failures: n,
    ...(detail ? { detail } : {}),
  });
  rt.deps.bus.emit('app.needs_auth', {
    app_id: conn.app_id,
    connection_id: connectionId,
    ...(detail ? { detail } : {}),
  });
  try {
    rt.deps.cards.upsert(signInCard({ appId: conn.app_id, appName, connection: conn, ...(detail ? { detail } : {}) }));
  } catch (err) {
    rt.deps.log.error('could not create the sign-in card', { connection: connectionId, err: String(err) });
  }
  await rt.deps.notifier
    .notify({
      title: `${appName} needs you to sign in`,
      body: `${conn.label}: reconnect it in Settings so I can keep using it.`,
      urgency: 'high',
      link: `/settings/apps/${encodeURIComponent(conn.app_id)}?reconnect=${encodeURIComponent(conn.id)}`,
      tag: signInCardKey(connectionId),
    })
    .catch((err: unknown) => rt.deps.log.warn('sign-in push failed', { err: String(err) }));
  await rt.foreground.restart(connectionId).catch(() => undefined);
  return true;
}

/** Implementation of `AppsRuntime.authOk`: reset the counter; a needs_auth connection becomes ok again. */
export async function recordAuthOk(rt: AppsRuntime, connectionId: string): Promise<void> {
  const conn = rt.repo.connection(connectionId);
  if (!conn) return;
  if (conn.consecutive_auth_failures === 0 && conn.status !== 'needs_auth') return;
  rt.repo.setStatus(connectionId, conn.status === 'needs_auth' ? 'ok' : conn.status, 0);
  if (conn.status === 'needs_auth') {
    const card = rt.deps.cards.active().find((c) => c.dedupe_key === signInCardKey(connectionId));
    if (card) rt.deps.cards.remove(card.id);
    rt.repo.audit('system', 'app.auth_restored', connectionId, { app_id: conn.app_id });
  }
}

interface CycleRun {
  items: number;
  authFailures: number;
  needsAuth: boolean;
  invalid: number;
}

/** A sink wrapper that stamps app and connection, counts items and never lets an app impersonate another. */
function stampingSink(rt: AppsRuntime, conn: Connection, run: CycleRun): ContextSink {
  return {
    async submit(item: ContextItemDraft) {
      await rt.deps.sink.submit({ ...item, app_id: conn.app_id, connection_id: conn.id });
      run.items++;
    },
  };
}

/** `AppsApi.runCycle`. */
export async function runCycle(rt: AppsRuntime, connectionId: string, signal?: AbortSignal): Promise<CycleResult> {
  const conn = rt.repo.connection(connectionId);
  if (!conn) return { items: 0, auth_failure: false, error: `unknown connection ${connectionId}` };
  const app = rt.repo.app(conn.app_id);
  if (!app) return { items: 0, auth_failure: false, error: `unknown app ${conn.app_id}` };
  const skip = (status: string, error: string, auth = false): CycleResult => {
    rt.repo.patchState(conn.id, { last_cycle_at: rt.deps.clock.now(), last_cycle_status: status, last_error: error });
    return { items: 0, auth_failure: auth, error };
  };
  if (!app.enabled || conn.status === 'disabled') return skip('skipped', 'disabled');
  if (conn.status === 'needs_auth') return skip('skipped', 'needs_auth: reconnect required', true);
  if (rt.deps.settings.get('airgap') && app.manifest.requires_internet) return skip('skipped', 'air-gap mode');

  const log = rt.deps.log.child({ app: conn.app_id, connection: conn.id });
  const run: CycleRun = { items: 0, authFailures: 0, needsAuth: false, invalid: 0 };
  const started = rt.deps.clock.now();
  let error: string | undefined;
  let cursor: string | undefined;

  const onAuthFailure = async (detail?: string) => {
    run.authFailures++;
    if (await rt.authFailed(conn.id, detail)) run.needsAuth = true;
  };

  const builtin = rt.builtins.get(conn.app_id);
  try {
    if (builtin) {
      if (!builtin.background) return skip('skipped', 'this app has no background cycle');
      const ctx = connectionCtx(rt, conn, builtin);
      const failed: Promise<void>[] = [];
      ctx.authFailed = (detail) => {
        failed.push(onAuthFailure(detail));
      };
      const ac = new AbortController();
      const onAbort = () => ac.abort(signal?.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
      const cancelTimeout = rt.deps.clock.setTimeout(() => ac.abort(new Error('cycle timed out')), CYCLE_TIMEOUT_MS);
      try {
        const res = CycleResult.parse(await builtin.background.cycle(ctx, stampingSink(rt, conn, run), ac.signal));
        await Promise.all(failed);
        if (res.auth_failure && run.authFailures === 0) await onAuthFailure(res.error);
        if (res.error) error = res.error;
        if (res.cursor !== undefined) {
          cursor = res.cursor;
          rt.repo.patchState(conn.id, { cursor: res.cursor });
        }
      } finally {
        cancelTimeout();
        signal?.removeEventListener('abort', onAbort);
      }
    } else {
      if (!app.manifest.background) return skip('skipped', 'this app has no background cycle');
      const runtime = rt.repo.runtime(app.id);
      const runner =
        runtime?.runner === 'podman'
          ? rt.runners.podman
          : runtime?.runner === 'process'
            ? rt.runners.process
            : undefined;
      if (!runtime || !runner) return skip('error', `no runner available for ${app.id}`);
      // A4: the cycle may call its own foreground tools through OT_MCP_URL.
      const fg = app.manifest.foreground ? await rt.foreground.acquire(conn.id) : null;
      try {
        const env = await appEnv(rt, app.id, conn, {
          container: runner.kind === 'podman',
          ...(fg ? { mcpUrl: fg.url } : {}),
        });
        // Lines are handled in order: context submits and auth failures are awaited one by one.
        let chain: Promise<void> = Promise.resolve();
        const handle = async (raw: string) => {
          const l = parseCycleLine(raw);
          if (!l) return;
          switch (l.type) {
            case 'context':
              if (run.needsAuth) return;
              await stampingSink(rt, conn, run).submit({
                app_id: app.id,
                content: l.content,
                uris: l.uris,
                priority: l.priority,
                ...(l.external_id ? { external_id: l.external_id } : {}),
                ...(l.occurred_at !== undefined ? { occurred_at: l.occurred_at } : {}),
              });
              return;
            case 'auth_failure':
              await onAuthFailure(l.detail);
              return;
            case 'log':
              log[l.level === 'debug' ? 'debug' : l.level](`app: ${l.msg}`);
              return;
            case 'invalid':
              run.invalid++;
              log.debug('ignored non-JSONL stdout line', { line: l.raw, error: l.error });
          }
        };
        const outcome = await runner.run(
          {
            appId: app.id,
            connectionId: conn.id,
            ...(runtime.image_ref ? { image: runtime.image_ref } : {}),
            ...(runtime.source_dir ? { sourceDir: runtime.source_dir } : {}),
            command: app.manifest.background.command,
            env,
            dataDir: appDataDir(rt, app.id),
            egress: app.manifest.network?.egress ?? [],
          },
          {
            onStdoutLine: (line) => {
              chain = chain
                .then(() => handle(line))
                .catch((err: unknown) => {
                  error ??= `context submit failed: ${String(err)}`;
                });
            },
            onStderrLine: (line) => log.debug('app stderr', { line }),
            ...(signal ? { signal } : {}),
            timeoutMs: CYCLE_TIMEOUT_MS,
          },
        );
        await chain;
        if (outcome.killed) error = outcome.killed === 'timeout' ? 'cycle timed out' : 'cycle aborted';
        else if (outcome.code !== 0) {
          error = `cycle exited with ${outcome.code}${outcome.stderrTail ? `: ${outcome.stderrTail.trim().split('\n').slice(-3).join(' | ')}` : ''}`;
        }
      } finally {
        await fg?.release();
      }
    }
  } catch (err) {
    error = (err as Error).message;
    log.error('background cycle failed', { err: error });
  }

  if (run.authFailures === 0 && !error) await rt.authOk(conn.id);
  const status = run.needsAuth ? 'needs_auth' : error ? 'error' : 'ok';
  rt.repo.patchState(conn.id, { last_cycle_at: started, last_cycle_status: status, last_error: error ?? null });
  log.info('background cycle finished', {
    items: run.items,
    auth_failures: run.authFailures,
    invalid_lines: run.invalid,
    ms: rt.deps.clock.now() - started,
    ...(error ? { error } : {}),
  });
  return {
    items: run.items,
    auth_failure: run.authFailures > 0,
    ...(error ? { error } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
  };
}

/** `JOB_TYPES.appCycle` handler: one connection, or every enabled connection of an app. */
export function registerCycleJob(rt: AppsRuntime): void {
  rt.deps.jobs.register(
    JOB_TYPES.appCycle,
    async (payload: unknown, ctx: JobCtx) => {
      const p = AppCycleJobPayload.parse(payload ?? {});
      const ids = p.connection_id
        ? [p.connection_id]
        : p.app_id
          ? rt.repo
              .connections(p.app_id)
              .filter((c) => c.status === 'ok')
              .map((c) => c.id)
          : [];
      const results: Record<string, CycleResult> = {};
      for (const id of ids) {
        if (ctx.signal.aborted) break;
        ctx.extendLease(CYCLE_TIMEOUT_MS + 60_000);
        results[id] = await runCycle(rt, id, ctx.signal);
      }
      return results;
    },
    { concurrency: 2 },
  );
}

/** The schedule spec for a connection's background cycle, if the app has one. */
export function backgroundSchedule(rt: AppsRuntime, appId: string): ScheduleSpec | null {
  const builtin = rt.builtins.get(appId);
  if (builtin) return builtin.background?.defaultSchedule ?? null;
  return rt.repo.manifest(appId)?.background?.default_schedule ?? null;
}

/** Create the `owner:'app'` schedule for a new connection and kick off a first cycle. */
export function scheduleConnection(rt: AppsRuntime, conn: Connection, appName: string): void {
  const spec = backgroundSchedule(rt, conn.app_id);
  if (!spec) return;
  const existing = rt.repo.state(conn.id)?.schedule_id;
  if (existing) {
    try {
      rt.deps.scheduler.remove(existing);
    } catch {
      // already gone
    }
  }
  const schedule = rt.deps.scheduler.create({
    name: `${appName} (${conn.label})`,
    spec,
    action: { type: 'app_cycle', connection_id: conn.id },
    owner: 'app',
    app_id: conn.app_id,
  });
  rt.repo.patchState(conn.id, { schedule_id: schedule.id });
  rt.deps.jobs.enqueue(
    JOB_TYPES.appCycle,
    { connection_id: conn.id, schedule_id: schedule.id } satisfies AppCycleJobPayload,
    {
      dedupeKey: `${JOB_TYPES.appCycle}:${conn.id}`,
    },
  );
}

export function unscheduleConnection(rt: AppsRuntime, connectionId: string): void {
  const id = rt.repo.state(connectionId)?.schedule_id;
  if (!id) return;
  try {
    rt.deps.scheduler.remove(id);
  } catch (err) {
    rt.deps.log.warn('could not remove app schedule', { schedule: id, err: String(err) });
  }
  rt.repo.patchState(connectionId, { schedule_id: null });
}
