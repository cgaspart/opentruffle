import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { newId as defaultNewId, RetryAfterError } from '@opentruffle/kernel';
import {
  type AgentApi,
  type Clock,
  type JobCtx,
  type JobQueue,
  type Logger,
  type Meeting,
  type MeetingAudioAck,
  type MeetingCreate,
  type MeetingEndResponse,
  type MeetingMode,
  type SettingsRepo,
  type SqlDb,
  THREAD_IDS,
  type Transcript,
  type TranscriptSegment,
} from '@opentruffle/shared';
import {
  type AudioStreamDecoder,
  createStreamDecoder,
  detectContainer,
  type StreamContainer,
  sniffContainer,
} from './audio/decode.js';
import {
  AudioDecodeError,
  MeetingNotFoundError,
  MeetingStateError,
  SpeechError,
  SpeechUnavailableError,
  UnsupportedAudioError,
} from './audio/errors.js';
import { OggOpusEncoder } from './audio/opus.js';
import type { SpeechEngine } from './engine.js';
import { type SherpaVadParams, SPEECH_SAMPLE_RATE } from './models.js';
import type { Transcriber } from './stt.js';
import { VadStream } from './vad.js';

/** Job that waits for a meeting's summary run and stores the notes (payload MeetingSummaryJob). */
export const MEETING_SUMMARY_JOB = 'speech.meeting_summary';
export interface MeetingSummaryJob {
  meeting_id: string;
  run_id: string;
}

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
  /** VAD parameters for meetings. */
  vad?: Partial<SherpaVadParams>;
  /** Audio kept around each VAD segment (default 200 ms). */
  padMs?: number;
  /** Store the recording as an Ogg Opus attachment when the meeting ends (needs blobsDir; default true). */
  keepRecording?: boolean;
  /** Opus bitrate of stored recordings (default 24 kbps). */
  recordingBitrate?: number;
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

/** The instruction that starts the notes run once the meeting ends (the transcript is in the thread above). */
export function summaryPrompt(m: { title: string | null; mode: MeetingMode }, durationMs: number): string {
  const where = m.mode === 'online' ? 'online meeting' : 'in-person meeting';
  return [
    `The ${where}${m.title ? ` "${m.title}"` : ''} has ended (${humanDuration(durationMs)}). Its transcript is above.`,
    'Write the meeting notes in markdown, using only what was said:',
    '- **Summary**: two or three sentences.',
    '- **Key points**',
    '- **Decisions**',
    '- **Action items**: owner and due date when stated.',
    '- **Open questions**',
    'Leave out empty sections. Speech recognition can mishear names and numbers; flag anything that looks garbled instead of guessing.',
  ].join('\n');
}

/** Live state of one meeting being recorded. */
interface Session {
  meetingId: string;
  container: StreamContainer;
  decoder: AudioStreamDecoder;
  vad: VadStream;
  recorder: OggOpusEncoder | null;
  recording: Buffer[];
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
  private readonly idleTimers = new Map<string, () => void>();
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
      vad: o.vad ?? {},
      padMs: o.padMs ?? 200,
      keepRecording: o.keepRecording ?? true,
      recordingBitrate: o.recordingBitrate ?? 24_000,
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

  /** The stored transcript (optionally a time window). */
  transcript(id: string, o: { fromMs?: number; toMs?: number } = {}): Transcript {
    const r = this.mustRow(id);
    const segs = this.d.db
      .prepare<SegmentRow>(
        'SELECT idx, start_ms, end_ms, text, speaker, node_id FROM meeting_segments WHERE meeting_id = ? AND end_ms >= ? AND start_ms <= ? ORDER BY idx',
      )
      .all(id, o.fromMs ?? 0, o.toMs ?? Number.MAX_SAFE_INTEGER)
      .map(toSegment);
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
    const now = this.d.clock.now();
    const title = input.title?.trim() || null;
    const threadTitle = (title ?? `Meeting ${this.formatStart(now)}`).slice(0, 200);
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
    return toMeeting(this.mustRow(id));
  }

  /** `POST /meetings/:id/audio?seq=`: store a chunk and process every chunk that is now in order. */
  appendAudio(id: string, seq: number, bytes: Uint8Array, mime: string | null): Promise<MeetingAudioAck> {
    return this.locked(id, async () => {
      const m = this.mustRow(id);
      if (m.ended_at !== null) throw new MeetingStateError(`meeting ${id} has ended`, 'meeting_ended');
      if (bytes.length > this.o.maxChunkBytes) throw new SpeechError('audio chunk too large', 'audio_too_long', 413);
      if (!Number.isInteger(seq) || seq < 0)
        throw new SpeechError('seq must be a non-negative integer', 'invalid_seq', 400);
      const exists = this.d.db.prepare('SELECT 1 FROM meeting_chunks WHERE meeting_id = ? AND seq = ?').get(id, seq);
      if (seq < m.next_seq || exists) return { seq }; // a retried upload: already have it
      if (seq - m.next_seq > this.o.maxOutOfOrder) {
        throw new MeetingStateError(
          `chunk ${seq} is too far ahead of the next expected chunk ${m.next_seq}`,
          'seq_gap',
        );
      }
      if (!bytes.length) throw new AudioDecodeError('empty audio chunk');
      const container = this.containerFor(m, bytes, mime);
      const now = this.d.clock.now();
      this.d.db
        .prepare('INSERT INTO meeting_chunks(meeting_id, seq, mime, data, received_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, seq, mime ?? '', Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), now);
      this.d.db
        .prepare('UPDATE meetings SET last_audio_at = ?, container = COALESCE(container, ?) WHERE id = ?')
        .run(now, container, id);
      this.armIdleTimer(id, now);
      if (seq !== m.next_seq) return { seq }; // buffered until the gap fills
      const fresh = await this.processReady(id);
      return { seq, partial: fresh };
    });
  }

  /** `POST /meetings/:id/end`: flush the audio, store the recording, start the notes run. Idempotent. */
  end(id: string): Promise<MeetingEndResponse> {
    return this.locked(id, () => this.endLocked(id));
  }

  private async endLocked(id: string): Promise<MeetingEndResponse> {
    const m = this.mustRow(id);
    if (m.ended_at !== null) return { meeting: toMeeting(m), summary_run_id: m.summary_run_id };
    this.cancelIdleTimer(id);
    let session: Session | null = null;
    try {
      if (m.container) {
        session = await this.sessionFor(m);
        await this.processReady(id, { includeGaps: true });
        const tail = session.decoder.finish();
        if (tail.length) await this.consumePcm(session, tail);
        const last = await session.vad.flush();
        await this.transcribeSegments(session, last);
      }
    } catch (err) {
      // A broken stream must not keep the meeting open forever: end it with what was transcribed.
      this.d.log.warn('meeting audio could not be fully processed at end', {
        meeting_id: id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    const now = this.d.clock.now();
    this.publishTranscript(m, true);

    let attachmentId: string | null = null;
    if (session?.recorder && session.samples > 0) {
      try {
        session.recording.push(session.recorder.finish());
        session.recorder = null;
        attachmentId = this.storeRecording(m, Buffer.concat(session.recording), now);
      } catch (err) {
        this.d.log.warn('meeting recording could not be stored', {
          meeting_id: id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    const durationMs = session ? Math.round((session.samples * 1000) / SPEECH_SAMPLE_RATE) : 0;
    this.d.db
      .prepare('UPDATE meetings SET ended_at = ?, audio_attachment_id = ? WHERE id = ?')
      .run(now, attachmentId, id);
    this.d.db.prepare('DELETE FROM meeting_chunks WHERE meeting_id = ?').run(id);
    this.dropSession(id);

    const segCount =
      this.d.db.prepare<{ n: number }>('SELECT COUNT(*) AS n FROM meeting_segments WHERE meeting_id = ?').get(id)?.n ??
      0;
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
    if (segCount > 0 && m.thread_id !== null) {
      try {
        runId = await this.d.agent.startRun(m.thread_id, 'worker', [
          { role: 'user', kind: 'message', content: summaryPrompt(m, durationMs || now - m.started_at) },
        ]);
        this.d.db.prepare('UPDATE meetings SET summary_run_id = ? WHERE id = ?').run(runId, id);
        this.d.jobs.enqueue(MEETING_SUMMARY_JOB, { meeting_id: id, run_id: runId } satisfies MeetingSummaryJob, {
          dedupeKey: `${MEETING_SUMMARY_JOB}:${id}`,
          maxAttempts: 12,
        });
      } catch (err) {
        this.d.log.error('could not start the meeting notes run', {
          meeting_id: id,
          error: err instanceof Error ? err.message : String(err),
        });
        runId = null;
      }
    }
    this.d.log.info('meeting ended', { meeting_id: id, segments: segCount, summary_run_id: runId });
    return { meeting: toMeeting(this.mustRow(id)), summary_run_id: runId };
  }

  /** The `speech.meeting_summary` job: wait for the notes run, store the summary, announce it in Main. */
  async handleSummaryJob(payload: MeetingSummaryJob, ctx: Pick<JobCtx, 'signal'>): Promise<{ summary: boolean }> {
    const m = this.row(payload.meeting_id);
    if (!m || m.summary) return { summary: !!m?.summary };
    const outcome = await this.d.agent.waitRun(payload.run_id, {
      timeoutMs: this.o.summaryTimeoutMs,
      signal: ctx.signal,
    });
    if (outcome.run.status === 'interaction_required') {
      throw new RetryAfterError('meeting notes run is waiting for an approval', 10 * 60_000);
    }
    const text = outcome.finalText?.trim();
    if (outcome.run.status !== 'ok' || !text) {
      this.d.log.warn('meeting notes run produced no summary', {
        meeting_id: m.id,
        run_id: payload.run_id,
        status: outcome.run.status,
      });
      return { summary: false };
    }
    this.d.db.prepare('UPDATE meetings SET summary = ? WHERE id = ?').run(text, m.id);
    if (m.main_node_id === null) {
      const title = m.title ?? 'Meeting';
      const nodeId = this.d.agent.appendNode(THREAD_IDS.main, {
        role: 'event',
        kind: 'meeting',
        content: `Notes from ${m.title ? `"${title}"` : 'your meeting'} (${this.formatStart(m.started_at)}):\n\n${text}`,
        data: { meeting_id: m.id },
        occurred_at: m.ended_at ?? this.d.clock.now(),
      });
      this.d.db.prepare('UPDATE meetings SET main_node_id = ? WHERE id = ?').run(nodeId, m.id);
    }
    return { summary: true };
  }

  /**
   * End meetings that have been silent longer than `idleEndMs` and re-arm idle timers for the
   * others (called at startup; recovers state lost in a restart).
   */
  async sweep(): Promise<string[]> {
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
          this.d.log.error('could not end idle meeting', {
            meeting_id: m.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      } else {
        this.armIdleTimer(m.id, lastActivity);
      }
    }
    return ended;
  }

  /** Release in-memory sessions and timers (meetings stay open and resume after a restart). */
  async close(): Promise<void> {
    this.closed = true;
    for (const cancel of this.idleTimers.values()) cancel();
    this.idleTimers.clear();
    await Promise.allSettled([...this.locks.values()]);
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
   * Process stored chunks from `next_seq` while they are contiguous (or, at the end, every stored
   * chunk regardless of gaps). Returns the segments transcribed meanwhile as a partial transcript.
   */
  private async processReady(id: string, o: { includeGaps?: boolean } = {}): Promise<Transcript> {
    const m = this.mustRow(id);
    const session = await this.sessionFor(m);
    const fresh: TranscriptSegment[] = [];
    let firstError: unknown = null;
    const seqs = this.d.db
      .prepare<{ seq: number }>('SELECT seq FROM meeting_chunks WHERE meeting_id = ? AND seq >= ? ORDER BY seq')
      .all(id, m.next_seq)
      .map((r) => r.seq);
    const load = this.d.db.prepare<{ seq: number; data: Buffer }>(
      'SELECT seq, data FROM meeting_chunks WHERE meeting_id = ? AND seq = ?',
    );
    const chunks = (function* () {
      for (const seq of seqs) yield load.get(id, seq)!;
    })();
    let expected = m.next_seq;
    for (const c of chunks) {
      if (c.seq !== expected && !o.includeGaps) break;
      expected = c.seq + 1;
      this.d.db.prepare('UPDATE meetings SET next_seq = ? WHERE id = ?').run(expected, id);
      try {
        fresh.push(...(await this.consumeChunk(session, new Uint8Array(c.data))));
      } catch (err) {
        if (err instanceof AudioDecodeError || err instanceof UnsupportedAudioError) {
          // Skip the bad chunk and start a fresh decoder: a client that restarts its recorder after
          // this error (sending a new stream header) continues the meeting seamlessly.
          this.d.log.warn('meeting chunk could not be decoded; skipped', {
            meeting_id: id,
            seq: c.seq,
            error: err.message,
          });
          session.decoder.close();
          session.decoder = createStreamDecoder(session.container);
          firstError ??= err;
        } else {
          firstError ??= err;
        }
      }
    }
    this.publishTranscript(m, false);
    if (firstError) throw firstError;
    return {
      text: fresh.map((s) => s.text).join(' '),
      segments: fresh,
      duration_ms: Math.round((session.samples * 1000) / SPEECH_SAMPLE_RATE),
    };
  }

  private async consumeChunk(session: Session, bytes: Uint8Array): Promise<TranscriptSegment[]> {
    const pcm = session.decoder.push(bytes);
    return this.consumePcm(session, pcm);
  }

  private async consumePcm(session: Session, pcm: Float32Array): Promise<TranscriptSegment[]> {
    if (!pcm.length) return [];
    session.samples += pcm.length;
    if (session.recorder) {
      session.recorder.push(pcm);
      const bytes = session.recorder.takeBytes();
      if (bytes.length) session.recording.push(bytes);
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
          failure = err;
          if (err instanceof SpeechUnavailableError) break;
        }
      }
      if (!result) {
        this.d.log.error('meeting segment could not be transcribed', {
          meeting_id: session.meetingId,
          start_ms: Math.round((seg.start * 1000) / SPEECH_SAMPLE_RATE),
          error: failure instanceof Error ? failure.message : String(failure),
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
    if (failure instanceof SpeechUnavailableError && !out.length) throw failure;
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

  /** The live session, rebuilt by replaying the processed chunks after a restart. */
  private async sessionFor(m: MeetingRow): Promise<Session> {
    const existing = this.sessions.get(m.id);
    if (existing) return existing;
    const container = this.mustRow(m.id).container;
    if (!container) throw new MeetingStateError('meeting has no audio yet');
    const stats = this.d.db
      .prepare<{ n: number; end_ms: number | null }>(
        'SELECT COUNT(*) AS n, MAX(end_ms) AS end_ms FROM meeting_segments WHERE meeting_id = ?',
      )
      .get(m.id);
    const session: Session = {
      meetingId: m.id,
      container,
      decoder: createStreamDecoder(container),
      vad: new VadStream(this.d.engine, this.d.log, this.o.vad, this.o.padMs),
      recorder:
        this.o.keepRecording && this.d.blobsDir
          ? new OggOpusEncoder({
              sampleRate: SPEECH_SAMPLE_RATE,
              bitrate: this.o.recordingBitrate,
              application: 'voip',
            })
          : null,
      recording: [],
      samples: 0,
      nextIdx: stats?.n ?? 0,
      replayUntilMs: stats?.end_ms ?? -1,
    };
    this.sessions.set(m.id, session);
    const next = this.mustRow(m.id).next_seq;
    if (next > 0) {
      // Restart recovery: rebuild decoder, VAD and recording from the stored chunks; only speech
      // after the last stored segment is transcribed again.
      this.d.log.info('resuming meeting session', { meeting_id: m.id, chunks: next });
      const chunks = this.d.db
        .prepare<{ seq: number; data: Buffer }>(
          'SELECT seq, data FROM meeting_chunks WHERE meeting_id = ? AND seq < ? ORDER BY seq',
        )
        .all(m.id, next);
      for (const c of chunks) {
        try {
          await this.consumeChunk(session, new Uint8Array(c.data));
        } catch (err) {
          if (err instanceof AudioDecodeError || err instanceof UnsupportedAudioError) {
            session.decoder.close();
            session.decoder = createStreamDecoder(container);
          } else {
            throw err;
          }
        }
      }
    }
    return session;
  }

  private dropSession(id: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    s.decoder.close();
    s.recorder?.close();
    void s.vad.close().catch(() => undefined);
  }

  /** Write the recording to the blob store and register it as an attachment; returns its sha256. */
  private storeRecording(m: MeetingRow, bytes: Buffer, now: number): string | null {
    if (!this.d.blobsDir || !bytes.length) return null;
    const sha = createHash('sha256').update(bytes).digest('hex');
    const path = join(this.d.blobsDir, sha.slice(0, 2), sha.slice(2, 4), sha);
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, bytes);
    renameSync(tmp, path);
    this.d.db
      .prepare(
        'INSERT OR IGNORE INTO attachments(id, mime, bytes, filename, caption, thumb_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(sha, 'audio/ogg', bytes.length, `meeting-${m.id}.ogg`, m.title, null, now);
    return sha;
  }

  // -------------------------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------------------------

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

  private armIdleTimer(id: string, lastActivity: number): void {
    if (this.closed) return;
    this.cancelIdleTimer(id);
    const delay = Math.max(0, lastActivity + this.o.idleEndMs - this.d.clock.now());
    const cancel = this.d.clock.setTimeout(() => {
      this.idleTimers.delete(id);
      this.d.log.info('ending idle meeting', { meeting_id: id });
      this.end(id).catch((err: unknown) =>
        this.d.log.error('could not end idle meeting', {
          meeting_id: id,
          error: err instanceof Error ? err.message : String(err),
        }),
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
