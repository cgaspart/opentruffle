import type { MeetingAudioAck, MeetingMode, Settings } from '@opentruffle/shared';
import { create, type StoreApi, type UseBoundStore } from 'zustand';
import { api, isApiError } from './api';
import { readPref, writePref } from './drafts';
import { qk, queryClient } from './query';
import { errorMessage, toast } from './toast';
import {
  type AudioSource,
  MicError,
  micSupported,
  openMic,
  pickRecorderMime,
  type Recording,
  startRecording,
  stopTracks,
} from './voice';

/**
 * Meeting notes (§1.5 A21). The recorder lives here, at shell level, not in a view: leaving the
 * meeting thread (to ask something in Main, say) keeps recording, and a bar elsewhere in the app
 * leads back. The active meeting, the next upload `seq` and the recorded time are saved in a
 * per-device pref, so after a reload recording continues the same seq stream instead of
 * restarting at 0 and colliding with chunks the box already has.
 *
 * Pause/Resume use `MediaRecorder.pause()/resume()` on one recorder, so the uploaded chunks form
 * a single container. Only a reload (or a lost tab share) starts a new recorder, and so a new
 * container, mid-stream; see the contract gap noted in the chunk report.
 *
 * In person records the mic. Online (desktop) records a shared tab's audio via
 * `getDisplayMedia`, mixed with the mic so the person's own voice is in the notes.
 */

export const ACTIVE_MEETING_PREF = 'meeting.active';
export const MEETING_CHUNK_MS = 5000;
/** `POST /meetings/:id/audio` accepts webm, ogg and wav only (no MP4, which older iOS Safari records). */
export const MEETING_MIMES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/ogg'] as const;
const TRANSCRIPT_KEEP = 4000;
const UPLOAD_ATTEMPTS = 3;

export interface ActiveMeeting {
  id: string;
  thread_id: number | null;
  mode: MeetingMode;
  started_at: number;
  /** The seq the next uploaded chunk gets. */
  next_seq: number;
  /** Audio recorded by earlier recorder sessions (before a reload). */
  recorded_ms: number;
}

export type MeetingPhase = 'idle' | 'starting' | 'recording' | 'paused' | 'ending';

/**
 * What a meeting is about, sent with `POST /meetings` (MeetingCreate): the meeting-prep card's
 * "Join to take notes" passes the calendar event's title and id so the notes are tied to it.
 */
export interface MeetingStartMeta {
  title?: string;
  calendar_event_id?: string;
}

export class MeetingUnsupportedError extends Error {
  constructor() {
    super(
      'Meeting notes are not supported in this browser yet: it records only MP4 audio, which the box does not accept for meetings. Use Chrome, Edge, Firefox or a newer Safari.',
    );
    this.name = 'MeetingUnsupportedError';
  }
}

export interface MeetingDeps {
  /** Can this browser record a container the meeting route accepts? */
  supported(): boolean;
  /** Must start capture synchronously enough to keep the click's user activation (tab sharing). */
  acquire(mode: MeetingMode, onEnded: () => void): Promise<AudioSource>;
  record(source: AudioSource, onChunk: (b: Blob) => void): Promise<Recording>;
  create(
    mode: MeetingMode,
    meta?: MeetingStartMeta,
  ): Promise<{ id: string; thread_id: number | null; started_at: number }>;
  upload(id: string, seq: number, chunk: Blob): Promise<MeetingAudioAck>;
  end(id: string): Promise<void>;
  load(): ActiveMeeting | null;
  save(m: ActiveMeeting | null): void;
  /** A chunk could not be saved after retries. */
  onUploadError(e: unknown): void;
  /** The shared tab stopped sharing audio. */
  onSourceEnded(): void;
  sleep(ms: number): Promise<void>;
}

export interface MeetingState {
  meeting: ActiveMeeting | null;
  phase: MeetingPhase;
  /** Live transcript from the box's `MeetingAudioAck.partial`s. */
  transcript: string;
  /** Create a meeting and start recording it. Call from the click handler (tab sharing). */
  start(mode: MeetingMode, meta?: MeetingStartMeta): Promise<ActiveMeeting>;
  /** Resume after Pause, or start a new recorder for a restored meeting. */
  record(): Promise<void>;
  pause(): void;
  end(): Promise<void>;
  /** Drop the local recorder and record of the meeting (sign-out). */
  discard(): void;
  elapsed(): number;
  levels(): number[];
}

/** Old saves lack `mode`/`next_seq`; anything malformed is ignored. */
export function normalizeMeeting(v: unknown): ActiveMeeting | null {
  if (!v || typeof v !== 'object') return null;
  const m = v as Partial<ActiveMeeting>;
  if (typeof m.id !== 'string' || !m.id) return null;
  return {
    id: m.id,
    thread_id: typeof m.thread_id === 'number' ? m.thread_id : null,
    mode: m.mode === 'online' ? 'online' : 'in_person',
    started_at: typeof m.started_at === 'number' ? m.started_at : Date.now(),
    next_seq: typeof m.next_seq === 'number' && Number.isInteger(m.next_seq) && m.next_seq >= 0 ? m.next_seq : 0,
    recorded_ms: typeof m.recorded_ms === 'number' && m.recorded_ms >= 0 ? m.recorded_ms : 0,
  };
}

/**
 * Merge a chunk's partial transcript: some engines return the whole transcript so far, others
 * only the newly heard words.
 */
export function mergeTranscript(cur: string, partial: string): string {
  const p = partial.trim();
  if (!p) return cur;
  const next = cur && p.startsWith(cur) ? p : cur ? `${cur} ${p}` : p;
  return next.length > TRANSCRIPT_KEEP ? next.slice(next.length - TRANSCRIPT_KEEP) : next;
}

export function createMeetingStore(deps: MeetingDeps): UseBoundStore<StoreApi<MeetingState>> {
  let rec: Recording | null = null;
  let chain: Promise<unknown> = Promise.resolve();
  let baseMs = 0;

  const restored = deps.load();
  baseMs = restored?.recorded_ms ?? 0;

  return create<MeetingState>((set, get) => {
    const persist = (patch: Partial<ActiveMeeting> = {}) => {
      const m = get().meeting;
      if (!m) return;
      const next = { ...m, ...patch, recorded_ms: baseMs + (rec?.elapsed() ?? 0) };
      deps.save(next);
      set({ meeting: next });
    };

    const uploadWithRetry = async (id: string, seq: number, chunk: Blob) => {
      for (let attempt = 1; ; attempt++) {
        try {
          return await deps.upload(id, seq, chunk);
        } catch (e) {
          const client = isApiError(e) && e.status >= 400 && e.status < 500;
          if (client || attempt >= UPLOAD_ATTEMPTS) throw e;
          await deps.sleep(1000 * attempt);
        }
      }
    };

    const onChunk = (chunk: Blob) => {
      const m = get().meeting;
      if (!m) return;
      const seq = m.next_seq;
      // Claim the seq before uploading, and save it, so nothing reuses it after a reload.
      persist({ next_seq: seq + 1 });
      chain = chain
        .then(() => uploadWithRetry(m.id, seq, chunk))
        .then((ack) => {
          if (ack?.partial?.text && get().meeting?.id === m.id) {
            set({ transcript: mergeTranscript(get().transcript, ack.partial.text) });
          }
        })
        .catch((e) => deps.onUploadError(e));
    };

    const cancelRecorder = () => {
      rec?.cancel();
      rec = null;
    };

    const sourceEnded = () => {
      if (get().phase !== 'recording' || !rec) return;
      // The shared tab is gone: this recorder cannot continue. Stop it cleanly (its last chunk
      // still uploads) and let the person share again with Record.
      const r = rec;
      baseMs += r.elapsed();
      rec = null;
      void r.stop().catch(() => {});
      persist();
      set({ phase: 'paused' });
      deps.onSourceEnded();
    };

    const startRecorder = async (mode: MeetingMode) => {
      const source = await deps.acquire(mode, sourceEnded);
      return deps.record(source, onChunk);
    };

    return {
      meeting: restored,
      phase: restored ? 'paused' : 'idle',
      transcript: '',

      start: async (mode, meta) => {
        const s = get();
        if (s.meeting || s.phase !== 'idle') throw new Error('Meeting notes are already running. End them first.');
        if (!deps.supported()) throw new MeetingUnsupportedError();
        set({ phase: 'starting', transcript: '' });
        // Capture first: tab sharing needs the click's user activation, which an earlier
        // network round trip could use up.
        let source: AudioSource;
        try {
          source = await deps.acquire(mode, sourceEnded);
        } catch (e) {
          set({ phase: 'idle' });
          throw e;
        }
        let created: Awaited<ReturnType<MeetingDeps['create']>>;
        try {
          created = await deps.create(mode, meta);
        } catch (e) {
          source.release();
          set({ phase: 'idle' });
          throw e;
        }
        const meeting: ActiveMeeting = { ...created, mode, next_seq: 0, recorded_ms: 0 };
        baseMs = 0;
        chain = Promise.resolve();
        deps.save(meeting);
        set({ meeting });
        try {
          rec = await deps.record(source, onChunk);
          set({ phase: 'recording' });
        } catch (e) {
          set({ phase: 'paused' });
          throw e;
        }
        return meeting;
      },

      record: async () => {
        const s = get();
        if (!s.meeting || s.phase === 'starting' || s.phase === 'recording' || s.phase === 'ending') return;
        if (rec?.paused) {
          rec.resume();
          set({ phase: 'recording' });
          return;
        }
        if (!deps.supported()) throw new MeetingUnsupportedError();
        set({ phase: 'starting' });
        try {
          rec = await startRecorder(s.meeting.mode);
          if (!get().meeting) {
            // Discarded while starting.
            cancelRecorder();
            return;
          }
          set({ phase: 'recording' });
        } catch (e) {
          if (get().meeting) set({ phase: 'paused' });
          throw e;
        }
      },

      pause: () => {
        if (get().phase !== 'recording' || !rec) return;
        rec.pause();
        set({ phase: 'paused' });
        persist();
      },

      end: async () => {
        const s = get();
        if (!s.meeting || s.phase === 'ending' || s.phase === 'starting') return;
        const id = s.meeting.id;
        set({ phase: 'ending' });
        try {
          if (rec) {
            const r = rec;
            baseMs += r.elapsed();
            rec = null;
            // The final chunk arrives through onChunk before stop resolves.
            await r.stop().catch(() => {});
          }
          await chain;
          await deps.end(id);
          deps.save(null);
          baseMs = 0;
          set({ meeting: null, phase: 'idle', transcript: '' });
        } catch (e) {
          set({ phase: 'paused' });
          persist();
          throw e;
        }
      },

      discard: () => {
        cancelRecorder();
        baseMs = 0;
        chain = Promise.resolve();
        deps.save(null);
        set({ meeting: null, phase: 'idle', transcript: '' });
      },

      elapsed: () => baseMs + (rec?.elapsed() ?? 0),
      levels: () => rec?.levels() ?? [],
    };
  });
}

// ---------------------------------------------------------------------------
// Browser wiring
// ---------------------------------------------------------------------------

function micDeviceId(): string | null {
  return queryClient.getQueryData<Settings>(qk.settings)?.audio?.mic_device_id ?? null;
}

export function displayAudioSupported(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getDisplayMedia === 'function';
}

/** A shared tab's audio, mixed with the mic when it is available. */
async function acquireOnline(onEnded: () => void): Promise<AudioSource> {
  if (!displayAudioSupported()) {
    throw new MicError(
      'unsupported',
      'This browser cannot share tab audio. Use desktop Chrome or Edge, or record in person.',
    );
  }
  let display: MediaStream;
  try {
    // Chromium only offers tab audio together with video; the video track is unused.
    display = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
  } catch (e) {
    const name = (e as DOMException)?.name;
    if (name === 'NotAllowedError' || name === 'AbortError') {
      throw new MicError('denied', 'Sharing was cancelled, so there is nothing to record.');
    }
    throw new MicError('failed', 'Tab sharing could not start.');
  }
  const tabAudio = display.getAudioTracks();
  if (tabAudio.length === 0) {
    stopTracks(display);
    throw new MicError('no_device', 'No audio was shared. Share a browser tab and turn on "Share tab audio".');
  }
  let mic: AudioSource | null = null;
  try {
    mic = await openMic({ deviceId: micDeviceId() });
  } catch {
    // Tab audio alone still captures the other participants.
  }
  let ctx: AudioContext;
  try {
    ctx = new AudioContext();
  } catch {
    stopTracks(display);
    mic?.release();
    throw new MicError('unsupported', 'This browser cannot mix tab audio.');
  }
  const dest = ctx.createMediaStreamDestination();
  ctx.createMediaStreamSource(new MediaStream(tabAudio)).connect(dest);
  if (mic) ctx.createMediaStreamSource(mic.stream).connect(dest);
  void ctx.resume();
  for (const t of tabAudio) t.addEventListener('ended', onEnded, { once: true });
  return {
    stream: dest.stream,
    release: () => {
      for (const t of tabAudio) t.removeEventListener('ended', onEnded);
      stopTracks(display);
      mic?.release();
      stopTracks(dest.stream);
      void ctx.close().catch(() => {});
    },
  };
}

const browserDeps: MeetingDeps = {
  supported: () => micSupported() && pickRecorderMime((t) => MediaRecorder.isTypeSupported(t), MEETING_MIMES) !== '',
  acquire: (mode, onEnded) => (mode === 'online' ? acquireOnline(onEnded) : openMic({ deviceId: micDeviceId() })),
  record: (source, onChunk) =>
    startRecording({ source, onChunk, timeslice: MEETING_CHUNK_MS, mimeCandidates: MEETING_MIMES }),
  create: async (mode, meta) => {
    const title = meta?.title?.trim();
    const eventId = meta?.calendar_event_id?.trim();
    const m = await api.call('POST /meetings', {
      body: { mode, ...(title ? { title } : {}), ...(eventId ? { calendar_event_id: eventId } : {}) },
    });
    return { id: m.id, thread_id: m.thread_id, started_at: m.started_at };
  },
  upload: (id, seq, chunk) =>
    api.binary('POST /meetings/:id/audio', { params: { id }, query: { seq }, body: chunk }) as Promise<MeetingAudioAck>,
  end: async (id) => {
    await api.call('POST /meetings/:id/end', { params: { id } });
  },
  load: () => normalizeMeeting(readPref<unknown>(ACTIVE_MEETING_PREF, null)),
  save: (m) => writePref(ACTIVE_MEETING_PREF, m),
  onUploadError: (e) => toast.error('Some meeting audio was not saved', { body: errorMessage(e) }),
  onSourceEnded: () =>
    toast.info('Tab audio sharing stopped', { body: 'Meeting notes are paused. Press Record to share again.' }),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

export const useMeetingStore = createMeetingStore(browserDeps);

// Closing or reloading the tab stops the recorder; ask first while it is running.
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', (e) => {
    if (useMeetingStore.getState().phase !== 'recording') return;
    e.preventDefault();
    e.returnValue = '';
  });
}
