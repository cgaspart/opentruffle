import type { Tool, ToolProvider } from '@opentruffle/shared';
import type { Orchestrator } from './orchestrator.js';
import { publicDream, publicLesson, type Store } from './store.js';

/**
 * Dream tools (read-only, every thread kind): let the assistant answer "what did you dream
 * about?" or "why did you change?" from the gallery's own data.
 */
export function dreamToolProvider(d: { store: Store; orchestrator: Orchestrator }): ToolProvider {
  const status: Tool = {
    name: 'dream_status',
    description:
      'Dream (nightly learning) status: mode, the night in progress, pending lessons, the active adapter, and the most recent nights with their first-person summaries.',
    inputSchema: {
      type: 'object',
      properties: {
        nights: { type: 'integer', minimum: 1, maximum: 14, description: 'Recent nights to include (default 3).' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    async execute(args) {
      const n = Math.min(14, Math.max(1, Number((args as { nights?: number } | null)?.nights ?? 3) || 3));
      const s = d.orchestrator.status();
      const nights = d.store.dreams(n).map(publicDream);
      const lines = [
        `Mode: ${s.mode}${s.mode_reason ? ` (${s.mode_reason})` : ''}`,
        s.current
          ? `In progress: night ${s.current.night}, ${s.current.status}${s.phase ? ` (${s.phase} ${s.pct ?? 0}%)` : ''}`
          : 'No dream in progress.',
        `Pending lessons: ${s.pending_lessons}`,
        `Active adapter: ${s.active_adapter_id ?? 'none (base model)'}`,
        ...nights.map(
          (x) => `- ${x.night}: ${x.status}${x.summary ? ` — ${x.summary}` : ''} (${x.lessons_count} lessons)`,
        ),
      ];
      return { content: lines.join('\n'), data: { status: s, dreams: nights } };
    },
  };
  const lessons: Tool = {
    name: 'dream_lessons',
    description:
      'Lessons Dream learned (or will learn): for one night by its date (YYYY-MM-DD), or the pending lessons when no night is given.',
    inputSchema: {
      type: 'object',
      properties: { night: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    async execute(args) {
      const night = (args as { night?: string } | null)?.night;
      const list = night
        ? (() => {
            const dream = d.store.dreamByNight(night);
            return dream ? d.store.lessonsOfDream(dream.id).filter((l) => l.lint?.ok !== false) : null;
          })()
        : d.store.pendingLessons({ limit: 50 });
      if (list === null) return { content: `No dream for the night of ${night}.`, isError: true };
      if (!list.length) return { content: night ? `No lessons for ${night}.` : 'No pending lessons.' };
      return {
        content: list.map((l) => `- (${l.category}${l.rejected ? ', rejected by the user' : ''}) ${l.text}`).join('\n'),
        data: { lessons: list.map(publicLesson) },
      };
    },
  };
  return { id: 'dream', tools: () => [status, lessons] };
}
