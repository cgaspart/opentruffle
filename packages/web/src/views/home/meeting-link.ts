import type { MeetingMode } from '@opentruffle/shared';

/**
 * The meeting-prep card's "Join to take notes" link (§4.8 meeting prep, proactive/meeting-prep.ts
 * `joinHref`): Home with `?meeting=start&mode=…&title=…&calendar_event_id=…`. Home reads it and
 * asks for one click to start recording (capturing audio needs a user gesture, so it cannot start
 * on navigation alone), then creates the meeting with the title and calendar event id.
 */

/** The search params the link uses; Home drops them once the request is handled. */
export const MEETING_START_PARAMS = ['meeting', 'mode', 'title', 'calendar_event_id'] as const;

export interface MeetingStartRequest {
  mode: MeetingMode;
  title?: string;
  calendar_event_id?: string;
}

const TITLE_MAX = 200;
const EVENT_ID_MAX = 500;

const str = (v: unknown): string | undefined => {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return undefined;
};

/** The meeting start a Home URL asks for, or null when it asks for none. */
export function parseMeetingStart(search: Record<string, unknown>): MeetingStartRequest | null {
  if (str(search.meeting) !== 'start') return null;
  const mode: MeetingMode = str(search.mode) === 'online' ? 'online' : 'in_person';
  const title = str(search.title)?.replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX);
  const eventId = str(search.calendar_event_id)?.trim().slice(0, EVENT_ID_MAX);
  return {
    mode,
    ...(title ? { title } : {}),
    ...(eventId ? { calendar_event_id: eventId } : {}),
  };
}

/**
 * The mode to record in here. Online meetings record a shared tab's audio, which only desktop
 * browsers offer; elsewhere the microphone in the room is the fallback.
 */
export function effectiveMeetingMode(
  requested: MeetingMode,
  onlineSupported: boolean,
): { mode: MeetingMode; downgraded: boolean } {
  if (requested === 'online' && !onlineSupported) return { mode: 'in_person', downgraded: true };
  return { mode: requested, downgraded: false };
}

/** Home's search without the meeting-start params (other params, such as `card`, are kept). */
export function withoutMeetingStart(search: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(search)) {
    if (!(MEETING_START_PARAMS as readonly string[]).includes(k)) out[k] = v;
  }
  return out;
}
