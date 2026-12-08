import { describe, expect, it, vi } from 'vitest';
import { createMeetingStore, type MeetingDeps } from '../../src/lib/meeting.ts';
import type { AudioSource, Recording } from '../../src/lib/voice.ts';
import { classifyHref } from '../../src/views/home/links.ts';
import { effectiveMeetingMode, parseMeetingStart, withoutMeetingStart } from '../../src/views/home/meeting-link.ts';
import { homeSearch } from '../../src/views/home/route.tsx';

/** The href proactive/meeting-prep.ts `joinHref` builds for an online event. */
const JOIN =
  '/?meeting=start&mode=online&title=Sync+with+Ana&calendar_event_id=dev.opentruffle.google-calendar%3Ac1%3Ae1';

describe('"Join to take notes" link (§4.8 meeting prep)', () => {
  it('reaches Home as a route and parses into a meeting start request', () => {
    const target = classifyHref(JOIN);
    expect(target).toMatchObject({ kind: 'route', path: '/' });
    const search = homeSearch.parse((target as { search: Record<string, string> }).search);
    expect(parseMeetingStart(search)).toEqual({
      mode: 'online',
      title: 'Sync with Ana',
      calendar_event_id: 'dev.opentruffle.google-calendar:c1:e1',
    });
  });

  it('ignores Home URLs without a start request and sanitises the fields', () => {
    expect(parseMeetingStart({})).toBeNull();
    expect(parseMeetingStart({ card: 'c1' })).toBeNull();
    expect(parseMeetingStart({ meeting: 'stop', mode: 'online' })).toBeNull();
    expect(parseMeetingStart({ meeting: 'start', mode: 'weird', title: `  a\n  b  ${'x'.repeat(300)}` })).toEqual({
      mode: 'in_person',
      title: `a b ${'x'.repeat(196)}`,
    });
    // The router's search parser turns numeric-looking values into numbers.
    expect(parseMeetingStart({ meeting: 'start', title: 1234, calendar_event_id: 42 })).toEqual({
      mode: 'in_person',
      title: '1234',
      calendar_event_id: '42',
    });
    // Bad values never break Home's search parsing.
    expect(homeSearch.parse({ meeting: 'nope', mode: 7, card: '' })).toEqual({});
  });

  it('falls back to the microphone where tab audio cannot be shared', () => {
    expect(effectiveMeetingMode('online', false)).toEqual({ mode: 'in_person', downgraded: true });
    expect(effectiveMeetingMode('online', true)).toEqual({ mode: 'online', downgraded: false });
    expect(effectiveMeetingMode('in_person', false)).toEqual({ mode: 'in_person', downgraded: false });
  });

  it('closing the request keeps the rest of the search', () => {
    expect(
      withoutMeetingStart({ meeting: 'start', mode: 'online', title: 't', calendar_event_id: 'e', card: 'c1', x: 1 }),
    ).toEqual({ card: 'c1', x: 1 });
  });

  it('creates the meeting with the calendar event title and id', async () => {
    const rec: Recording = {
      paused: false,
      elapsed: () => 0,
      levels: () => [],
      pause() {},
      resume() {},
      stop: async () => {},
      cancel() {},
    } as unknown as Recording;
    const deps: MeetingDeps = {
      supported: () => true,
      acquire: vi.fn(async (): Promise<AudioSource> => ({ stream: {} as MediaStream, release() {} })),
      record: vi.fn(async () => rec),
      create: vi.fn(async () => ({ id: 'mtg_1', thread_id: 7, started_at: 1 })),
      upload: vi.fn(),
      end: vi.fn(async () => {}),
      load: () => null,
      save() {},
      onUploadError() {},
      onSourceEnded() {},
      sleep: async () => {},
    };
    const store = createMeetingStore(deps);
    const m = await store.getState().start('online', { title: 'Sync with Ana', calendar_event_id: 'gcal:c1:e1' });
    expect(m).toMatchObject({ id: 'mtg_1', thread_id: 7, mode: 'online' });
    expect(deps.acquire).toHaveBeenCalledWith('online', expect.any(Function));
    expect(deps.create).toHaveBeenCalledWith('online', { title: 'Sync with Ana', calendar_event_id: 'gcal:c1:e1' });
  });
});
