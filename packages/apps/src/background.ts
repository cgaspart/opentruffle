import {
  APP_LIMITS,
  type App,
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
import {
  type AppsRuntime,
  appDataDir,
  appEnv,
  type BackgroundSupervisor,
  connectionCtx,
  isRejectedRefresh,
} from './connections.js';
import { notifyConvo, reportReconnected, signInRequest } from './convo.js';
import { McpAuthError } from './mcp-manager.js';
import { LINE_OVERFLOW_MARKER } from './runners/exec.js';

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
  if (raw === LINE_OVERFLOW_MARKER) {
    return { type: 'invalid', raw: '', error: 'line exceeded 1 MiB limit' };
  }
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

/**
 * The PWA's Settings → Apps page, focused on one app (`?id=`), optionally starting the reconnect
 * flow of one of its connections (`?reconnect=`). The PWA routes `/settings/<section>` with search
 * params; it has no per-app path segment.
 */
export function appSettingsPath(appId: string, reconnectConnectionId?: string): string {
  const q = new URLSearchParams({ id: appId });
  if (reconnectConnectionId) q.set('reconnect', reconnectConnectionId);
  return `/settings/apps?${q.toString()}`;
}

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
        href: appSettingsPath(o.appId, o.connection.id),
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
  // The assistant also says so in Convo when an app needs sign-in: an inline prompt in Main.
  notifyConvo(rt, (c) =>
    c.needsSignIn(signInRequest({ appId: conn.app_id, appName, connection: conn, ...(detail ? { detail } : {}) })),
  );
  await rt.deps.notifier
    .notify({
      title: `${appName} needs you to sign in`,
      body: `${conn.label}: reconnect it in Settings so I can keep using it.`,
      urgency: 'high',
      link: appSettingsPath(conn.app_id, conn.id),
      tag: signInCardKey(connectionId),
    })
    .catch((err: unknown) => rt.deps.log.warn('sign-in push failed', { err: String(err) }));
  // Not awaited: this may run inside the supervised process's own cycle, which stops itself.
  void rt.supervisor.stop(connectionId);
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
    // The Convo sign-in prompts reflect the connection's state like the card (C5, A5).
    reportReconnected(rt, { appId: conn.app_id, connectionId });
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

/** Is this connection's background `default_schedule` `{kind: always}` (a supervised process)? */
export function isAlwaysApp(rt: AppsRuntime, appId: string): boolean {
  return backgroundSchedule(rt, appId)?.kind === 'always';
}

/** Why a connection's background work must not run now, or null. */
function blockedReason(
  rt: AppsRuntime,
  conn: Connection,
  app: App,
): { status: string; error: string; auth: boolean } | null {
  if (!app.enabled || conn.status === 'disabled') return { status: 'skipped', error: 'disabled', auth: false };
  if (conn.status === 'needs_auth') return { status: 'skipped', error: 'needs_auth: reconnect required', auth: true };
  if (rt.deps.settings.get('airgap') && app.manifest.requires_internet) {
    return { status: 'skipped', error: 'air-gap mode', auth: false };
  }
  return null;
}

/**
 * `AppsApi.runCycle`. For `{kind: always}` apps a "cycle" makes sure the supervised process runs
 * (the scheduler's app_cycle action, "run now" and the first run after install all land here).
 */
export async function runCycle(rt: AppsRuntime, connectionId: string, signal?: AbortSignal): Promise<CycleResult> {
  const conn = rt.repo.connection(connectionId);
  const app = conn ? rt.repo.app(conn.app_id) : undefined;
  if (conn && app && isAlwaysApp(rt, app.id) && !blockedReason(rt, conn, app)) {
    rt.supervisor.ensure(conn.id);
    return { items: 0, auth_failure: false };
  }
  return executeCycle(rt, connectionId, { ...(signal ? { signal } : {}), timeoutMs: CYCLE_TIMEOUT_MS });
}

/**
 * Run the app's background command (or built-in cycle) once and ingest its output. With
 * `timeoutMs: null` it runs until it exits (supervised `always` processes); such a run is also
 * stopped as soon as the connection needs to sign in again.
 */
export async function executeCycle(
  rt: AppsRuntime,
  connectionId: string,
  o: { signal?: AbortSignal; timeoutMs: number | null },
): Promise<CycleResult> {
  const conn = rt.repo.connection(connectionId);
  if (!conn) return { items: 0, auth_failure: false, error: `unknown connection ${connectionId}` };
  const app = rt.repo.app(conn.app_id);
  if (!app) return { items: 0, auth_failure: false, error: `unknown app ${conn.app_id}` };
  const skip = (status: string, error: string, auth = false): CycleResult => {
    rt.repo.patchState(conn.id, { last_cycle_at: rt.deps.clock.now(), last_cycle_status: status, last_error: error });
    return { items: 0, auth_failure: auth, error };
  };
  const blocked = blockedReason(rt, conn, app);
  if (blocked) return skip(blocked.status, blocked.error, blocked.auth);

  const log = rt.deps.log.child({ app: conn.app_id, connection: conn.id });
  const run: CycleRun = { items: 0, authFailures: 0, needsAuth: false, invalid: 0 };
  const started = rt.deps.clock.now();
  let error: string | undefined;
  let authError: string | undefined;
  let cursor: string | undefined;
  // Aborted by the caller, by the timeout, or once the connection needs to sign in again.
  const ac = new AbortController();
  const onAbort = () => ac.abort(o.signal?.reason);
  if (o.signal?.aborted) onAbort();
  else o.signal?.addEventListener('abort', onAbort, { once: true });

  const onAuthFailure = async (detail?: string) => {
    run.authFailures++;
    authError = detail?.trim() || 'authentication failed';
    if (await rt.authFailed(conn.id, detail)) {
      run.needsAuth = true;
      ac.abort(new Error('needs_auth'));
    }
  };

  const builtin = rt.builtins.get(conn.app_id);
  try {
    if (builtin) {
      if (!builtin.background) return skip('skipped', 'this app has no background cycle');
      const ctx = connectionCtx(rt, conn, builtin);
      const failed: Promise<void>[] = [];
      const okOps: Promise<void>[] = [];
      ctx.authFailed = (detail) => {
        failed.push(onAuthFailure(detail));
      };
      const baseSink = stampingSink(rt, conn, run);
      let builtinSink: ContextSink = baseSink;
      if (o.timeoutMs === null) {
        // Supervised `{kind: always}` built-ins (e.g. IMAP IDLE) stay running while healthy, so
        // reset stale prior auth failure counters once they ingest context or commit a cursor cleanly.
        const markAlwaysOk = () => {
          if (run.authFailures === 0) {
            okOps.push(
              rt.authOk(conn.id).catch((err: unknown) => {
                log.warn('could not reset auth failure counter', { err: String(err) });
              }),
            );
          }
        };
        const setCursor = ctx.cursor.set;
        ctx.cursor = {
          get: ctx.cursor.get,
          set: (v) => {
            setCursor(v);
            markAlwaysOk();
          },
        };
        builtinSink = {
          async submit(item) {
            await baseSink.submit(item);
            if (run.authFailures === 0) await rt.authOk(conn.id);
          },
        };
      }
      const cancelTimeout =
        o.timeoutMs === null
          ? () => undefined
          : rt.deps.clock.setTimeout(() => ac.abort(new Error('cycle timed out')), o.timeoutMs);
      try {
        const res = CycleResult.parse(await builtin.background.cycle(ctx, builtinSink, ac.signal));
        await Promise.all(failed);
        await Promise.all(okOps);
        if (res.auth_failure && run.authFailures === 0) await onAuthFailure(res.error);
        if (res.error) error = res.error;
        if (res.cursor !== undefined) {
          cursor = res.cursor;
          rt.repo.patchState(conn.id, { cursor: res.cursor });
        }
      } finally {
        cancelTimeout();
        await Promise.all(failed);
        await Promise.all(okOps);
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
        // Throws OAuthError when the refresh token was revoked: counted as an auth failure below.
        const env = await appEnv(rt, app.id, conn, {
          container: runner.kind === 'podman',
          ...(fg ? { mcpUrl: fg.internalUrl ?? fg.url } : {}),
        });
        // Lines are handled in order through a single bounded drain loop so async work applies
        // backpressure to the child's stdout stream without accumulating a promise chain.
        const pending: string[] = [];
        let drainHead = 0;
        let draining: Promise<void> | null = null;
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
              // Supervised `{kind: always}` processes never return normally while healthy, so
              // reset prior auth failure counters once they emit context cleanly.
              if (o.timeoutMs === null && run.authFailures === 0) await rt.authOk(conn.id);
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
        const drain = async () => {
          try {
            while (drainHead < pending.length) {
              const line = pending[drainHead++]!;
              if (drainHead >= 64 && drainHead * 2 >= pending.length) {
                pending.splice(0, drainHead);
                drainHead = 0;
              }
              try {
                await handle(line);
              } catch (err: unknown) {
                error ??= `context submit failed: ${String(err)}`;
              }
            }
          } finally {
            pending.length = 0;
            drainHead = 0;
            draining = null;
          }
        };
        const noNetwork =
          !app.manifest.foreground &&
          ((app.manifest.network !== undefined && app.manifest.network.egress.length === 0) ||
            (!app.manifest.requires_internet && (app.manifest.network?.egress.length ?? 0) === 0));
        const outcome = await runner.run(
          {
            appId: app.id,
            connectionId: conn.id,
            ...(runtime.image_ref ? { image: runtime.image_ref } : {}),
            ...(runtime.source_dir ? { sourceDir: runtime.source_dir } : {}),
            command: app.manifest.background.command,
            env,
            dataDir: appDataDir(rt, app.id),
            egress: noNetwork ? 'none' : (app.manifest.network?.egress ?? []),
          },
          {
            onStdoutLine: (line) => {
              pending.push(line);
              draining ??= drain();
              return draining;
            },
            onStderrLine: (line) => log.debug('app stderr', { line }),
            signal: ac.signal,
            ...(o.timeoutMs !== null ? { timeoutMs: o.timeoutMs } : {}),
          },
        );
        while (draining) await draining;
        if (run.needsAuth) {
          // Stopped on purpose: the connection needs the user.
        } else if (outcome.killed) error = outcome.killed === 'timeout' ? 'cycle timed out' : 'cycle aborted';
        else if (outcome.code !== 0) {
          error = `cycle exited with ${outcome.code}${outcome.stderrTail ? `: ${outcome.stderrTail.trim().split('\n').slice(-3).join(' | ')}` : ''}`;
        } else if (o.timeoutMs === null) error = 'the background process exited';
      } finally {
        await fg?.release();
      }
    }
  } catch (err) {
    error = (err as Error).message;
    // A rejected token refresh (revoked refresh token, …) counts towards the A5 intervention.
    if (isRejectedRefresh(err) || err instanceof McpAuthError) {
      log.warn('background cycle could not sign in', { err: error });
      if (!run.needsAuth) await onAuthFailure(error);
    } else if (!run.needsAuth) log.error('background cycle failed', { err: error });
  } finally {
    o.signal?.removeEventListener('abort', onAbort);
  }

  if (run.authFailures === 0 && !error) await rt.authOk(conn.id);
  const status = run.needsAuth ? 'needs_auth' : error || run.authFailures > 0 ? 'error' : 'ok';
  rt.repo.patchState(conn.id, {
    last_cycle_at: started,
    last_cycle_status: status,
    last_error: error ?? (run.authFailures > 0 ? (authError ?? 'authentication failed') : null),
  });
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

// ---------------------------------------------------------------------------
// Supervised background processes (A3 `default_schedule: {kind: always}`): one long-running
// process per connection, restarted with `restart_backoff` (doubling while it keeps crashing,
// capped at 10 min) and stopped on unschedule, removal, needs_auth, disable and shutdown.
// ---------------------------------------------------------------------------

/** Default `restart_backoff`. */
export const ALWAYS_RESTART_BACKOFF_MS = 10_000;
/** A process that ran this long counts as healthy: the backoff starts over. */
const STABLE_RUN_MS = 10 * 60_000;
const MAX_BACKOFF_MS = 10 * 60_000;
/** Shortest wait before a restart: a manifest's `restart_backoff: 0s` must not become a spawn loop. */
const MIN_BACKOFF_MS = 1000;

const DURATION_MS = { ms: 1, s: 1000, m: 60_000, h: 3600_000, d: 86_400_000 } as const;
export function durationMs(d: string): number {
  const m = /^(\d+)(ms|s|m|h|d)$/.exec(d);
  if (!m) throw new Error(`invalid duration ${d}`);
  return Number(m[1]) * DURATION_MS[m[2] as keyof typeof DURATION_MS];
}

export function createSupervisor(getRt: () => AppsRuntime): BackgroundSupervisor {
  interface Proc {
    ac: AbortController;
    done: Promise<void>;
  }
  const procs = new Map<string, Proc>();

  const eligible = (rt: AppsRuntime, id: string): boolean => {
    const conn = rt.repo.connection(id);
    const app = conn ? rt.repo.app(conn.app_id) : undefined;
    if (!conn || !app || conn.status !== 'ok' || !isAlwaysApp(rt, app.id) || blockedReason(rt, conn, app)) {
      return false;
    }
    const schedId = rt.repo.state(id)?.schedule_id;
    if (schedId) {
      const row = rt.db.prepare<{ enabled: number }>('SELECT enabled FROM schedules WHERE id = ?').get(schedId);
      if (row && row.enabled === 0) return false;
    }
    return true;
  };

  const sleep = (rt: AppsRuntime, ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      const cancel = rt.deps.clock.setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        cancel();
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });

  const loop = async (id: string, ac: AbortController) => {
    const rt = getRt();
    const log = rt.deps.log.child({ connection: id, part: 'supervisor' });
    let failures = 0;
    while (!ac.signal.aborted && eligible(rt, id)) {
      const started = rt.deps.clock.now();
      log.info('starting supervised background process');
      const res = await executeCycle(rt, id, { signal: ac.signal, timeoutMs: null });
      if (ac.signal.aborted || !eligible(rt, id)) break;
      failures = rt.deps.clock.now() - started >= STABLE_RUN_MS ? 0 : failures + 1;
      const spec = backgroundSchedule(rt, rt.repo.connection(id)!.app_id);
      const base =
        spec?.kind === 'always' && spec.restart_backoff ? durationMs(spec.restart_backoff) : ALWAYS_RESTART_BACKOFF_MS;
      const delay = Math.min(
        MAX_BACKOFF_MS,
        Math.max(MIN_BACKOFF_MS, base) * 2 ** Math.min(Math.max(failures - 1, 0), 16),
      );
      log.warn('supervised background process exited; restarting', { error: res.error, delay_ms: delay });
      await sleep(rt, delay, ac.signal);
    }
  };

  const sup: BackgroundSupervisor = {
    ensure(id) {
      if (procs.has(id) || !eligible(getRt(), id)) return;
      const ac = new AbortController();
      const proc: Proc = {
        ac,
        done: loop(id, ac)
          .catch((err: unknown) => getRt().deps.log.error('supervisor crashed', { connection: id, err: String(err) }))
          .finally(() => {
            if (procs.get(id) === proc) procs.delete(id);
          }),
      };
      procs.set(id, proc);
    },
    async stop(id) {
      const p = procs.get(id);
      if (!p) return;
      procs.delete(id);
      p.ac.abort(new Error('stopped'));
      await p.done;
    },
    async restart(id) {
      if (!procs.has(id)) return;
      await sup.stop(id);
      sup.ensure(id);
    },
    syncAll() {
      const rt = getRt();
      for (const c of rt.repo.connections()) if (eligible(rt, c.id)) sup.ensure(c.id);
    },
    async stopAll() {
      await Promise.all([...procs.keys()].map((id) => sup.stop(id)));
    },
    running: () => [...procs.keys()],
  };
  return sup;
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
  void rt.supervisor.stop(connectionId);
  const id = rt.repo.state(connectionId)?.schedule_id;
  if (!id) return;
  try {
    rt.deps.scheduler.remove(id);
  } catch (err) {
    rt.deps.log.warn('could not remove app schedule', { schedule: id, err: String(err) });
  }
  rt.repo.patchState(connectionId, { schedule_id: null });
}
