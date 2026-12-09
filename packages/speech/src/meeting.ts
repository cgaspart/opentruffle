import { createHash, type Hash, randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readdirSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { newId as defaultNewId } from '@opentruffle/kernel';
import {
  type AgentApi,
  type AttachmentWriter,
  type Clock,
  type EventBus,
  type JobCtx,
  type JobQueue,
  type Logger,
  type Meeting,
  type MeetingAudioAck,
  type MeetingCreate,
  type MeetingEndResponse,
  type MeetingMode,
  type RunOutcome,
  type SettingsRepo,
  type SqlDb,
  THREAD_IDS,
  type Transcript,
  type TranscriptSegment,
} from '@opentruffle/shared';
import {
  type AudioStreamDecoder,
  createStreamDecoder,
  decodeBounded,
  detectContainer,
  type StreamContainer,
  sniffContainer,
} from './audio/decode.js';
import {
  AudioDecodeError,
  AudioTooLongError,
  MeetingNotFoundError,
  MeetingStateError,
  SpeechError,
  SpeechUnavailableError,
  UnsupportedAudioError,
} from './audio/errors.js';
import { OggOpusEncoder } from './audio/opus.js';
import { type SpeechEngine, WorkerCrashedError } from './engine.js';
import { type SherpaVadParams, SPEECH_SAMPLE_RATE } from './models.js';
import type { Transcriber } from './stt.js';
import { VadStream } from './vad.js';

/**
 * Job that owns a meeting's notes run (payload MeetingSummaryJob): it starts the run if needed,
 * waits for it, replaces a run that ends without notes, and stores and announces the notes.
 */
export const MEETING_SUMMARY_JOB = 'speech.meeting_summary';
export interface MeetingSummaryJob {
  meeting_id: string;
  /** Consecutive waits for the current run that timed out (carried by re-enqueued jobs). */
  waits?: number;
}

/** What one `speech.meeting_summary` job did. */
export interface MeetingSummaryResult {
  summary: boolean;
  /**
   * done: notes stored; waiting: the run is parked on an approval or still running (a follow-up job
   * checks again); retrying: the run ended without notes and another was started; failed: gave up
   * (the user was told); skipped: nothing to do.
   */
  status: 'done' | 'waiting' | 'retrying' | 'failed' | 'skipped';
}

/** A transcript segment with its position in the meeting (a stable paging cursor). */
export type IndexedSegment = TranscriptSegment & { idx: number };

export interface MeetingOptions {
  /** End a meeting automatically after this long without audio (default 30 min). */
  idleEndMs?: number;
  /** How far ahead of the next expected chunk a `seq` may be (default 32). */
  maxOutOfOrder?: number;
  /** Largest accepted chunk (default 16 MiB). */
  maxChunkBytes?: number;
  /** Publish a transcript node once pending segments span this long (default 30 s)… */
  transcriptNodeSeconds?: number;
  /** …or hold this many characters (default 1200). */
  transcriptNodeChars?: number;
  /** How long the summary job waits for the run per attempt (default 20 min). */
  summaryTimeoutMs?: number;
  /** Give up on notes after this many consecutive waits time out without the run ending (default 6). */
  maxSummaryWaits?: number;
  /** Notes runs started per meeting before giving up (default 3: the first plus two replacements). */
  maxSummaryRuns?: number;
  /** How often the summary job checks a run parked on an approval (default 10 min). */
  approvalRecheckMs?: number;
  /** A missing chunk is declared lost once a later chunk has waited this long for it (default 60 s). */
  gapTimeoutMs?: number;
  /** Longest audio a single chunk may decode to (default 10 min). */
  maxChunkSeconds?: number;
  /** VAD parameters for meetings. */
  vad?: Partial<SherpaVadParams>;
  /** Audio kept around each VAD segment (default 200 ms). */
  padMs?: number;
  /** Store the recording as an Ogg Opus attachment when the meeting ends (needs blobsDir; default true). */
  keepRecording?: boolean;
  /** Opus bitrate of stored recordings (default 24 kbps). */
  recordingBitrate?: number;
  /** Maximum total uploaded chunk bytes per meeting (default 512 MiB). */
  maxMeetingBytes?: number;
  /** Maximum uploaded chunks per meeting (default 20,000). */
  maxMeetingChunks?: number;
  /** Maximum concurrently open (un-ended) meetings (default 8). */
  maxOpenMeetings?: number;
}

export interface MeetingManagerDeps {
  db: SqlDb;
  agent: AgentApi;
  jobs: JobQueue;
  clock: Clock;
  log: Logger;
  settings: SettingsRepo;
  engine: SpeechEngine;
  transcriber: Transcriber;
  /** Content-addressed blob directory (`<data>/blobs/sha256`); null disables stored recordings. */
  blobsDir: string | null;
  /**
   * The shared attachment writer (agent's AttachmentStore). When given, finished recordings are
   * registered through it (extraction hooks, one owner of the attachments table); without it they
   * are moved into `blobsDir` and inserted directly (standalone/tests).
   */
  attachments?: AttachmentWriter;
  /** `meeting.updated` (persisted) and `meeting.transcript` (ephemeral) go here when given. */
  bus?: EventBus;
  newId?: () => string;
  options?: MeetingOptions;
}

interface MeetingRow {
  id: string;
  title: string | null;
  mode: MeetingMode;
  thread_id: number | null;
  audio_attachment_id: string | null;
  started_at: number;
  ended_at: number | null;
  summary: string | null;
  calendar_event_id: string | null;
  container: StreamContainer | null;
  next_seq: number;
  last_audio_at: number | null;
  summary_run_id: string | null;
  main_node_id: number | null;
  summary_status: 'pending' | 'done' | 'failed' | null;
  summary_runs: number;
}

interface SegmentRow {
  idx: number;
  start_ms: number;
  end_ms: number;
  text: string;
  speaker: string | null;
  node_id: number | null;
}

const toMeeting = (r: MeetingRow): Meeting => ({
  id: r.id,
  title: r.title,
  mode: r.mode,
  thread_id: r.thread_id,
  audio_attachment_id: r.audio_attachment_id,
  started_at: r.started_at,
  ended_at: r.ended_at,
  summary: r.summary,
});

/** Deterministic audio errors: the chunk is skipped (retrying it cannot help). */
const isAudioError = (err: unknown): err is AudioDecodeError | UnsupportedAudioError | AudioTooLongError =>
  err instanceof AudioDecodeError || err instanceof UnsupportedAudioError || err instanceof AudioTooLongError;

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Is a process with this pid running? (Signal 0 only checks; EPERM means it exists but is not ours.) */
function processRuns(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const isNotFoundError = (err: unknown): boolean => {
  if (!err || typeof err !== 'object') return false;
  if ((err as { code?: unknown }).code === 'not_found') return true;
  if (err instanceof Error && /\bnot[_ ]found\b|^unknown run\b/i.test(err.message)) return true;
  return false;
};

/** Delay before a summary job re-checks a run whose wait timed out. */
const SUMMARY_RECHECK_MS = 30_000;

const toSegment = (r: SegmentRow): TranscriptSegment => ({
  start_ms: r.start_ms,
  end_ms: r.end_ms,
  text: r.text,
  ...(r.speaker ? { speaker: r.speaker } : {}),
});

/** `ms` → `m:ss` or `h:mm:ss`. */
export function clockTime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

/** Human duration such as `47 min` or `1 h 05 min`. */
export function humanDuration(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 1) return `${Math.max(1, Math.round(ms / 1000))} s`;
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min`;
}

/** Transcript lines as published in the meeting thread: `[m:ss] text`. */
export const formatTranscript = (segs: TranscriptSegment[]): string =>
  segs.map((s) => `[${clockTime(s.start_ms)}]${s.speaker ? ` ${s.speaker}:` : ''} ${s.text}`).join('\n');

/** Longest meeting title quoted to the model. */
const PROMPT_TITLE_MAX = 120;

/**
 * A meeting title as it is quoted inside the notes instruction. The title is often not the owner's
 * words: a meeting started from a calendar card carries the invite's title, which whoever sent the
 * invite wrote, and the instruction is a `user` message. So it is kept to one short line with
 * nothing that could close the quotation or open markup (double quotes of every script, backticks,
 * angle brackets, control and format characters): it stays a name inside the sentence.
 */
export function promptTitle(title: string | null): string | null {
  const t = (title ?? '')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/["`<>\u00ab\u00bb\u201c-\u201f\u2039\u203a\u300c-\u300f\u301d-\u301f\uff02\uff1c\uff1e]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return null;
  return t.length > PROMPT_TITLE_MAX ? `${t.slice(0, PROMPT_TITLE_MAX - 1).trimEnd()}…` : t;
}

/** The instruction that starts the notes run once the meeting ends (the transcript is in the thread above). */
export function summaryPrompt(m: { title: string | null; mode: MeetingMode }, durationMs: number): string {
  const where = m.mode === 'online' ? 'online meeting' : 'in-person meeting';
  const title = promptTitle(m.title);
  return [
    `The ${where}${title ? ` "${title}"` : ''} has ended (${humanDuration(durationMs)}). Its transcript is above.`,
    'Write the meeting notes in markdown, using only what was said:',
    '- **Summary**: two or three sentences.',
    '- **Key points**',
    '- **Decisions**',
    '- **Action items**: owner and due date when stated.',
    '- **Open questions**',
    'Leave out empty sections. Speech recognition can mishear names and numbers; flag anything that looks garbled instead of guessing.',
  ].join('\n');
}

/** Spilled on-disk recording file written incrementally to avoid buffering multi-hour meetings in RAM. */
interface RecordingSpill {
  path: string;
  fd: number | null;
  hash: Hash;
  bytes: number;
}

/** Live state of one meeting being recorded. */
interface Session {
  meetingId: string;
  container: StreamContainer;
  decoder: AudioStreamDecoder;
  vad: VadStream;
  recorder: OggOpusEncoder | null;
  spill: RecordingSpill | null;
  /** Samples decoded so far (16 kHz). */
  samples: number;
  nextIdx: number;
  /** During a restart replay: segments ending before this are already stored. */
  replayUntilMs: number;
}

/**
 * Meeting sessions (A21): chunked audio upload in `seq` order → decode → VAD → Parakeet → live
 * transcript in the meeting thread → summary run on end.
 */
export class MeetingManager {
  private readonly sessions = new Map<string, Session>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly summaryLocks = new Map<string, Promise<unknown>>();
  private readonly idleTimers = new Map<string, () => void>();
  /** Recording files this manager is writing; any other `rec-*.ogg.tmp` was left behind by a crash. */
  private readonly liveSpills = new Set<string>();
  private readonly o: Required<Omit<MeetingOptions, 'vad'>> & { vad: Partial<SherpaVadParams> };
  private readonly newId: () => string;
  private closed = false;

  constructor(private readonly d: MeetingManagerDeps) {
    const o = d.options ?? {};
    this.o = {
      idleEndMs: o.idleEndMs ?? 30 * 60_000,
      maxOutOfOrder: o.maxOutOfOrder ?? 32,
      maxChunkBytes: o.maxChunkBytes ?? 16 * 1024 * 1024,
      transcriptNodeSeconds: o.transcriptNodeSeconds ?? 30,
      transcriptNodeChars: o.transcriptNodeChars ?? 1200,
      summaryTimeoutMs: o.summaryTimeoutMs ?? 20 * 60_000,
      maxSummaryWaits: o.maxSummaryWaits ?? 6,
      maxSummaryRuns: o.maxSummaryRuns ?? 3,
      approvalRecheckMs: o.approvalRecheckMs ?? 10 * 60_000,
      gapTimeoutMs: o.gapTimeoutMs ?? 60_000,
      maxChunkSeconds: o.maxChunkSeconds ?? 10 * 60,
      vad: o.vad ?? {},
      padMs: o.padMs ?? 200,
      keepRecording: o.keepRecording ?? true,
      recordingBitrate: o.recordingBitrate ?? 24_000,
      maxMeetingBytes: o.maxMeetingBytes ?? 512 * 1024 * 1024,
      maxMeetingChunks: o.maxMeetingChunks ?? 20_000,
      maxOpenMeetings: o.maxOpenMeetings ?? 8,
    };
    this.newId = d.newId ?? defaultNewId;
  }

  // -------------------------------------------------------------------------------------------
  // Queries
  // -------------------------------------------------------------------------------------------

  private row(id: string): MeetingRow | undefined {
    return this.d.db.prepare<MeetingRow>('SELECT * FROM meetings WHERE id = ?').get(id);
  }

  private mustRow(id: string): MeetingRow {
    const r = this.row(id);
    if (!r) throw new MeetingNotFoundError(id);
    return r;
  }

  get(id: string): Meeting | undefined {
    const r = this.row(id);
    return r ? toMeeting(r) : undefined;
  }

  /** Most recent first. `query` matches the title, summary or transcript text. */
  list(o: { limit?: number; since?: number; query?: string; includeOpen?: boolean } = {}): Meeting[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (o.since !== undefined) {
      where.push('m.started_at >= ?');
      args.push(o.since);
    }
    if (o.includeOpen === false) where.push('m.ended_at IS NOT NULL');
    if (o.query?.trim()) {
      const like = `%${o.query.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      where.push(
        `(m.title LIKE ? ESCAPE '\\' OR m.summary LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM meeting_segments s WHERE s.meeting_id = m.id AND s.text LIKE ? ESCAPE '\\'))`,
      );
      args.push(like, like, like);
    }
    const sql = `SELECT m.* FROM meetings m ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY m.started_at DESC, m.id DESC LIMIT ?`;
    args.push(Math.max(1, Math.min(200, o.limit ?? 20)));
    return this.d.db
      .prepare<MeetingRow>(sql)
      .all(...args)
      .map(toMeeting);
  }

  /**
   * Stored segments in order, with their index. `fromMs`/`toMs` select the segments overlapping a
   * time window; `fromIdx` pages by position (segments can touch, so time is not a safe cursor).
   */
  segments(id: string, o: { fromIdx?: number; fromMs?: number; toMs?: number } = {}): IndexedSegment[] {
    this.mustRow(id);
    return this.d.db
      .prepare<SegmentRow>(
        'SELECT idx, start_ms, end_ms, text, speaker, node_id FROM meeting_segments WHERE meeting_id = ? AND idx >= ? AND end_ms >= ? AND start_ms <= ? ORDER BY idx',
      )
      .all(id, o.fromIdx ?? 0, o.fromMs ?? 0, o.toMs ?? Number.MAX_SAFE_INTEGER)
      .map((r) => ({ idx: r.idx, ...toSegment(r) }));
  }

  /** The stored transcript (optionally a time window). */
  transcript(id: string, o: { fromMs?: number; toMs?: number } = {}): Transcript {
    const r = this.mustRow(id);
    const segs = this.segments(id, o).map(({ idx: _idx, ...seg }) => seg);
    const last = this.d.db
      .prepare<{ end_ms: number | null }>('SELECT MAX(end_ms) AS end_ms FROM meeting_segments WHERE meeting_id = ?')
      .get(id);
    const duration =
      r.ended_at !== null
        ? r.ended_at - r.started_at
        : Math.max(last?.end_ms ?? 0, (r.last_audio_at ?? r.started_at) - r.started_at);
    return { text: segs.map((s) => s.text).join(' '), segments: segs, duration_ms: Math.max(0, duration) };
  }

  // -------------------------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------------------------

  /** `POST /meetings`: create the meeting and its thread. */
  create(input: MeetingCreate): Meeting {
    if (this.closed) throw new MeetingStateError('speech module is shut down', 'unavailable');
    if (!this.d.engine.available().stt) {
      throw new SpeechUnavailableError('speech-to-text model is not installed (run `ot models pull`)');
    }
    const openCount =
      this.d.db.prepare<{ n: number }>('SELECT COUNT(*) AS n FROM meetings WHERE ended_at IS NULL').get()?.n ?? 0;
    if (openCount >= this.o.maxOpenMeetings) {
      throw new MeetingStateError(`too many open meetings (limit ${this.o.maxOpenMeetings})`, 'too_many_meetings');
    }
    const now = this.d.clock.now();
    const title = input.title?.trim().slice(0, 200).trim() || null;
    const threadTitle = title ?? `Meeting ${this.formatStart(now)}`;
    const thread = this.d.agent.createThread({ kind: 'meeting', title: threadTitle });
    const id = this.newId();
    this.d.db
      .prepare(
        'INSERT INTO meetings(id, title, mode, thread_id, started_at, calendar_event_id, last_audio_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(id, title, input.mode, thread.id, now, input.calendar_event_id ?? null, null);
    this.d.agent.appendNode(thread.id, {
      role: 'event',
      kind: 'meeting',
      content: `${input.mode === 'online' ? 'Online' : 'In-person'} meeting started: ${threadTitle}`,
      data: { meeting_id: id },
      occurred_at: now,
    });
    this.armIdleTimer(id, now);
    this.d.log.info('meeting started', { meeting_id: id, mode: input.mode, thread_id: thread.id });
    this.emitUpdated(id);
    return toMeeting(this.mustRow(id));
  }

  /**
   * `POST /meetings/:id/audio?seq=`: store a chunk and process every chunk that is now in order.
   * Chunks a client never delivers are declared lost once a later chunk has waited `gapTimeoutMs`,
   * or when `seq` runs more than `maxOutOfOrder` ahead, so one lost upload cannot stall the meeting.
   */
  appendAudio(id: string, seq: number, bytes: Uint8Array, mime: string | null): Promise<MeetingAudioAck> {
    if (this.closed) return Promise.reject(new MeetingStateError('speech module is shut down', 'unavailable'));
    return this.locked(id, async () => {
      if (this.closed) throw new MeetingStateError('speech module is shut down', 'unavailable');
      const m = this.mustRow(id);
      if (m.ended_at !== null) throw new MeetingStateError(`meeting ${id} has ended`, 'meeting_ended');
      if (bytes.length > this.o.maxChunkBytes) throw new SpeechError('audio chunk too large', 'audio_too_long', 413);
      if (!Number.isSafeInteger(seq) || seq < 0) {
        throw new SpeechError('seq must be a non-negative integer', 'invalid_seq', 400);
      }
      if (seq < m.next_seq) {
        // A retried upload of a chunk already processed (or given up on); still drain any buffered
        // chunks ready at next_seq so an earlier transient failure on seq + 1 cannot leave them stranded.
        const waiting = this.d.db
          .prepare('SELECT 1 FROM meeting_chunks WHERE meeting_id = ? AND seq >= ? LIMIT 1')
          .get(id, m.next_seq);
        if (!waiting) return { seq };
        const r = await this.processReady(id, { triggerSeq: seq });
        return r.processed ? { seq, partial: r.transcript } : { seq };
      }
      const exists = this.d.db.prepare('SELECT 1 FROM meeting_chunks WHERE meeting_id = ? AND seq = ?').get(id, seq);
      if (!exists) {
        if (!bytes.length) throw new AudioDecodeError('empty audio chunk');
        const usage = this.d.db
          .prepare<{ n: number; total: number }>(
            'SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(data)), 0) AS total FROM meeting_chunks WHERE meeting_id = ?',
          )
          .get(id);
        if ((usage?.n ?? 0) >= this.o.maxMeetingChunks) {
          throw new AudioTooLongError(`meeting exceeds maximum of ${this.o.maxMeetingChunks} chunks`);
        }
        if ((usage?.total ?? 0) + bytes.length > this.o.maxMeetingBytes) {
          throw new AudioTooLongError(`meeting exceeds maximum size of ${this.o.maxMeetingBytes} bytes`);
        }
        const container = this.containerFor(m, bytes, mime);
        const now = this.d.clock.now();
        this.d.db
          .prepare('INSERT INTO meeting_chunks(meeting_id, seq, mime, data, received_at) VALUES (?, ?, ?, ?, ?)')
          .run(id, seq, mime ?? '', Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), now);
        this.d.db
          .prepare('UPDATE meetings SET last_audio_at = ?, container = COALESCE(container, ?) WHERE id = ?')
          .run(now, container, id);
        this.armIdleTimer(id, now);
      }
      // A stored chunk at or past next_seq is processed now: a retry after a transient failure
      // (which left next_seq on it) is processed again rather than acknowledged as a duplicate.
      const r = await this.processReady(id, { skipUntil: seq - this.o.maxOutOfOrder, triggerSeq: seq });
      return r.processed ? { seq, partial: r.transcript } : { seq };
    });
  }

  /** `POST /meetings/:id/end`: flush the audio, store the recording, start the notes run. Idempotent. */
  end(id: string): Promise<MeetingEndResponse> {
    if (this.closed) return Promise.reject(new MeetingStateError('speech module is shut down', 'unavailable'));
    return this.locked(id, async () => {
      if (this.closed) throw new MeetingStateError('speech module is shut down', 'unavailable');
      return this.endLocked(id);
    });
  }

  private async endLocked(id: string): Promise<MeetingEndResponse> {
    const m = this.mustRow(id);
    if (m.ended_at !== null) return { meeting: toMeeting(m), summary_run_id: m.summary_run_id };
    this.cancelIdleTimer(id);
    // Each step is guarded on its own: a broken chunk or a failing model must neither keep the
    // meeting open forever nor cost the speech still held in the decoder and VAD.
    let session: Session | null = null;
    if (m.container) {
      try {
        session = await this.sessionFor(m, { final: true });
      } catch (err) {
        this.warnEnd(id, 'rebuilding the session', err);
      }
    }
    if (session) {
      try {
        await this.processReady(id, { final: true });
      } catch (err) {
        this.warnEnd(id, 'processing the remaining chunks', err);
      }
      try {
        const tail = session.decoder.finish();
        if (tail.length) await this.consumePcm(session, tail);
      } catch (err) {
        this.warnEnd(id, 'flushing the decoder', err);
      }
      try {
        await this.transcribeSegments(session, await session.vad.flush());
      } catch (err) {
        this.warnEnd(id, 'flushing the VAD', err);
      }
    }
    const now = this.d.clock.now();
    this.publishTranscript(m, true);

    let attachmentId: string | null = null;
    if (session?.recorder && session.samples > 0 && session.spill) {
      try {
        const tail = session.recorder.finish();
        session.recorder = null;
        if (tail.length) this.writeSpill(session.spill, tail);
        attachmentId = await this.finalizeRecordingSpill(m, session.spill, now);
        session.spill = null;
      } catch (err) {
        this.d.log.warn('meeting recording could not be stored', { meeting_id: id, error: errorMessage(err) });
      }
    }
    const durationMs = session ? Math.round((session.samples * 1000) / SPEECH_SAMPLE_RATE) : 0;
    const segCount =
      this.d.db.prepare<{ n: number }>('SELECT COUNT(*) AS n FROM meeting_segments WHERE meeting_id = ?').get(id)?.n ??
      0;
    const needsSummary = segCount > 0 && m.thread_id !== null;
    this.d.db.transaction(() => {
      this.d.db
        .prepare('UPDATE meetings SET ended_at = ?, audio_attachment_id = ?, summary_status = ? WHERE id = ?')
        .run(now, attachmentId, needsSummary ? 'pending' : null, id);
      this.d.db.prepare('DELETE FROM meeting_chunks WHERE meeting_id = ?').run(id);
    })();
    this.dropSession(id);

    if (m.thread_id !== null) {
      this.d.agent.appendNode(m.thread_id, {
        role: 'event',
        kind: 'meeting',
        content: `Meeting ended after ${humanDuration(Math.max(durationMs, now - m.started_at))}${segCount ? '' : ' (no speech was transcribed)'}.`,
        data: { meeting_id: id },
        occurred_at: now,
        ...(attachmentId ? { attachment_ids: [attachmentId] } : {}),
      });
    }

    let runId: string | null = null;
    if (needsSummary) {
      try {
        runId = await this.startNotesRun(this.mustRow(id), durationMs || now - m.started_at);
      } catch (err) {
        // The summary job starts it instead.
        this.d.log.error('could not start the meeting notes run', { meeting_id: id, error: errorMessage(err) });
      }
      this.enqueueSummaryJob(id);
    }
    this.d.log.info('meeting ended', { meeting_id: id, segments: segCount, summary_run_id: runId });
    this.emitUpdated(id);
    return { meeting: toMeeting(this.mustRow(id)), summary_run_id: runId };
  }

  private warnEnd(id: string, step: string, err: unknown): void {
    this.d.log.warn('meeting audio could not be fully processed at end', {
      meeting_id: id,
      step,
      error: errorMessage(err),
    });
  }

  /** Start a notes run on the meeting thread and record it as the meeting's current one. */
  private async startNotesRun(m: MeetingRow, durationMs: number): Promise<string> {
    if (m.thread_id === null) throw new MeetingStateError('meeting has no thread');
    const runId = await this.d.agent.startRun(m.thread_id, 'worker', [
      { role: 'user', kind: 'message', content: summaryPrompt(m, durationMs) },
    ]);
    this.d.db
      .prepare('UPDATE meetings SET summary_run_id = ?, summary_runs = summary_runs + 1 WHERE id = ?')
      .run(runId, m.id);
    return runId;
  }

  private enqueueSummaryJob(id: string, o: { waits?: number; runAt?: number } = {}): void {
    const payload: MeetingSummaryJob = { meeting_id: id, ...(o.waits ? { waits: o.waits } : {}) };
    this.d.jobs.enqueue(MEETING_SUMMARY_JOB, payload, {
      dedupeKey: `${MEETING_SUMMARY_JOB}:${id}`,
      maxAttempts: 5,
      ...(o.runAt !== undefined ? { runAt: o.runAt } : {}),
    });
  }

  /**
   * The `speech.meeting_summary` job. It owns the notes run: a run that is preempted on slot3
   * (interrupted), lost to an engine restart (fence_lost), times out or fails is replaced, up to
   * `maxSummaryRuns`; only `ok` with text counts. Waiting (an approval, a long queue) re-enqueues a
   * fresh job instead of using up attempts. After the last failure the user is told in the
   * meeting thread and in Main.
   */
  async handleSummaryJob(
    payload: MeetingSummaryJob,
    ctx: Pick<JobCtx, 'signal'> & Partial<Pick<JobCtx, 'attempt' | 'maxAttempts'>>,
  ): Promise<MeetingSummaryResult> {
    return this.withSummaryLock(payload.meeting_id, async () => {
      const m = this.row(payload.meeting_id);
      if (!m) return { summary: false, status: 'skipped' };
      if (m.summary !== null) {
        this.announceNotes(m, m.summary);
        return { summary: true, status: 'done' };
      }
      if (m.summary_status !== 'pending' || m.thread_id === null || m.ended_at === null) {
        return { summary: false, status: 'skipped' };
      }
      try {
        return await this.summaryStep(m, payload, ctx.signal);
      } catch (err) {
        const last = ctx.attempt !== undefined && ctx.maxAttempts !== undefined && ctx.attempt >= ctx.maxAttempts;
        if (last && !ctx.signal.aborted) this.summaryFailed(m, `an error occurred (${errorMessage(err)})`);
        throw err;
      }
    });
  }

  private async summaryStep(
    m: MeetingRow,
    payload: MeetingSummaryJob,
    signal: AbortSignal,
  ): Promise<MeetingSummaryResult> {
    const duration = () => (m.ended_at ?? this.d.clock.now()) - m.started_at;
    const runId = m.summary_run_id ?? (await this.startNotesRun(m, duration()));
    let outcome: RunOutcome;
    try {
      outcome = await this.d.agent.waitRun(runId, { timeoutMs: this.o.summaryTimeoutMs, signal });
    } catch (err) {
      if (signal.aborted) throw err;
      if (isNotFoundError(err)) {
        // The run was deleted or never existed: replace immediately instead of waiting out retries.
        const runs = this.mustRow(m.id).summary_runs;
        if (runs < this.o.maxSummaryRuns) {
          this.d.log.warn('meeting notes run not found; starting another', {
            meeting_id: m.id,
            run_id: runId,
            runs,
          });
          await this.startNotesRun(m, duration());
          this.enqueueSummaryJob(m.id);
          return { summary: false, status: 'retrying' };
        }
        this.summaryFailed(m, `the notes run could not be found (${errorMessage(err)})`);
        return { summary: false, status: 'failed' };
      }
      // Still queued or running: check again in a fresh job (a retry would use up attempts).
      const waits = (payload.waits ?? 0) + 1;
      if (waits >= this.o.maxSummaryWaits) {
        this.summaryFailed(m, `the notes run did not finish (${errorMessage(err)})`);
        return { summary: false, status: 'failed' };
      }
      this.d.log.info('still waiting for the meeting notes run', { meeting_id: m.id, run_id: runId, waits });
      this.enqueueSummaryJob(m.id, { waits, runAt: this.d.clock.now() + SUMMARY_RECHECK_MS });
      return { summary: false, status: 'waiting' };
    }
    const status = outcome.run.status;
    if (status === 'interaction_required') {
      // Parked on an approval for as long as the user takes: no attempts are used up meanwhile.
      this.enqueueSummaryJob(m.id, { runAt: this.d.clock.now() + this.o.approvalRecheckMs });
      return { summary: false, status: 'waiting' };
    }
    const text = outcome.finalText?.trim();
    if (status === 'ok' && text) {
      const fresh = this.d.db.transaction(() => {
        this.d.db.prepare('UPDATE meetings SET summary = ? WHERE id = ? AND summary IS NULL').run(text, m.id);
        return this.row(m.id);
      })();
      if (fresh) this.announceNotes(fresh, fresh.summary ?? text);
      return { summary: true, status: 'done' };
    }
    // Preempted on slot3, lost to an engine restart, timed out, failed, or answered nothing.
    const runs = this.mustRow(m.id).summary_runs;
    if (runs < this.o.maxSummaryRuns) {
      this.d.log.warn('meeting notes run ended without notes; starting another', {
        meeting_id: m.id,
        run_id: runId,
        status,
        runs,
      });
      await this.startNotesRun(m, duration());
      this.enqueueSummaryJob(m.id);
      return { summary: false, status: 'retrying' };
    }
    this.summaryFailed(m, status === 'ok' ? 'the notes run produced no text' : `the notes run ended with "${status}"`);
    return { summary: false, status: 'failed' };
  }

  /** Post the stored notes to Main (once) and mark the summary done atomically. */
  private announceNotes(m: MeetingRow, text: string): void {
    this.d.db.transaction(() => {
      const cur = this.row(m.id);
      if (!cur) return;
      if (cur.main_node_id === null) {
        const nodeId = this.d.agent.appendNode(THREAD_IDS.main, {
          role: 'event',
          kind: 'meeting',
          content: `Notes from ${cur.title ? `"${cur.title}"` : 'your meeting'} (${this.formatStart(cur.started_at)}):\n\n${text}`,
          data: { meeting_id: cur.id },
          occurred_at: cur.ended_at ?? this.d.clock.now(),
        });
        this.d.db
          .prepare(
            "UPDATE meetings SET main_node_id = ?, summary_status = 'done' WHERE id = ? AND main_node_id IS NULL",
          )
          .run(nodeId, cur.id);
      } else if (cur.summary_status !== 'done') {
        this.d.db.prepare("UPDATE meetings SET summary_status = 'done' WHERE id = ?").run(cur.id);
      }
    })();
    this.emitUpdated(m.id);
  }

  /** Give up on the notes and tell the user, in the meeting thread and in Main. */
  private summaryFailed(m: MeetingRow, reason: string): void {
    const changed = this.d.db
      .prepare("UPDATE meetings SET summary_status = 'failed' WHERE id = ? AND summary_status = 'pending'")
      .run(m.id).changes;
    if (!changed) return;
    this.emitUpdated(m.id);
    this.d.log.warn('meeting notes could not be generated', { meeting_id: m.id, reason });
    const what = m.title ? `"${m.title}"` : 'your meeting';
    const content =
      `The notes for ${what} (${this.formatStart(m.started_at)}) could not be generated: ${reason}. ` +
      'The transcript is saved; ask me to summarize the meeting to try again.';
    const node = {
      role: 'event' as const,
      kind: 'meeting' as const,
      content,
      data: { meeting_id: m.id, summary_failed: true },
      occurred_at: this.d.clock.now(),
    };
    if (m.thread_id !== null) this.d.agent.appendNode(m.thread_id, node);
    this.d.agent.appendNode(THREAD_IDS.main, node);
  }

  /**
   * Startup recovery: remove partial recordings a crash left on disk, end meetings that have been
   * silent longer than `idleEndMs`, re-arm idle timers for the others, and re-enqueue the summary
   * job for ended meetings still waiting for notes (the job's dedupe key keeps this idempotent).
   */
  async sweep(): Promise<string[]> {
    this.removeStaleSpills();
    const open = this.d.db
      .prepare<MeetingRow>('SELECT * FROM meetings WHERE ended_at IS NULL ORDER BY started_at')
      .all();
    const ended: string[] = [];
    const now = this.d.clock.now();
    for (const m of open) {
      const lastActivity = m.last_audio_at ?? m.started_at;
      if (now - lastActivity >= this.o.idleEndMs) {
        try {
          await this.end(m.id);
          ended.push(m.id);
        } catch (err) {
          this.d.log.error('could not end idle meeting', { meeting_id: m.id, error: errorMessage(err) });
        }
      } else {
        this.armIdleTimer(m.id, lastActivity);
      }
    }
    const pending = this.d.db
      .prepare<{ id: string }>(
        "SELECT id FROM meetings WHERE summary_status = 'pending' AND ended_at IS NOT NULL ORDER BY ended_at",
      )
      .all();
    for (const { id } of pending) this.enqueueSummaryJob(id);
    return ended;
  }

  /** Release in-memory sessions and timers (meetings stay open and resume after a restart). */
  async close(): Promise<void> {
    this.closed = true;
    for (const cancel of this.idleTimers.values()) cancel();
    this.idleTimers.clear();
    while (this.locks.size > 0) {
      await Promise.allSettled([...this.locks.values()]);
    }
    for (const id of [...this.sessions.keys()]) this.dropSession(id);
  }

  // -------------------------------------------------------------------------------------------
  // Processing
  // -------------------------------------------------------------------------------------------

  private containerFor(m: MeetingRow, bytes: Uint8Array, mime: string | null): StreamContainer {
    if (m.container) {
      // Continuation chunks of a stream carry no magic bytes (and may be labelled loosely); only a
      // chunk that clearly starts a different format conflicts.
      const sniffed = sniffContainer(bytes);
      if (sniffed && sniffed !== m.container) {
        throw new UnsupportedAudioError(`chunk is ${sniffed} but this meeting's audio is ${m.container}`);
      }
      return m.container;
    }
    const detected = detectContainer(bytes, mime);
    if (detected === 'wav' || detected === 'ogg' || detected === 'webm') return detected;
    throw new UnsupportedAudioError(
      `meeting audio must be audio/webm (Opus), audio/ogg (Opus) or audio/wav${mime ? `, not ${mime}` : ''}`,
    );
  }

  /**
   * Process stored chunks from `next_seq` while they are contiguous. A gap is skipped (the missing
   * chunks are lost) when the meeting ends (`final`), when the chunk after it has waited
   * `gapTimeoutMs`, or for missing seqs below `skipUntil`; the decoder then resyncs.
   *
   * `next_seq` moves past a chunk only once it was consumed or failed deterministically (bad
   * audio). Any other failure (VAD, a model that cannot load, a crashed worker) leaves `next_seq`
   * on the chunk, drops the session so the next request rebuilds it, and throws a retryable 503;
   * with `final` it is logged and processing goes on.
   */
  private async processReady(
    id: string,
    o: { final?: boolean; skipUntil?: number; triggerSeq?: number } = {},
  ): Promise<{ transcript: Transcript; processed: number }> {
    const m = this.mustRow(id);
    const nextChunk = this.d.db.prepare<{ seq: number; received_at: number }>(
      'SELECT seq, received_at FROM meeting_chunks WHERE meeting_id = ? AND seq >= ? ORDER BY seq LIMIT 1',
    );
    const load = this.d.db.prepare<{ data: Buffer }>(
      'SELECT data FROM meeting_chunks WHERE meeting_id = ? AND seq = ?',
    );
    const setNext = this.d.db.prepare('UPDATE meetings SET next_seq = ? WHERE id = ?');
    const fresh: TranscriptSegment[] = [];
    let session: Session | null = null;
    let processed = 0;
    let triggerError: unknown = null;
    let expected = m.next_seq;
    const ensureSession = async (curSeq: number): Promise<Session | null> => {
      if (session) return session;
      try {
        return await this.sessionOrRetry(m, o.final);
      } catch (err) {
        if (!o.final && o.triggerSeq !== undefined && curSeq > o.triggerSeq) {
          this.d.log.warn('could not rebuild session for buffered meeting chunk; will retry later', {
            meeting_id: id,
            seq: curSeq,
            error: errorMessage(err),
          });
          return null;
        }
        throw err;
      }
    };
    for (;;) {
      const c = nextChunk.get(id, expected);
      if (!c) break;
      if (c.seq !== expected) {
        let to: number | null = null;
        if (o.final || this.d.clock.now() - c.received_at >= this.o.gapTimeoutMs) to = c.seq;
        else if (o.skipUntil !== undefined && expected < o.skipUntil) to = Math.min(c.seq, o.skipUntil);
        if (to === null) break; // wait for the missing chunk
        // Built before next_seq moves, so a replay sees the same stream position.
        const s = await ensureSession(expected);
        if (!s) break;
        session = s;
        this.d.log.warn('meeting audio chunks never arrived; skipping them', {
          meeting_id: id,
          from_seq: expected,
          to_seq: to - 1,
        });
        s.decoder.resync();
        expected = to;
        setNext.run(expected, id);
        continue;
      }
      const s = await ensureSession(c.seq);
      if (!s) break;
      session = s;
      try {
        fresh.push(...(await this.consumeChunk(s, new Uint8Array(load.get(id, c.seq)!.data))));
      } catch (err) {
        if (isAudioError(err)) {
          this.d.log.warn('meeting chunk could not be decoded; skipped', {
            meeting_id: id,
            seq: c.seq,
            error: err.message,
          });
          this.recoverDecoder(s, err);
          if (o.triggerSeq === undefined || c.seq === o.triggerSeq) {
            triggerError ??= err;
          }
        } else if (o.final) {
          this.warnEnd(id, `processing chunk ${c.seq}`, err);
        } else if (o.triggerSeq !== undefined && c.seq > o.triggerSeq) {
          // `triggerSeq` itself succeeded; leave `next_seq` on this later buffered chunk instead of failing `triggerSeq`.
          this.d.log.warn('buffered meeting chunk could not be processed; will retry later', {
            meeting_id: id,
            seq: c.seq,
            error: errorMessage(err),
          });
          this.dropSession(id);
          break;
        } else {
          this.d.log.warn('meeting chunk could not be processed; the upload can be retried', {
            meeting_id: id,
            seq: c.seq,
            error: errorMessage(err),
          });
          this.dropSession(id);
          this.publishTranscript(m, false);
          throw this.retryable(err);
        }
      }
      expected = c.seq + 1;
      setNext.run(expected, id);
      processed++;
    }
    this.publishTranscript(m, false);
    if (fresh.length && this.d.bus) {
      try {
        this.d.bus.emit('meeting.transcript', {
          meeting_id: m.id,
          thread_id: m.thread_id,
          seq: Math.max(0, expected - 1),
          segments: fresh,
          final: true,
        });
      } catch (err) {
        this.d.log.warn('meeting.transcript could not be emitted', { meeting_id: m.id, error: errorMessage(err) });
      }
    }
    if (triggerError && !o.final) throw triggerError;
    return {
      processed,
      transcript: {
        text: fresh.map((s) => s.text).join(' '),
        segments: fresh,
        duration_ms: session ? Math.round((session.samples * 1000) / SPEECH_SAMPLE_RATE) : 0,
      },
    };
  }

  private async sessionOrRetry(m: MeetingRow, final = false): Promise<Session> {
    try {
      return await this.sessionFor(m, { final });
    } catch (err) {
      throw final ? err : this.retryable(err);
    }
  }

  /** A failure that is not the audio's fault, as a 503 the client retries. */
  private retryable(err: unknown): SpeechError {
    if (err instanceof SpeechError && err.status === 503) return err;
    return new SpeechUnavailableError(`speech processing failed, retry the upload: ${errorMessage(err)}`);
  }

  /** After bad audio: resync past it, or start over for a stream the decoder cannot handle at all. */
  private recoverDecoder(session: Session, err: unknown): void {
    if (err instanceof UnsupportedAudioError) {
      session.decoder.close();
      session.decoder = createStreamDecoder(session.container);
    } else {
      session.decoder.resync();
    }
  }

  private async consumeChunk(session: Session, bytes: Uint8Array): Promise<TranscriptSegment[]> {
    const pcm = decodeBounded(session.decoder, bytes, this.o.maxChunkSeconds * SPEECH_SAMPLE_RATE, {
      boundary: true,
    });
    return this.consumePcm(session, pcm);
  }

  private async consumePcm(session: Session, pcm: Float32Array): Promise<TranscriptSegment[]> {
    if (!pcm.length) return [];
    session.samples += pcm.length;
    if (session.recorder) {
      session.recorder.push(pcm);
      const bytes = session.recorder.takeBytes();
      if (bytes.length && session.spill) this.writeSpill(session.spill, bytes);
    }
    const segs = await session.vad.accept(pcm);
    return this.transcribeSegments(session, segs);
  }

  private async transcribeSegments(
    session: Session,
    segs: { start: number; samples: Float32Array }[],
  ): Promise<TranscriptSegment[]> {
    const out: TranscriptSegment[] = [];
    let failure: unknown = null;
    for (const seg of segs) {
      // Transcribed before a restart: stored text ends inside the VAD segment it came from, so a
      // replayed segment starting before the last stored end was already transcribed.
      const startMs = (seg.start * 1000) / SPEECH_SAMPLE_RATE;
      if (startMs < session.replayUntilMs) continue;
      let result: { segments: TranscriptSegment[] } | null = null;
      for (let attempt = 0; attempt < 2 && !result; attempt++) {
        try {
          result = await this.d.transcriber.segment(seg.samples, seg.start);
        } catch (err) {
          // The model cannot be used at all: stop here so the chunk is processed again on retry
          // (segments stored so far are not repeated: a replay skips speech before the last one).
          if (err instanceof SpeechUnavailableError) throw err;
          failure = err;
        }
      }
      if (!result) {
        if (failure instanceof WorkerCrashedError) throw failure;
        this.d.log.error('meeting segment could not be transcribed', {
          meeting_id: session.meetingId,
          start_ms: Math.round((seg.start * 1000) / SPEECH_SAMPLE_RATE),
          error: errorMessage(failure),
        });
        continue;
      }
      const now = this.d.clock.now();
      const insert = this.d.db.prepare(
        'INSERT INTO meeting_segments(meeting_id, idx, start_ms, end_ms, text, speaker, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      for (const s of result.segments) {
        insert.run(session.meetingId, session.nextIdx++, s.start_ms, s.end_ms, s.text, s.speaker ?? null, now);
        out.push(s);
      }
    }
    return out;
  }

  /** Publish pending transcript segments as a context node in the meeting thread. */
  private publishTranscript(m: MeetingRow, force: boolean): void {
    if (m.thread_id === null) return;
    const pending = this.d.db
      .prepare<SegmentRow>(
        'SELECT idx, start_ms, end_ms, text, speaker, node_id FROM meeting_segments WHERE meeting_id = ? AND node_id IS NULL ORDER BY idx',
      )
      .all(m.id);
    if (!pending.length) return;
    const span = pending[pending.length - 1]!.end_ms - pending[0]!.start_ms;
    const chars = pending.reduce((n, s) => n + s.text.length, 0);
    if (!force && span < this.o.transcriptNodeSeconds * 1000 && chars < this.o.transcriptNodeChars) return;
    const segs = pending.map(toSegment);
    const nodeId = this.d.agent.appendNode(m.thread_id, {
      role: 'context',
      kind: 'context_item',
      content: `Meeting transcript ${clockTime(segs[0]!.start_ms)}–${clockTime(segs[segs.length - 1]!.end_ms)}:\n${formatTranscript(segs)}`,
      data: {
        purpose: 'meeting_transcript',
        meeting_id: m.id,
        from_ms: segs[0]!.start_ms,
        to_ms: segs[segs.length - 1]!.end_ms,
      },
      occurred_at: m.started_at + segs[0]!.start_ms,
    });
    this.d.db
      .prepare('UPDATE meeting_segments SET node_id = ? WHERE meeting_id = ? AND idx >= ? AND idx <= ?')
      .run(nodeId, m.id, pending[0]!.idx, pending[pending.length - 1]!.idx);
  }

  /**
   * The live session, rebuilt by replaying the processed chunks after a restart (or after a
   * transient failure dropped it). It is cached only once the replay succeeded: a half-replayed
   * session would shift every later timestamp. With `final`, replay failures that are not the
   * audio's fault are logged and the replay goes on (the meeting is ending).
   */
  private async sessionFor(m: MeetingRow, o: { final?: boolean } = {}): Promise<Session> {
    const existing = this.sessions.get(m.id);
    if (existing) return existing;
    const row = this.mustRow(m.id);
    const container = row.container;
    if (!container) throw new MeetingStateError('meeting has no audio yet');
    const stats = this.d.db
      .prepare<{ n: number; end_ms: number | null }>(
        'SELECT COUNT(*) AS n, MAX(end_ms) AS end_ms FROM meeting_segments WHERE meeting_id = ?',
      )
      .get(m.id);
    const wantRecording = this.o.keepRecording && !!this.d.blobsDir;
    const spill = wantRecording ? this.openRecordingSpill(m.id) : null;
    const session: Session = {
      meetingId: m.id,
      container,
      decoder: createStreamDecoder(container),
      vad: new VadStream(this.d.engine, this.d.log, this.o.vad, this.o.padMs),
      recorder: wantRecording
        ? new OggOpusEncoder({
            sampleRate: SPEECH_SAMPLE_RATE,
            bitrate: this.o.recordingBitrate,
            application: 'voip',
          })
        : null,
      spill,
      samples: 0,
      nextIdx: stats?.n ?? 0,
      replayUntilMs: stats?.end_ms ?? -1,
    };
    const next = row.next_seq;
    if (next > 0) {
      // Rebuild decoder, VAD and recording from the stored chunks one at a time via `.iterate()`,
      // resyncing at the same gaps; only speech after the last stored segment is transcribed again.
      this.d.log.info('resuming meeting session', { meeting_id: m.id, chunks: next });
      const iter = this.d.db
        .prepare<{ seq: number; data: Buffer }>(
          'SELECT seq, data FROM meeting_chunks WHERE meeting_id = ? AND seq < ? ORDER BY seq',
        )
        .iterate(m.id, next);
      try {
        let prev = -1;
        for (const c of iter) {
          if (c.seq !== prev + 1) session.decoder.resync();
          prev = c.seq;
          try {
            await this.consumeChunk(session, new Uint8Array(c.data));
          } catch (err) {
            if (isAudioError(err)) this.recoverDecoder(session, err);
            else if (o.final) this.warnEnd(m.id, `replaying chunk ${c.seq}`, err);
            else throw err;
          }
        }
        if (prev + 1 !== next) session.decoder.resync(); // chunks skipped as lost right before next_seq
      } catch (err) {
        this.closeSession(session);
        throw err;
      } finally {
        iter.return?.();
      }
    }
    this.sessions.set(m.id, session);
    return session;
  }

  private dropSession(id: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    this.closeSession(s);
  }

  private closeSession(s: Session): void {
    s.decoder.close();
    s.recorder?.close();
    if (s.spill) {
      this.cleanupSpill(s.spill);
      s.spill = null;
    }
    void s.vad.close().catch(() => undefined);
  }

  private openRecordingSpill(meetingId: string): RecordingSpill {
    const dir = join(this.d.blobsDir!, '.tmp');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `rec-${meetingId}-${process.pid}-${randomBytes(8).toString('hex')}.ogg.tmp`);
    const fd = openSync(path, 'wx');
    this.liveSpills.add(path);
    return { path, fd, hash: createHash('sha256'), bytes: 0 };
  }

  /**
   * A process that dies mid-meeting leaves its partial recording (meeting audio) in `.tmp`; the
   * resumed meeting records into a new file, so nothing ever removes the old one. Drop the
   * recording files whose writer is gone: a process that no longer runs, or this very pid (a
   * restarted container gets the same one) when this manager is not writing the file.
   */
  private removeStaleSpills(): void {
    if (!this.d.blobsDir) return;
    const dir = join(this.d.blobsDir, '.tmp');
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return; // no recording was ever started
    }
    for (const name of names) {
      const pid = Number(/^rec-.+-(\d+)-[0-9a-f]+\.ogg\.tmp$/.exec(name)?.[1]);
      if (!Number.isInteger(pid)) continue;
      const path = join(dir, name);
      if (pid === process.pid ? this.liveSpills.has(path) : processRuns(pid)) continue;
      try {
        unlinkSync(path);
        this.d.log.info('removed a partial meeting recording left by an earlier run', { file: name });
      } catch {
        // already gone
      }
    }
  }

  private writeSpill(spill: RecordingSpill, buf: Buffer): void {
    if (!buf.length || spill.fd === null) return;
    let off = 0;
    while (off < buf.length) {
      off += writeSync(spill.fd, buf, off, buf.length - off);
    }
    spill.hash.update(buf);
    spill.bytes += buf.length;
  }

  private cleanupSpill(spill: RecordingSpill): void {
    if (spill.fd !== null) {
      try {
        closeSync(spill.fd);
      } catch {
        // already closed
      }
      spill.fd = null;
    }
    this.liveSpills.delete(spill.path);
    try {
      unlinkSync(spill.path);
    } catch {
      // already moved or removed
    }
  }

  /** Atomically move the spilled recording into the blob store and register it as an attachment. */
  private async finalizeRecordingSpill(m: MeetingRow, spill: RecordingSpill, now: number): Promise<string | null> {
    if (spill.fd !== null) {
      closeSync(spill.fd);
      spill.fd = null;
    }
    if (!spill.bytes || (!this.d.blobsDir && !this.d.attachments)) {
      this.cleanupSpill(spill);
      return null;
    }
    if (this.d.attachments) {
      try {
        const meta = await this.d.attachments.putFile(spill.path, {
          move: true,
          mime: 'audio/ogg',
          filename: `meeting-${m.id}.ogg`,
          ...(m.title ? { caption: m.title } : {}),
        });
        return meta.id;
      } finally {
        this.cleanupSpill(spill);
      }
    }
    if (!this.d.blobsDir) {
      this.cleanupSpill(spill);
      return null;
    }
    const sha = spill.hash.digest('hex');
    const dest = join(this.d.blobsDir, sha.slice(0, 2), sha.slice(2, 4), sha);
    try {
      mkdirSync(dirname(dest), { recursive: true });
      renameSync(spill.path, dest);
    } catch (err) {
      this.cleanupSpill(spill);
      throw err;
    }
    this.liveSpills.delete(spill.path);
    this.d.db
      .prepare(
        'INSERT OR IGNORE INTO attachments(id, mime, bytes, filename, caption, thumb_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(sha, 'audio/ogg', spill.bytes, `meeting-${m.id}.ogg`, m.title, null, now);
    return sha;
  }

  // -------------------------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------------------------

  /** `meeting.updated` with the meeting's current state (persisted; clients replay it). */
  private emitUpdated(id: string): void {
    const r = this.row(id);
    if (!r || !this.d.bus) return;
    try {
      this.d.bus.emit('meeting.updated', { meeting: toMeeting(r) });
    } catch (err) {
      this.d.log.warn('meeting.updated could not be emitted', { meeting_id: id, error: errorMessage(err) });
    }
  }

  /** Serialise all work on one meeting. */
  private locked<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.locks.set(id, tail);
    void tail.then(() => {
      if (this.locks.get(id) === tail) this.locks.delete(id);
    });
    return run;
  }

  /** Serialise summary jobs per meeting so concurrent job workers never race on stale MeetingRows. */
  private withSummaryLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.summaryLocks.get(id) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.summaryLocks.set(id, tail);
    void tail.then(() => {
      if (this.summaryLocks.get(id) === tail) this.summaryLocks.delete(id);
    });
    return run;
  }

  private armIdleTimer(id: string, lastActivity: number): void {
    if (this.closed) return;
    this.cancelIdleTimer(id);
    const delay = Math.max(0, lastActivity + this.o.idleEndMs - this.d.clock.now());
    const cancel = this.d.clock.setTimeout(() => {
      this.idleTimers.delete(id);
      this.d.log.info('ending idle meeting', { meeting_id: id });
      this.end(id).catch((err: unknown) =>
        this.d.log.error('could not end idle meeting', { meeting_id: id, error: errorMessage(err) }),
      );
    }, delay);
    this.idleTimers.set(id, cancel);
  }

  private cancelIdleTimer(id: string): void {
    this.idleTimers.get(id)?.();
    this.idleTimers.delete(id);
  }

  private formatStart(ts: number): string {
    let timeZone = 'UTC';
    let locale = 'en-US';
    try {
      timeZone = this.d.settings.get('timezone') || 'UTC';
      locale = this.d.settings.get('locale') || 'en-US';
    } catch {
      // defaults
    }
    const opts: Intl.DateTimeFormatOptions = {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone,
    };
    try {
      return new Intl.DateTimeFormat(locale, opts).format(ts);
    } catch {
      return new Intl.DateTimeFormat('en-US', { ...opts, timeZone: 'UTC' }).format(ts);
    }
  }
}
