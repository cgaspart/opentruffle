import { type LessonCategory, SLOTS } from '@opentruffle/shared';
import type { DreamContext } from './context.js';
import type { LessonRecord } from './store.js';
import { errorMessage, renderTemplate, truncate } from './util.js';

/**
 * The dream summary (§4.7.5 Summary, §1.4 L20): after the gate the core model writes one or two
 * first-person sentences ("I'll …") grounded in the night's lessons (`prompts/summary.md`). Nights
 * that change nothing get a plain deterministic line instead.
 */

export type SummaryOutcome = 'promoted' | 'insights_only';

const CATEGORY_WORDS: Record<LessonCategory, string> = {
  intent: 'what you actually mean',
  preference: 'how you like things done',
  voice: 'the way you like me to write',
  tool_use: 'using my tools',
  recovery: 'recovering when something goes wrong',
  grounding: 'sticking to what I actually know',
};

/** Deterministic first-person fallback built from the categories. */
export function fallbackSummary(lessons: readonly Pick<LessonRecord, 'category'>[], outcome: SummaryOutcome): string {
  const counts = new Map<LessonCategory, number>();
  for (const l of lessons) counts.set(l.category, (counts.get(l.category) ?? 0) + 1);
  const top = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([c]) => CATEGORY_WORDS[c]);
  const about = top.length === 2 ? `${top[0]} and ${top[1]}` : (top[0] ?? 'our recent conversations');
  return outcome === 'promoted'
    ? `I'll be better at ${about}: I practised ${lessons.length} lessons from our recent conversations last night.`
    : `I'll keep ${about} in mind: I thought through ${lessons.length} lessons last night and kept them as notes.`;
}

export function skippedSummary(lessons: number, minLessons: number, tokens: number, minTokens: number): string {
  const count = (n: number, unit: string) => `${n.toLocaleString('en-US')} ${unit}${n === 1 ? '' : 's'}`;
  const totals = (n: number, scored: number) => `${count(n, 'lesson')} and ${count(scored, 'scored token')}`;
  return `I've gathered ${totals(lessons, tokens)}. Training needs at least ${totals(minLessons, minTokens)}.`;
}

/** A night with enough lessons but nothing held out to check a candidate against. */
export function unjudgeableSummary(lessons: number): string {
  return `Still gathering: I have ${lessons} lessons, but not yet enough of your own words set aside to check that practising them helps.`;
}

export function rejectedSummary(lessons: number): string {
  return `I practised ${lessons} lessons last night, but the result didn't pass my checks, so I'm staying as I was.`;
}

export function lowDiskSummary(freeGiB: number, needGiB: number): string {
  return `Skipped Dream: only ${freeGiB.toFixed(1)} GiB of disk space is free (need at least ${needGiB.toFixed(1)} GiB).`;
}

export async function writeSummary(
  ctx: DreamContext,
  lessons: readonly LessonRecord[],
  outcome: SummaryOutcome,
  signal?: AbortSignal,
): Promise<string> {
  if (!lessons.length) return fallbackSummary(lessons, outcome);
  const system = renderTemplate(ctx.prompts.summary, {
    assistant_name: ctx.settings.get('assistant_name') || 'opentruffle',
    outcome:
      outcome === 'promoted'
        ? 'the new version of you passed every check and is now active.'
        : 'weight updates are unavailable on this box, so the lessons were kept as notes.',
  });
  const list = lessons
    .slice(0, 40)
    .map((l) => `- (${l.category}) ${truncate(l.text, 300)}`)
    .join('\n');
  try {
    const res = await ctx.chat.complete(
      {
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: `Lessons:\n${list}` },
        ],
        reasoning: { effort: 'off' },
        temperature: 0.6,
        max_tokens: 200,
      },
      { slot: SLOTS.worker, ...(signal ? { signal } : {}) },
    );
    const text = res.text
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^["“]|["”]$/g, '');
    if (text.length >= 10) return truncate(text, 600);
  } catch (e) {
    ctx.log.warn('dream: summary generation failed; using the fallback', { err: errorMessage(e) });
  }
  return fallbackSummary(lessons, outcome);
}
