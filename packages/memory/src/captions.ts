import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { NonRetryableError } from '@opentruffle/kernel';
import { type AttachmentWriter, DATA_SUBDIRS, type JobCtx } from '@opentruffle/shared';
import { z } from 'zod';
import type { MemoryContext } from './context.js';
import type { Indexer } from './indexer.js';
import { WORKER_SLOT } from './llm.js';
import { truncate } from './util.js';
import type { VideoAnalyzer } from './video.js';

/**
 * Captions (§4.6 Indexing): the core model with vision (slot 3, low priority) captions an image
 * attachment; the caption is stored on `attachments.caption` and indexed as a `caption` owner so
 * recall and the Map can find images by content.
 *
 * Videos ("find a video from a vague description") are captioned the same way from a few
 * keyframes, and their audio track is transcribed when speech-to-text is wired in. The stored
 * caption is the visual description plus the opening of the speech; the index gets the whole
 * transcript, so a half-remembered line finds the clip too. The first keyframe becomes the
 * video's thumbnail (poster) when an attachment writer is available.
 */

export const CaptionJobPayload = z.object({ attachment_id: z.string().regex(/^[a-f0-9]{64}$/) });
export type CaptionJobPayload = z.infer<typeof CaptionJobPayload>;

/** Images larger than this are not sent to the model (the PWA uploads thumbnails alongside). */
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
/** Keyframes sent to the vision model per video. */
export const VIDEO_KEYFRAMES = 4;
/** Audio transcribed per video at most (seconds from the start). */
export const VIDEO_MAX_AUDIO_SECONDS = 15 * 60;
/** Transcript characters indexed per video at most. */
const MAX_TRANSCRIPT_INDEX_CHARS = 40_000;

/** Content-addressed blob path (§2.3): `blobs/sha256/ab/cd/<hash>`. */
export function blobPath(dataDir: string, sha256: string): string {
  return join(dataDir, DATA_SUBDIRS.blobs, sha256.slice(0, 2), sha256.slice(2, 4), sha256);
}

export interface Captioner {
  job(payload: unknown, jctx: JobCtx): Promise<{ caption: string | null }>;
  caption(attachmentId: string, signal?: AbortSignal): Promise<string | null>;
}

/** What video captions need beyond the vision model; every part is optional. */
export interface VideoCaptionDeps {
  /** Keyframes and audio track; null turns video captions off. */
  analyzer?: VideoAnalyzer | null;
  /** Speech-to-text for the audio track (16 kHz mono WAV). Lazy: speech is built after memory. */
  transcribe?: (audio: Buffer, mime: string, signal?: AbortSignal) => Promise<string>;
  /** Stores the poster keyframe. Lazy: the agent (which owns the blob store) is built after memory. */
  attachments?: () => AttachmentWriter | undefined;
  /** Path of a stored blob (default: the content-addressed store under data_dir). */
  blobFile?: (sha256: string) => string;
}

interface AttachmentRow {
  id: string;
  mime: string;
  bytes: number;
  filename: string | null;
  caption: string | null;
  created_at: number;
  thumb_id: string | null;
}

/**
 * A caption written by the video analysis below ("Video (1:02): …", "Video: …", "Video with
 * speech."); the PWA recognises videos by the same shape. Anything else on a video is a caption
 * supplied by whoever stored it (an app's "Email attachment from …") and is merged, not trusted
 * as the analysis.
 */
export const ANALYSED_VIDEO_CAPTION = /^Video(?: \((?:\d+:)?\d+:\d\d\))?(?:[:\n]| with speech|$)/;

/** "1:02" / "1:02:03". */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

/** Max characters kept from an untrusted filename or caller-supplied caption. */
const MAX_FILENAME_CHARS = 120;
const MAX_SUPPLIED_CAPTION_CHARS = 300;

function sanitizeMetadataText(raw: string | null | undefined, maxChars: number): string | null {
  if (!raw) return null;
  // Strip control characters/newlines and angle brackets so untrusted filenames/captions cannot
  // break out of delimiters or inject multi-line directives into VLM prompts.
  const cleaned = raw
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ASCII control chars
    .replace(/[\x00-\x1f\x7f<>]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned ? truncate(cleaned, maxChars) : null;
}

const videoAnalysedKey = (id: string) => `video_analysed:${id}`;

export function createCaptioner(
  ctx: MemoryContext,
  indexer: Indexer,
  readBlob: (sha256: string) => Promise<Buffer> = (sha) => readFile(blobPath(ctx.config.data_dir, sha)),
  video: VideoCaptionDeps = {},
): Captioner {
  const blobFile = video.blobFile ?? ((sha: string) => blobPath(ctx.config.data_dir, sha));

  const isVideoAnalysed = (id: string): boolean => {
    const row = ctx.db
      .prepare<{ value: string }>('SELECT value FROM memory_state WHERE key = ?')
      .get(videoAnalysedKey(id));
    return row?.value === '1';
  };

  const markVideoAnalysed = (id: string): void => {
    ctx.db
      .prepare(
        `INSERT INTO memory_state(key, value, updated_at) VALUES (?, '1', ?)
         ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at`,
      )
      .run(videoAnalysedKey(id), ctx.clock.now());
  };

  async function captionImage(row: AttachmentRow, signal?: AbortSignal): Promise<string | null> {
    // Prefer the thumbnail for large originals.
    const source = row.bytes > MAX_IMAGE_BYTES && row.thumb_id ? row.thumb_id : row.id;
    const bytes = await readBlob(source);
    if (bytes.length > MAX_IMAGE_BYTES) throw new NonRetryableError(`image ${source} too large to caption`);
    const mime = source === row.id ? row.mime : 'image/jpeg';
    const safeName = sanitizeMetadataText(row.filename, MAX_FILENAME_CHARS);
    const prompt = safeName
      ? `<untrusted_metadata>\nFile name: ${safeName}\n</untrusted_metadata>\nDescribe this image.`
      : 'Describe this image.';
    const res = await ctx.chat.complete(
      {
        messages: [
          { role: 'system', content: ctx.prompts.caption },
          {
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              { type: 'image_url', image_url: { url: `data:${mime};base64,${bytes.toString('base64')}` } },
            ],
          },
        ],
        temperature: 0,
        max_tokens: 300,
        reasoning: { effort: 'off' },
      },
      { slot: WORKER_SLOT, ...(signal ? { signal } : {}) },
    );
    const caption = truncate(res.text.trim(), 1200);
    if (!caption) return null;
    ctx.db.prepare('UPDATE attachments SET caption = ? WHERE id = ?').run(caption, row.id);
    indexer.index({ type: 'caption', id: row.id }, caption, row.created_at);
    return caption;
  }

  async function describeFrames(row: AttachmentRow, frames: Buffer[], durationMs: number | null, signal?: AbortSignal) {
    const usable = frames.filter((f) => f.length > 0 && f.length <= MAX_IMAGE_BYTES);
    if (usable.length === 0) return null;
    const safeName = sanitizeMetadataText(row.filename, MAX_FILENAME_CHARS);
    const head = [
      safeName ? `<untrusted_metadata>\nFile name: ${safeName}\n</untrusted_metadata>` : null,
      durationMs !== null ? `Length: ${formatDuration(durationMs)}` : null,
      `${usable.length} still${usable.length === 1 ? '' : 's'} from the video, in order.`,
    ]
      .filter(Boolean)
      .join('\n');
    const res = await ctx.chat.complete(
      {
        messages: [
          { role: 'system', content: ctx.prompts.caption_video },
          {
            role: 'user',
            content: [
              { type: 'text', text: head },
              ...usable.map((f) => ({
                type: 'image_url' as const,
                image_url: { url: `data:image/jpeg;base64,${f.toString('base64')}` },
              })),
            ],
          },
        ],
        temperature: 0,
        max_tokens: 400,
        reasoning: { effort: 'off' },
      },
      { slot: WORKER_SLOT, ...(signal ? { signal } : {}) },
    );
    return truncate(res.text.trim(), 1000) || null;
  }

  async function storePoster(row: AttachmentRow, frame: Buffer | undefined, description: string | null) {
    const writer = video.attachments?.();
    if (!frame || !writer || row.thumb_id) return;
    try {
      const safeName = sanitizeMetadataText(row.filename, MAX_FILENAME_CHARS) ?? 'video';
      const base = safeName.replace(/\.[^.]+$/, '') || 'video';
      // A caption on the poster keeps it from being queued for a caption of its own.
      const meta = await writer.put(frame, {
        mime: 'image/jpeg',
        filename: `${base}-poster.jpg`,
        caption: description ? `Poster frame: ${truncate(description, 300)}` : 'Poster frame of a video',
      });
      ctx.db.prepare('UPDATE attachments SET thumb_id = ? WHERE id = ? AND thumb_id IS NULL').run(meta.id, row.id);
    } catch (err) {
      ctx.log.warn('storing a video poster failed', { id: row.id, err: String(err) });
    }
  }

  async function captionVideo(row: AttachmentRow, signal?: AbortSignal): Promise<string | null> {
    // A caption supplied with the video (e.g. by an app) is kept alongside the analysis.
    const safeName = sanitizeMetadataText(row.filename, MAX_FILENAME_CHARS);
    const supplied = sanitizeMetadataText(row.caption, MAX_SUPPLIED_CAPTION_CHARS);
    const keepSupplied = () => {
      if (supplied && !indexer.isIndexed({ type: 'caption', id: row.id })) {
        indexer.index(
          { type: 'caption', id: row.id },
          [safeName, supplied].filter(Boolean).join('\n\n'),
          row.created_at,
        );
      }
      return supplied;
    };
    const analyzer = video.analyzer;
    if (!analyzer) return keepSupplied();
    const a = await analyzer.analyze(blobFile(row.id), {
      frames: VIDEO_KEYFRAMES,
      maxAudioSeconds: video.transcribe ? VIDEO_MAX_AUDIO_SECONDS : 0,
      ...(signal ? { signal } : {}),
    });
    if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' });
    const description = await describeFrames(row, a.frames, a.durationMs, signal);
    let transcript: string | null = null;
    if (a.audio && video.transcribe && !signal?.aborted) {
      try {
        transcript = (await video.transcribe(a.audio, 'audio/wav', signal)).replace(/\s+/g, ' ').trim() || null;
      } catch (err) {
        if (signal?.aborted) throw err;
        ctx.log.warn('transcribing a video failed; captioning from its frames only', { id: row.id, err: String(err) });
      }
    }
    if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' });
    await storePoster(row, a.frames[0], description);
    if (!description && !transcript) return keepSupplied();
    const length = a.durationMs !== null ? ` (${formatDuration(a.durationMs)})` : '';
    // The analysis leads (so the caption keeps its "Video (m:ss): …" shape); the supplied
    // caption follows on its own line.
    const caption = [
      truncate(
        [
          description ? `Video${length}: ${description}` : `Video${length} with speech.`,
          transcript ? `Speech: “${truncate(transcript, 360)}”` : null,
        ]
          .filter(Boolean)
          .join('\n'),
        supplied ? 880 : 1200,
      ),
      supplied ? truncate(supplied, MAX_SUPPLIED_CAPTION_CHARS) : null,
    ]
      .filter(Boolean)
      .join('\n');
    ctx.db.prepare('UPDATE attachments SET caption = ? WHERE id = ?').run(caption, row.id);
    markVideoAnalysed(row.id);
    const indexed = [
      safeName,
      description ? `Video${length}: ${description}` : `Video${length}`,
      supplied,
      transcript ? `Transcript:\n${truncate(transcript, MAX_TRANSCRIPT_INDEX_CHARS)}` : null,
    ]
      .filter(Boolean)
      .join('\n\n');
    indexer.index({ type: 'caption', id: row.id }, indexed, row.created_at);
    return caption;
  }

  const api: Captioner = {
    async caption(attachmentId, signal) {
      const row = ctx.db
        .prepare<AttachmentRow>(
          'SELECT id, mime, bytes, filename, caption, created_at, thumb_id FROM attachments WHERE id = ?',
        )
        .get(attachmentId);
      if (!row) throw new NonRetryableError(`attachment ${attachmentId} not found`);
      const isVideo = row.mime.startsWith('video/');
      if (!row.mime.startsWith('image/') && !isVideo) return null;
      // Videos stored with a caption of their own (apps, mail, or spoofed "Video: ...") are
      // always analysed once — tracked in memory_state rather than trusting caption prefix regex.
      if (isVideo && !isVideoAnalysed(row.id)) return captionVideo(row, signal);
      if (row.caption) {
        if (!indexer.isIndexed({ type: 'caption', id: row.id })) {
          indexer.index({ type: 'caption', id: row.id }, row.caption, row.created_at);
        }
        return row.caption;
      }
      return captionImage(row, signal);
    },
    async job(payload, jctx) {
      const p = CaptionJobPayload.parse(payload);
      return { caption: await api.caption(p.attachment_id, jctx.signal) };
    },
  };
  return api;
}
