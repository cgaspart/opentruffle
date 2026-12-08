import { ReminderDraft, type Schedule, THREAD_IDS } from '@opentruffle/shared';
import { type ProactiveContext, stateGet, stateSet, threadInfo, userTimeZone } from './context.js';
import { localStamp, truncate } from './util.js';

/**
 * Reminders (§1.4 L9 `reminder_create`): sugar for a `once` schedule with a prompt action. When it
 * fires, the prompt runs in the reminder's thread (Main unless created from another convo
 * thread) and, unless `notify:false`, the user also gets a push notification straight away so
 * the reminder does not depend on the model choosing to notify.
 */

export interface ReminderMeta {
  text: string;
  notify: boolean;
  thread_id: number;
}

export const reminderKey = (scheduleId: string) => `reminder:${scheduleId}`;

export function reminderPrompt(text: string, at: string): string {
  return `Reminder due now (set for ${at}): "${text}". Remind the user in one short, friendly message. If the reminder implies a task you can help with, offer that help.`;
}

/** Threads a reminder may post into: convo threads the user reads. */
export function reminderThread(ctx: ProactiveContext, requested: number | undefined): number {
  if (requested === undefined) return THREAD_IDS.main;
  const t = threadInfo(ctx, requested);
  if (!t) throw new Error(`thread ${requested} not found`);
  if (t.kind === 'bulletin' || t.kind === 'system') return THREAD_IDS.main;
  return t.id;
}

export function reminderSchedule(ctx: ProactiveContext, input: ReminderDraft) {
  const r = ReminderDraft.parse(input);
  const threadId = reminderThread(ctx, r.thread_id);
  const at = localStamp(r.at, userTimeZone(ctx));
  return {
    create: {
      name: `Reminder: ${truncate(r.text, 80)}`,
      spec: { kind: 'once' as const, at: r.at },
      action: { type: 'prompt' as const, prompt: reminderPrompt(r.text, at), thread_id: threadId },
    },
    meta: { text: r.text, notify: r.notify, thread_id: threadId } satisfies ReminderMeta,
  };
}

export function saveReminderMeta(ctx: ProactiveContext, scheduleId: string, meta: ReminderMeta): void {
  stateSet(ctx, reminderKey(scheduleId), meta);
}

export function reminderMeta(ctx: ProactiveContext, scheduleId: string): ReminderMeta | undefined {
  return stateGet<ReminderMeta>(ctx, reminderKey(scheduleId));
}

/** Push the reminder to the user's devices (best effort). */
export async function notifyReminder(ctx: ProactiveContext, s: Schedule, meta: ReminderMeta): Promise<void> {
  if (!meta.notify) return;
  try {
    await ctx.notifier.notify({
      title: 'Reminder',
      body: truncate(meta.text, 200),
      urgency: 'high',
      link: `/convo?thread=${meta.thread_id}`,
      tag: `reminder:${s.id}`,
    });
  } catch (err) {
    ctx.log.warn('reminder notification failed', { schedule: s.id, err: String(err) });
  }
}
