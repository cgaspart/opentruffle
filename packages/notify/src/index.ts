import { fileURLToPath } from 'node:url';
import { newId, RetryAfterError } from '@opentruffle/kernel';
import {
  BUILTIN_TOOL_ARGS,
  type JobCtx,
  type JobQueue,
  type Logger,
  NotificationDraft,
  type Notifier,
  type NotifyDeps,
  type OtConfig,
  type SqlDb,
  type Tool,
  type ToolProvider,
  type Urgency,
  type Vault,
} from '@opentruffle/shared';
import type { Hono } from 'hono';
import { z } from 'zod';
import { createNotifyHttp } from './http.js';
import { isLocalUrl, type NtfyAuth, sendNtfy } from './ntfy.js';
import { type ChannelName, type ChannelResult, decide, type FallbackChannel, planChannels } from './policy.js';
import { sendTelegram } from './telegram.js';
import {
  buildDeclarativePayload,
  cachedVapidKeys,
  clearPushSubscription,
  pushTargets,
  resolveLink,
  sendWebPush,
  type VapidKeys,
  vapidSubject,
} from './webpush.js';

export * from './http.js';
export * from './ntfy.js';
export * from './policy.js';
export * from './telegram.js';
export * from './webpush.js';

// ---------------------------------------------------------------------------
// Migrations (range 0800–0899, §8.1)
// ---------------------------------------------------------------------------

/** This package's migrations directory (works from both src/ and dist/). */
export const NOTIFY_MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url));
/** Migration source for `@opentruffle/db`'s `migrate(db, {sources})`. */
export const notifyMigrationSource = (): { owner: 'notify'; dir: string } => ({
  owner: 'notify',
  dir: NOTIFY_MIGRATIONS_DIR,
});

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Job that delivers a deferred (quiet hours) or retrying notification. Payload `{id}`. */
export const NOTIFY_DELIVER_JOB = 'notify.deliver';
/** Vault record `{bot_token}` for the Telegram fallback channel. */
export const TELEGRAM_VAULT_REF = 'notify.telegram';
/** Vault record `{token}` or `{username, password}` for an ntfy server that needs auth. */
export const NTFY_VAULT_REF = 'notify.ntfy';
/** First retry delay after a transient failure on every channel. */
export const RETRY_DELAY_MS = 30_000;
const DELIVER_MAX_ATTEMPTS = 5;
const HISTORY_RETENTION_MS = 30 * 24 * 3600_000;

export type NotificationStatus = 'pending' | 'deferred' | 'sent' | 'failed' | 'dropped' | 'superseded';

export interface NotificationRecord {
  id: string;
  tag: string | null;
  title: string;
  body: string;
  urgency: Urgency;
  link: string | null;
  badge: number | null;
  channels: ChannelName[] | null;
  status: NotificationStatus;
  reason: string | null;
  deliver_at: number | null;
  delivered_via: ChannelName[];
  attempts: number;
  created_at: number;
  updated_at: number;
  sent_at: number | null;
}

export interface SendOutcome {
  id: string;
  status: NotificationStatus;
  reason: string | null;
  deliveredVia: ChannelName[];
  /** Deferred or retry time. */
  deliverAt: number | null;
}

/** Optional extras the composition root (or a test) may pass alongside NotifyDeps. */
export interface NotifyOptions {
  fetch?: typeof fetch;
  /** Absolute base for notification links; default `config.server.public_url`, else the LAN URL. */
  baseUrl?: string;
  /** Telegram Bot API base (tests point it at a mock). */
  telegramApiBase?: string;
  /** Per-request timeout for every channel (default 15 s). */
  timeoutMs?: number;
  /** Secret overrides; default lookups go through the vault. */
  secrets?: {
    telegramToken?(): Promise<string | undefined>;
    ntfyAuth?(): Promise<NtfyAuth | undefined>;
  };
}

export type NotifyModuleDeps = NotifyDeps & NotifyOptions;

export interface NotifierModule extends Notifier {
  /** notify() with the outcome: sent now, deferred to the end of quiet hours, dropped, … */
  send(n: NotificationDraft): Promise<SendOutcome>;
  /** VAPID public key (base64url) for `PushManager.subscribe`; generated on first use. */
  vapidPublicKey(): Promise<string>;
  /** Most recent notifications, newest first. */
  history(o?: { limit?: number }): NotificationRecord[];
  get(id: string): NotificationRecord | undefined;
  /**
   * Deliver a deferred or retrying notification now (the `notify.deliver` job handler).
   * `final` marks the last attempt: transient failures then become `failed`.
   */
  deliver(id: string, o?: { final?: boolean }): Promise<SendOutcome & { retryInMs?: number }>;
}

interface LogRow {
  id: string;
  tag: string | null;
  title: string;
  body: string;
  urgency: Urgency;
  link: string | null;
  badge: number | null;
  channels: string | null;
  status: NotificationStatus;
  reason: string | null;
  deliver_at: number | null;
  delivered_via: string;
  attempts: number;
  created_at: number;
  updated_at: number;
  sent_at: number | null;
}

const toRecord = (r: LogRow): NotificationRecord => ({
  ...r,
  channels: r.channels ? (JSON.parse(r.channels) as ChannelName[]) : null,
  delivered_via: JSON.parse(r.delivered_via) as ChannelName[],
});

const outcomeOf = (r: NotificationRecord): SendOutcome => ({
  id: r.id,
  status: r.status,
  reason: r.reason,
  deliveredVia: r.delivered_via,
  deliverAt: r.deliver_at,
});

/** Where VAPID keys live for these deps (vault, else the `notify_keys` table). */
function vapidStore(deps: NotifyDeps, log: Logger) {
  return {
    db: deps.db,
    vault: deps.vault,
    now: () => deps.clock.now(),
    subject: vapidSubject(deps.config.server.public_url, deps.config.lan.hostname),
    warn: (msg: string) => log.warn(msg),
  };
}

/** Base URL for links in notifications. */
export function defaultBaseUrl(config: OtConfig): string {
  if (config.server.public_url) return config.server.public_url;
  if (config.lan.enabled) return `https://${config.lan.hostname}:${config.lan.port}`;
  return `http://${config.server.host}:${config.server.port}`;
}

/** The bot token: vault `notify.telegram`, else the first healthy Telegram connector connection's secret. */
async function vaultTelegramToken(db: SqlDb, vault: Vault | undefined): Promise<string | undefined> {
  if (!vault) return undefined;
  const own = await vault.get(TELEGRAM_VAULT_REF);
  if (typeof own?.bot_token === 'string' && own.bot_token) return own.bot_token;
  const conn = db
    .prepare<{ vault_ref: string }>(
      "SELECT vault_ref FROM connections WHERE app_id = 'telegram' AND status = 'ok' AND vault_ref IS NOT NULL ORDER BY created_at LIMIT 1",
    )
    .get();
  if (!conn) return undefined;
  const rec = await vault.get(conn.vault_ref);
  const token = rec?.bot_token ?? rec?.token;
  return typeof token === 'string' && token ? token : undefined;
}

async function vaultNtfyAuth(vault: Vault | undefined): Promise<NtfyAuth | undefined> {
  const rec = vault ? await vault.get(NTFY_VAULT_REF) : null;
  if (!rec) return undefined;
  if (typeof rec.token === 'string' && rec.token) return { token: rec.token };
  if (typeof rec.username === 'string' && typeof rec.password === 'string') {
    return { username: rec.username, password: rec.password };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Notifier
// ---------------------------------------------------------------------------

/**
 * One notifier per job queue (its `notify.deliver` handler can register only once): repeated
 * `createNotifier` / `tools` calls with the same queue return the first instance and its options.
 */
const instances = new WeakMap<JobQueue, NotifierModule>();

/**
 * The notifier (§3.5): applies the policy (dedupe per tag, quiet hours, urgency), then delivers
 * through Web Push to every subscribed device, falling back to Telegram and/or ntfy when no
 * push subscription took it. Every notification is logged in `notify_log` and announced on the
 * bus (`notification`) for in-app toasts when it is delivered.
 */
export function createNotifier(deps: NotifyModuleDeps): NotifierModule {
  const existing = instances.get(deps.jobs);
  if (existing) return existing;

  const { db, bus, jobs, clock, settings, config } = deps;
  const log = deps.log.child({ pkg: 'notify' });
  const doFetch = deps.fetch ?? globalThis.fetch;
  const baseUrl = deps.baseUrl ?? defaultBaseUrl(config);
  const timeoutMs = deps.timeoutMs ?? 15_000;
  const telegramToken = deps.secrets?.telegramToken ?? (() => vaultTelegramToken(db, deps.vault));
  const ntfyAuth = deps.secrets?.ntfyAuth ?? (() => vaultNtfyAuth(deps.vault));

  const vapidKeys = (): Promise<VapidKeys> => cachedVapidKeys(vapidStore(deps, log));

  const stmt = {
    get: db.prepare<LogRow>('SELECT * FROM notify_log WHERE id = ?'),
    insert: db.prepare(
      `INSERT INTO notify_log(id, tag, title, body, urgency, link, badge, channels, status, reason, deliver_at,
         created_at, updated_at) VALUES (@id, @tag, @title, @body, @urgency, @link, @badge, @channels, @status,
         @reason, @deliver_at, @now, @now)`,
    ),
    /** The most recent delivered or in-flight notification with this tag (dedupe anchor). */
    lastForTag: db.prepare<{ at: number | null }>(
      `SELECT MAX(CASE WHEN status = 'sent' THEN sent_at ELSE created_at END) AS at FROM notify_log
       WHERE tag = ? AND id <> ? AND (status = 'sent' OR (status = 'pending' AND attempts > 0))`,
    ),
    supersede: db.prepare(
      `UPDATE notify_log SET status = 'superseded', reason = ?, updated_at = ?
       WHERE tag = ? AND id <> ? AND status IN ('deferred', 'pending') AND attempts = 0`,
    ),
    setStatus: db.prepare(
      'UPDATE notify_log SET status = ?, reason = ?, deliver_at = ?, updated_at = ? WHERE id = ? AND status IN (?, ?)',
    ),
    claim: db.prepare(
      "UPDATE notify_log SET status = 'pending', attempts = attempts + 1, updated_at = ? WHERE id = ? AND status IN ('pending', 'deferred')",
    ),
    finish: db.prepare(
      `UPDATE notify_log SET status = @status, reason = @reason, deliver_at = @deliver_at, delivered_via = @via,
         sent_at = @sent_at, updated_at = @now WHERE id = @id AND status = 'pending'`,
    ),
    history: db.prepare<LogRow>('SELECT * FROM notify_log ORDER BY created_at DESC, id DESC LIMIT ?'),
    prune: db.prepare("DELETE FROM notify_log WHERE created_at < ? AND status NOT IN ('pending', 'deferred')"),
  };

  const get = (id: string) => {
    const r = stmt.get.get(id);
    return r ? toRecord(r) : undefined;
  };

  let lastPrune = Number.NEGATIVE_INFINITY;
  const maybePrune = (now: number) => {
    if (now - lastPrune < 3600_000) return;
    lastPrune = now;
    const removed = stmt.prune.run(now - HISTORY_RETENTION_MS).changes;
    if (removed) log.debug('pruned notification history', { removed });
  };

  const enqueueDelivery = (id: string, runAt: number) =>
    jobs.enqueue(
      NOTIFY_DELIVER_JOB,
      { id },
      { runAt, dedupeKey: `${NOTIFY_DELIVER_JOB}:${id}`, maxAttempts: DELIVER_MAX_ATTEMPTS, priority: 70 },
    );

  /** Policy for a stored row; returns null when it should be delivered now. */
  const applyPolicy = (rec: NotificationRecord, now: number): SendOutcome | null => {
    const decision = decide({
      urgency: rec.urgency,
      tag: rec.tag ?? undefined,
      now,
      quietHours: settings.get('quiet_hours'),
      timeZone: settings.get('timezone'),
      lastDeliveredForTag: rec.tag ? (stmt.lastForTag.get(rec.tag, rec.id)?.at ?? null) : null,
    });
    if (decision.action === 'send') return null;
    if (decision.action === 'drop') {
      stmt.setStatus.run('dropped', decision.reason, null, now, rec.id, 'pending', 'deferred');
      log.debug('notification dropped', { id: rec.id, reason: decision.reason, tag: rec.tag });
    } else {
      stmt.setStatus.run('deferred', decision.reason, decision.until, now, rec.id, 'pending', 'deferred');
      enqueueDelivery(rec.id, decision.until);
      log.debug('notification deferred', { id: rec.id, until: decision.until });
    }
    return outcomeOf(get(rec.id)!);
  };

  /** One delivery attempt over every planned channel. Never throws. */
  const attempt = async (id: string, final: boolean): Promise<SendOutcome & { retryInMs?: number }> => {
    const now = clock.now();
    if (stmt.claim.run(now, id).changes === 0) return outcomeOf(get(id)!);
    const rec = get(id)!;
    if (rec.attempts === 1) {
      bus.emit('notification', {
        title: rec.title,
        body: rec.body,
        urgency: rec.urgency,
        ...(rec.link ? { link: rec.link } : {}),
        ...(rec.tag ? { tag: rec.tag } : {}),
      });
    }

    const cfg = settings.get('notify_channels');
    const airgap = settings.get('airgap');
    const requested = rec.channels ?? undefined;
    const wants = (c: ChannelName) => !requested || requested.includes(c);
    const targets = pushTargets(db);
    const token = cfg.telegram_chat_id && wants('telegram') ? await telegramToken().catch(() => undefined) : undefined;
    const configured: FallbackChannel[] = [];
    if (cfg.telegram_chat_id && token) configured.push('telegram');
    if (cfg.ntfy_url && cfg.ntfy_topic) configured.push('ntfy');
    const plan = planChannels({
      urgency: rec.urgency,
      requested,
      pushTargets: targets.length,
      configured,
      minUrgencyOutsidePush: cfg.min_urgency_outside_push,
      airgap,
      localOnly: cfg.ntfy_url && isLocalUrl(cfg.ntfy_url) ? ['ntfy'] : [],
    });

    const link = resolveLink(rec.link ?? undefined, baseUrl);
    const via: ChannelName[] = [];
    const errors: string[] = [];
    let transient = false;
    let retryAfterMs = 0;
    const note = (channel: string, r: ChannelResult) => {
      if (r.ok) return;
      errors.push(`${channel}: ${r.error}`);
      if (r.transient) {
        transient = true;
        retryAfterMs = Math.max(retryAfterMs, r.retryAfterMs ?? 0);
      }
    };

    if (plan.push) {
      try {
        const keys = await vapidKeys();
        const payload = buildDeclarativePayload(
          {
            title: rec.title,
            body: rec.body,
            link: rec.link ?? undefined,
            tag: rec.tag ?? undefined,
            badge: rec.badge ?? undefined,
            silent: rec.urgency === 'low',
          },
          baseUrl,
        );
        const results = await Promise.all(
          targets.map((t) =>
            sendWebPush(t, payload, {
              vapid: keys,
              urgency: rec.urgency,
              tag: rec.tag ?? undefined,
              fetch: doFetch,
              timeoutMs,
              now: () => clock.now(),
            }),
          ),
        );
        results.forEach((r, i) => {
          const t = targets[i]!;
          if (r.ok) return;
          if (r.gone && clearPushSubscription(db, t.deviceId, t.endpoint)) {
            log.info('push subscription expired; removed', { device_id: t.deviceId, status: r.status });
          }
          note(`push(${t.deviceId})`, r);
        });
        if (results.some((r) => r.ok)) via.push('push');
      } catch (err) {
        errors.push(`push: ${(err as Error).message}`);
        transient = true;
      }
    }

    if (via.length === 0) {
      // Re-plan: subscriptions that just turned out to be gone no longer count as push targets.
      const fallbacks = plan.push
        ? planChannels({
            urgency: rec.urgency,
            requested,
            pushTargets: 0,
            configured,
            minUrgencyOutsidePush: cfg.min_urgency_outside_push,
            airgap,
            localOnly: cfg.ntfy_url && isLocalUrl(cfg.ntfy_url) ? ['ntfy'] : [],
          }).fallbacks
        : plan.fallbacks;
      for (const ch of fallbacks) {
        let r: ChannelResult;
        if (ch === 'telegram') {
          r = await sendTelegram(
            { title: rec.title, body: rec.body, urgency: rec.urgency, link },
            {
              token: token!,
              chatId: cfg.telegram_chat_id!,
              fetch: doFetch,
              timeoutMs,
              now: () => clock.now(),
              ...(deps.telegramApiBase ? { apiBase: deps.telegramApiBase } : {}),
            },
          );
        } else {
          r = await sendNtfy(
            { title: rec.title, body: rec.body, urgency: rec.urgency, link },
            {
              url: cfg.ntfy_url!,
              topic: cfg.ntfy_topic!,
              auth: await ntfyAuth().catch(() => undefined),
              fetch: doFetch,
              timeoutMs,
              now: () => clock.now(),
            },
          );
        }
        if (r.ok) via.push(ch);
        else note(ch, r);
      }
    }

    const done = clock.now();
    if (via.length > 0) {
      if (errors.length) log.warn('notification partly delivered', { id, via, errors });
      stmt.finish.run({
        id,
        status: 'sent',
        reason: errors.length ? errors.join('; ') : null,
        deliver_at: null,
        via: JSON.stringify(via),
        sent_at: done,
        now: done,
      });
      return outcomeOf(get(id)!);
    }
    if (errors.length === 0 && plan.blocked) {
      stmt.finish.run({
        id,
        status: 'dropped',
        reason: plan.blocked,
        deliver_at: null,
        via: '[]',
        sent_at: null,
        now: done,
      });
      log.debug('notification not delivered', { id, reason: plan.blocked });
      return outcomeOf(get(id)!);
    }
    if (transient && !final) {
      const retryInMs = Math.max(RETRY_DELAY_MS, retryAfterMs);
      stmt.finish.run({
        id,
        status: 'pending',
        reason: errors.join('; '),
        deliver_at: done + retryInMs,
        via: '[]',
        sent_at: null,
        now: done,
      });
      log.warn('notification delivery failed; will retry', { id, errors, retry_in_ms: retryInMs });
      return { ...outcomeOf(get(id)!), retryInMs };
    }
    stmt.finish.run({
      id,
      status: 'failed',
      reason: errors.join('; ') || 'no channel accepted the notification',
      deliver_at: null,
      via: '[]',
      sent_at: null,
      now: done,
    });
    log.error('notification delivery failed', { id, errors });
    return outcomeOf(get(id)!);
  };

  const deliver: NotifierModule['deliver'] = async (id, o = {}) => {
    const rec = get(id);
    if (!rec) throw new Error(`unknown notification ${id}`);
    if (rec.status === 'deferred') {
      // Re-check: settings may have changed, or a same-tag notification went out meanwhile.
      const held = applyPolicy(rec, clock.now());
      if (held) return held;
    } else if (rec.status !== 'pending') {
      return outcomeOf(rec);
    }
    return attempt(id, o.final ?? false);
  };

  const send = async (draft: NotificationDraft): Promise<SendOutcome> => {
    const n = NotificationDraft.parse(draft);
    const now = clock.now();
    maybePrune(now);
    const id = newId();
    const tag = n.tag ?? null;
    db.transaction(() => {
      // A newer notification with the same tag replaces one still waiting for quiet hours to end.
      if (tag) stmt.supersede.run(`superseded by ${id}`, now, tag, id);
      stmt.insert.run({
        id,
        tag,
        title: n.title,
        body: n.body,
        urgency: n.urgency,
        link: n.link ?? null,
        badge: n.badge ?? null,
        channels: n.channels ? JSON.stringify([...new Set(n.channels)]) : null,
        status: 'pending',
        reason: null,
        deliver_at: null,
        now,
      });
    })();
    const held = applyPolicy(get(id)!, now);
    if (held) return held;
    const out = await attempt(id, false);
    if (out.status === 'pending' && out.retryInMs !== undefined) enqueueDelivery(id, clock.now() + out.retryInMs);
    const { retryInMs: _ignored, ...outcome } = out;
    return outcome;
  };

  jobs.register(NOTIFY_DELIVER_JOB, async (payload: { id?: unknown }, ctx: JobCtx) => {
    if (typeof payload?.id !== 'string') return { skipped: 'bad payload' };
    if (!get(payload.id)) return { skipped: 'unknown notification' };
    const out = await deliver(payload.id, { final: ctx.attempt >= ctx.maxAttempts });
    if (out.status === 'pending' && out.retryInMs !== undefined) {
      throw new RetryAfterError(out.reason ?? 'delivery failed', out.retryInMs);
    }
    return { status: out.status, via: out.deliveredVia };
  });

  const notifier: NotifierModule = {
    async notify(n) {
      await send(n);
    },
    send,
    vapidPublicKey: async () => (await vapidKeys()).publicKey,
    history: (o = {}) => stmt.history.all(Math.max(1, Math.min(500, o.limit ?? 50))).map(toRecord),
    get,
    deliver,
  };
  instances.set(jobs, notifier);
  return notifier;
}

// ---------------------------------------------------------------------------
// Package factories (§3.1 rule)
// ---------------------------------------------------------------------------

/**
 * Routes: `POST /devices/:id/push`, `GET /push/vapid`. Independent of the notifier instance:
 * both read the same memoised VAPID keys.
 */
export function http(deps: NotifyDeps): Hono {
  const log = deps.log.child({ pkg: 'notify' });
  return createNotifyHttp({
    db: deps.db,
    vapidPublicKey: async () => (await cachedVapidKeys(vapidStore(deps, log))).publicKey,
  });
}

const NotifyUserArgs = BUILTIN_TOOL_ARGS.notify_user;

/** The `notify_user` tool (§4.2). */
export function notifyUserTool(notifier: NotifierModule): Tool {
  return {
    name: 'notify_user',
    description:
      'Send the user a notification on their phone and desktop (Web Push; Telegram or ntfy as fallback). ' +
      'Use sparingly, for things worth an interruption. urgency: low | normal | high | urgent; only urgent ' +
      'breaks through quiet hours. link: an app path such as /convo?node=123 opened on tap.',
    inputSchema: z.toJSONSchema(NotifyUserArgs, { io: 'input' }) as Record<string, unknown>,
    // Only ever reaches the box's owner, so it is not an external write (§4.3).
    annotations: { readOnlyHint: true, destructiveHint: false },
    async execute(args, ctx) {
      const parsed = NotifyUserArgs.safeParse(args);
      if (!parsed.success) {
        return { content: `invalid arguments: ${z.prettifyError(parsed.error)}`, isError: true };
      }
      const a = parsed.data;
      const out = await notifier.send({
        title: a.title,
        body: a.body,
        urgency: a.urgency,
        ...(a.link ? { link: a.link } : {}),
        ...(ctx.cardId ? { tag: `card:${ctx.cardId}` } : {}),
      });
      const content =
        out.status === 'sent'
          ? `Notification delivered via ${out.deliveredVia.join(', ')}.`
          : out.status === 'deferred'
            ? `Quiet hours: notification held until ${new Date(out.deliverAt!).toISOString()}.`
            : out.status === 'pending'
              ? 'Delivery failed for now; it will be retried.'
              : `Notification not delivered (${out.reason ?? out.status}).`;
      return { content, data: out, isError: out.status === 'failed' };
    },
  };
}

export function tools(deps: NotifyModuleDeps & { notifier?: NotifierModule }): ToolProvider {
  const notifier = deps.notifier ?? createNotifier(deps);
  const tool = notifyUserTool(notifier);
  return { id: 'notify', tools: () => [tool] };
}
