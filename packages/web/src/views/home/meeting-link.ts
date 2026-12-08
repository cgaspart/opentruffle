import { MEETING_START_PARAMS, type MeetingCreate, type MeetingMode } from '@opentruffle/shared';

/**
 * The meeting-prep card's "Join to take notes" link (§4.8 meeting prep): Home with
 * `?meeting=start&mode=…&title=…&calendar_event_id=…`, built by the shared `meetingStartHref` and
 * read back by the shared `parseMeetingStart` (shared system.ts). Home asks for one click to start
 * recording (capturing audio needs a user gesture, so it cannot start on navigation alone), then
 * creates the meeting with the title and calendar event id.
 */

export { MEETING_START_PARAMS, parseMeetingStart } from '@opentruffle/shared';

export type MeetingStartRequest = MeetingCreate;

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
