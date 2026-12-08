import { Timestamp, type Tool, type ToolProvider } from '@opentruffle/shared';
import { z } from 'zod';
import { clockTime, formatTranscript, humanDuration, type MeetingManager } from './meeting.js';

/**
 * Meeting tools (A21: "what did we decide in Tuesday's meeting?"). Read-only; offered to every
 * thread kind so each kind's toolset stays fixed (§4.2).
 *
 * Contract gap: `shared/tools.ts` BUILTIN_TOOL_ARGS has no speech entries, so the argument schemas
 * live here.
 */
export const SPEECH_TOOL_ARGS = {
  meetings_list: z.object({
    query: z.string().optional().describe('Words to look for in the title, notes or transcript'),
    since: Timestamp.optional().describe('Only meetings that started at or after this time (Unix ms)'),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  meeting_read: z.object({
    meeting_id: z.string().min(1),
    from_ms: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('Read from this time on (ms from the start of the meeting): segments ending at or after it'),
    from_segment: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe("Continue a long transcript: the previous result's next_from_segment"),
    max_chars: z.number().int().min(200).max(60_000).optional(),
  }),
} as const;

const DEFAULT_READ_CHARS = 20_000;

const iso = (ts: number | null): string => (ts === null ? 'in progress' : new Date(ts).toISOString());

export function meetingsListTool(meetings: MeetingManager): Tool {
  const Args = SPEECH_TOOL_ARGS.meetings_list;
  return {
    name: 'meetings_list',
    description:
      'List recorded meetings (newest first) with their times and notes. Filter by words in the title, notes or ' +
      'transcript, or by start time. Use meeting_read for the full transcript.',
    inputSchema: z.toJSONSchema(Args, { io: 'input' }) as Record<string, unknown>,
    annotations: { readOnlyHint: true, destructiveHint: false },
    async execute(args) {
      const parsed = Args.safeParse(args ?? {});
      if (!parsed.success) return { content: `invalid arguments: ${z.prettifyError(parsed.error)}`, isError: true };
      const a = parsed.data;
      const list = meetings.list({
        limit: a.limit ?? 10,
        ...(a.since !== undefined ? { since: a.since } : {}),
        ...(a.query ? { query: a.query } : {}),
      });
      if (!list.length) return { content: 'No meetings found.', data: { meetings: [] } };
      const lines = list.map((m) => {
        const dur = m.ended_at !== null ? ` (${humanDuration(m.ended_at - m.started_at)})` : '';
        const notes = m.summary ? `\n  Notes: ${m.summary.replace(/\s+/g, ' ').slice(0, 300)}` : '';
        return `- ${m.id}: ${m.title ?? 'Untitled meeting'}, ${m.mode.replace('_', '-')}, ${iso(m.started_at)}${dur}${notes}`;
      });
      return { content: lines.join('\n'), data: { meetings: list } };
    },
  };
}

export function meetingReadTool(meetings: MeetingManager): Tool {
  const Args = SPEECH_TOOL_ARGS.meeting_read;
  return {
    name: 'meeting_read',
    description:
      "Read a meeting's notes and timestamped transcript. Long transcripts are paged: pass from_segment from " +
      "the previous result's `next_from_segment` to continue. from_ms starts the transcript at a point in time.",
    inputSchema: z.toJSONSchema(Args, { io: 'input' }) as Record<string, unknown>,
    annotations: { readOnlyHint: true, destructiveHint: false },
    async execute(args) {
      const parsed = Args.safeParse(args ?? {});
      if (!parsed.success) return { content: `invalid arguments: ${z.prettifyError(parsed.error)}`, isError: true };
      const a = parsed.data;
      const m = meetings.get(a.meeting_id);
      if (!m) return { content: `No meeting with id ${a.meeting_id}.`, isError: true };
      // Pages continue by segment index: adjacent segments often touch, so a time cursor would
      // return the last segment of the previous page again (and never advance past a long one).
      const all = meetings.segments(m.id, {
        ...(a.from_segment !== undefined ? { fromIdx: a.from_segment } : {}),
        ...(a.from_ms !== undefined ? { fromMs: a.from_ms } : {}),
      });
      const continuing = !!a.from_ms || !!a.from_segment;
      const budget = a.max_chars ?? DEFAULT_READ_CHARS;
      const header = [
        `Meeting ${m.id}: ${m.title ?? 'Untitled meeting'} (${m.mode.replace('_', '-')})`,
        `Started ${iso(m.started_at)}; ${m.ended_at !== null ? `ended ${iso(m.ended_at)}` : 'still in progress'}.`,
        m.summary && !continuing ? `\nNotes:\n${m.summary}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      let used = header.length;
      const shown: typeof all = [];
      for (const s of all) {
        const len = s.text.length + 12;
        if (shown.length && used + len > budget) break;
        shown.push(s);
        used += len;
      }
      const more = shown.length < all.length ? all[shown.length]!.idx : null;
      const from = continuing && shown.length ? shown[0]!.start_ms : 0;
      const body = shown.length
        ? `\nTranscript${from ? ` from ${clockTime(from)}` : ''}:\n${formatTranscript(shown)}`
        : '\nNo transcript.';
      const tail = more !== null ? `\n[transcript continues; call again with from_segment=${more}]` : '';
      return {
        content: `${header}${body}${tail}`,
        data: { meeting: m, segments: shown.map(({ idx: _idx, ...seg }) => seg), next_from_segment: more },
        citations: [
          {
            owner_type: 'meeting',
            owner_id: m.id,
            ...(m.thread_id !== null ? { thread_id: m.thread_id } : {}),
            title: m.title ?? 'Meeting',
            occurred_at: m.started_at,
          },
        ],
      };
    },
  };
}

export function speechToolProvider(meetings: MeetingManager): ToolProvider {
  const list = meetingsListTool(meetings);
  const read = meetingReadTool(meetings);
  return { id: 'speech', tools: () => [list, read] };
}
