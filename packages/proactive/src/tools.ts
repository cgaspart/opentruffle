import {
  BUILTIN_TOOL_ARGS,
  type Schedule,
  THREAD_IDS,
  type Tool,
  type ToolCtx,
  type ToolProvider,
  type ToolResult,
} from '@opentruffle/shared';
import { z } from 'zod';
import { type CardRepo, CardValidationError } from './cards/repo.js';
import { type ProactiveContext, threadInfo, userTimeZone } from './context.js';
import {
  type ProactiveScheduler,
  ScheduleManagedError,
  ScheduleNotFoundError,
  ScheduleValidationError,
} from './scheduler.js';
import { errorMessage, localStamp } from './util.js';

/**
 * Proactive tools (§4.2): reminder_create, schedule_create/list/update/delete (every thread kind)
 * and home_card_upsert/home_card_remove (Bulletin and System threads; the agent's registry
 * filters BULLETIN_ONLY_TOOLS by thread kind). None of them touch external apps, so they are
 * not destructive for the permission gate.
 */

const A = BUILTIN_TOOL_ARGS;
const schema = (s: z.ZodType) => z.toJSONSchema(s, { io: 'input' }) as Record<string, unknown>;

function parse<S extends z.ZodType>(
  s: S,
  args: unknown,
): { ok: true; data: z.infer<S> } | { ok: false; res: ToolResult } {
  const r = s.safeParse(args);
  if (r.success) return { ok: true, data: r.data };
  return { ok: false, res: { content: `invalid arguments: ${z.prettifyError(r.error)}`, isError: true } };
}

const fail = (err: unknown): ToolResult => {
  if (
    err instanceof ScheduleValidationError ||
    err instanceof ScheduleNotFoundError ||
    err instanceof ScheduleManagedError ||
    err instanceof CardValidationError
  ) {
    return { content: err.message, isError: true };
  }
  return { content: `failed: ${errorMessage(err)}`, isError: true };
};

export interface ProactiveToolDeps {
  ctx: ProactiveContext;
  cards: CardRepo;
  scheduler: ProactiveScheduler;
}

export function describeSchedule(s: Schedule, tz: string): string {
  const spec =
    s.spec.kind === 'interval'
      ? `every ${s.spec.every}${s.spec.daily_window ? ` between ${s.spec.daily_window[0]} and ${s.spec.daily_window[1]}` : ''}`
      : s.spec.kind === 'times'
        ? `at ${s.spec.run_times.join(', ')}`
        : s.spec.kind === 'once'
          ? `once at ${localStamp(s.spec.at, tz)}`
          : s.spec.kind === 'cron'
            ? `cron ${s.spec.expr}`
            : 'always';
  const days =
    'allowed_days' in s.spec && s.spec.allowed_days?.length
      ? ` on ${s.spec.allowed_days.join(', ')}`
      : 'forbidden_days' in s.spec && s.spec.forbidden_days?.length
        ? ` except ${s.spec.forbidden_days.join(', ')}`
        : '';
  const next = s.next_run_at ? `, next ${localStamp(s.next_run_at, tz)}` : '';
  return `[${s.id}] ${s.name} (${s.owner}${s.enabled ? '' : ', disabled'}): ${spec}${days}${next}`;
}

export function proactiveTools(d: ProactiveToolDeps): Tool[] {
  const { ctx, cards, scheduler } = d;
  const tz = () => userTimeZone(ctx);

  /** Reminders created in a conversation remind there. */
  const replyThread = (c: ToolCtx): number | undefined => {
    const t = threadInfo(ctx, c.threadId);
    return t && (t.kind === 'main' || t.kind === 'side' || t.kind === 'card') ? t.id : undefined;
  };

  const reminderCreate: Tool = {
    name: 'reminder_create',
    description:
      'Set a reminder: at the given time (Unix ms) the user gets a notification and a reminder message in this ' +
      'conversation (or Main). Convert relative times ("in 2 hours", "tomorrow 9am") to an absolute timestamp first.',
    inputSchema: schema(A.reminder_create),
    annotations: { readOnlyHint: false, destructiveHint: false },
    async execute(args, c) {
      const p = parse(A.reminder_create, args);
      if (!p.ok) return p.res;
      if ((c.trigger === 'proactive' || c.trigger === 'schedule') && p.data.thread_id === THREAD_IDS.system) {
        return { content: 'Reminders cannot target the System thread.', isError: true };
      }
      try {
        const threadId = p.data.thread_id ?? replyThread(c);
        const s = scheduler.reminder({
          text: p.data.text,
          at: p.data.at,
          ...(threadId !== undefined ? { thread_id: threadId } : {}),
        });
        return {
          content: `Reminder set for ${localStamp(p.data.at, tz())} (${tz()}): ${p.data.text} [schedule ${s.id}]`,
          data: { schedule: s },
        };
      } catch (err) {
        return fail(err);
      }
    },
  };

  const scheduleCreate: Tool = {
    name: 'schedule_create',
    description:
      'Create a scheduled automation. spec: {kind:"interval", every:"15m", daily_window?:["08:00","22:00"], ' +
      'allowed_days?|forbidden_days?:["mon",…]} | {kind:"times", run_times:["09:00"]} | {kind:"once", at:<ms>} | ' +
      '{kind:"cron", expr}. action: {type:"prompt", prompt} runs the assistant with that instruction; ' +
      '{type:"tool", tool, args} calls a tool. gate_tool (optional) runs first; when it returns {wake:false} the action is skipped. ' +
      "Times are in the user's timezone.",
    inputSchema: schema(A.schedule_create),
    annotations: { readOnlyHint: false, destructiveHint: false },
    async execute(args, c) {
      const p = parse(A.schedule_create, args);
      if (!p.ok) return p.res;
      if (p.data.action.type === 'app_cycle' || p.data.action.type === 'job') {
        return { content: 'Only prompt and tool actions can be scheduled from a conversation.', isError: true };
      }
      if (p.data.spec.kind === 'always') {
        return { content: 'User schedules cannot use spec kind "always".', isError: true };
      }
      if (
        (c.trigger === 'proactive' || c.trigger === 'schedule') &&
        p.data.action.type === 'prompt' &&
        (p.data.action.thread_id === THREAD_IDS.main || p.data.action.thread_id === THREAD_IDS.system)
      ) {
        return { content: 'Background schedules cannot target the Main or System thread.', isError: true };
      }
      try {
        const s = scheduler.create({ ...p.data, owner: 'user' });
        return { content: `Created: ${describeSchedule(s, tz())}`, data: { schedule: s } };
      } catch (err) {
        return fail(err);
      }
    },
  };

  const scheduleList: Tool = {
    name: 'schedule_list',
    description: 'List schedules and automations (yours, apps’ background cycles and system automations).',
    inputSchema: schema(A.schedule_list),
    annotations: { readOnlyHint: true },
    async execute(args) {
      const p = parse(A.schedule_list, args ?? {});
      if (!p.ok) return p.res;
      const list = scheduler.list(p.data.owner ? { owner: p.data.owner } : {});
      if (list.length === 0) return { content: 'No schedules.', data: { schedules: [] } };
      return { content: list.map((s) => describeSchedule(s, tz())).join('\n'), data: { schedules: list } };
    },
  };

  const scheduleUpdate: Tool = {
    name: 'schedule_update',
    description:
      'Change a schedule (name, spec, action, gate_tool, enabled). System automations can only be enabled or disabled.',
    inputSchema: schema(A.schedule_update),
    annotations: { readOnlyHint: false, destructiveHint: false },
    async execute(args, c) {
      const p = parse(A.schedule_update, args);
      if (!p.ok) return p.res;
      const { id, ...patch } = p.data;
      try {
        const cur = scheduler.require(id);
        if (cur.owner !== 'user' && (c.trigger === 'proactive' || c.trigger === 'schedule')) {
          return {
            content: `Background runs cannot modify ${cur.owner === 'system' ? 'system' : 'app'} schedules.`,
            isError: true,
          };
        }
        if (cur.owner !== 'user' && Object.keys(patch).some((k) => k !== 'enabled')) {
          return {
            content: `${cur.name} is managed by ${cur.owner === 'system' ? 'the system' : 'its app'}; only "enabled" can change.`,
            isError: true,
          };
        }
        if (patch.action && (patch.action.type === 'app_cycle' || patch.action.type === 'job')) {
          return { content: 'Only prompt and tool actions can be scheduled from a conversation.', isError: true };
        }
        if (cur.owner === 'user' && patch.spec?.kind === 'always') {
          return { content: 'User schedules cannot use spec kind "always".', isError: true };
        }
        if (
          (c.trigger === 'proactive' || c.trigger === 'schedule') &&
          patch.action?.type === 'prompt' &&
          (patch.action.thread_id === THREAD_IDS.main || patch.action.thread_id === THREAD_IDS.system)
        ) {
          return { content: 'Background schedules cannot target the Main or System thread.', isError: true };
        }
        const s = scheduler.update(id, patch);
        return { content: `Updated: ${describeSchedule(s, tz())}`, data: { schedule: s } };
      } catch (err) {
        return fail(err);
      }
    },
  };

  const scheduleDelete: Tool = {
    name: 'schedule_delete',
    description: 'Delete one of the user’s schedules or reminders.',
    inputSchema: schema(A.schedule_delete),
    annotations: { readOnlyHint: false, destructiveHint: true },
    async execute(args) {
      const p = parse(A.schedule_delete, args);
      if (!p.ok) return p.res;
      try {
        const s = scheduler.require(p.data.id);
        scheduler.removeUser(s.id);
        return { content: `Deleted ${s.name}.`, data: { id: s.id } };
      } catch (err) {
        return fail(err);
      }
    },
  };

  const RESERVED_CARD_PREFIXES = ['approval:', 'project:', 'memory.workflow:'];

  const cardUpsert: Tool = {
    name: 'home_card_upsert',
    description:
      'Create or update a Home card. kind ∈ text|media|player|tracker|table|event|tiles|action|link|moodboard with ' +
      'the matching data shape (table percent/delta cells take fractions: 0.034 shows as 3.4%); ' +
      'dedupe_key identifies the card (same key = update); priority 0–100; ' +
      'expires_at (Unix ms) when it stops being useful; actions are buttons ({type:"tool", id, label, tool, args} or ' +
      '{type:"navigate", id, label, href}); live {tool, args, every} re-polls a read-only tool to keep the card current (write tools are rejected).',
    inputSchema: schema(A.home_card_upsert),
    annotations: { readOnlyHint: false, destructiveHint: false },
    async execute(args) {
      if (args && typeof args === 'object') {
        const draft = args as { kind?: unknown; dedupe_key?: unknown };
        if (draft.kind === 'approval') {
          return { content: 'Approval cards are created by the permission gate, not home_card_upsert.', isError: true };
        }
        if (
          typeof draft.dedupe_key === 'string' &&
          RESERVED_CARD_PREFIXES.some((prefix) => (draft.dedupe_key as string).startsWith(prefix))
        ) {
          return { content: `dedupe_key "${draft.dedupe_key}" uses a reserved system prefix.`, isError: true };
        }
      }
      try {
        const card = cards.upsert(args as Parameters<CardRepo['upsert']>[0]);
        const state = card.state === 'active' ? '' : ` (it stays ${card.state})`;
        return {
          content: `Card ${card.id} saved: "${card.title}" (dedupe_key ${card.dedupe_key})${state}.`,
          data: { card },
        };
      } catch (err) {
        return fail(err);
      }
    },
  };

  const cardRemove: Tool = {
    name: 'home_card_remove',
    description: 'Remove a Home card by id or dedupe_key (when it is obsolete or done).',
    inputSchema: schema(A.home_card_remove),
    annotations: { readOnlyHint: false, destructiveHint: false },
    async execute(args) {
      const p = parse(A.home_card_remove, args);
      if (!p.ok) return p.res;
      if (!p.data.id && !p.data.dedupe_key) return { content: 'Give id or dedupe_key.', isError: true };
      const card = cards.removeBy({
        ...(p.data.id ? { id: p.data.id } : {}),
        ...(p.data.dedupe_key ? { dedupe_key: p.data.dedupe_key } : {}),
      });
      if (!card) return { content: 'No such card.', isError: true };
      return { content: `Card ${card.id} removed.`, data: { id: card.id } };
    },
  };

  return [reminderCreate, scheduleCreate, scheduleList, scheduleUpdate, scheduleDelete, cardUpsert, cardRemove];
}

export function proactiveToolProvider(d: ProactiveToolDeps): ToolProvider {
  const all = proactiveTools(d);
  return { id: 'proactive', tools: () => all };
}
