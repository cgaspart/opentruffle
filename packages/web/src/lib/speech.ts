import type { Node } from '@opentruffle/shared';
import { create } from 'zustand';
import { api } from './api';

/**
 * Replies read aloud (§5.3 Settings → Audio "auto-speak replies"): `POST /speech/tts` returns
 * audio/ogg for a reply, played through one shared `<audio>` element. iOS only lets a page play
 * sound after a gesture has started playback on that element, so the mic and send buttons call
 * `unlockAudio()` from their handlers.
 */

/** TtsRequest.text is capped at 10,000 characters. */
export const TTS_MAX_CHARS = 10_000;

/**
 * Markdown to something worth hearing: code blocks, URLs and markup are dropped, links and images
 * keep their text, and very long replies are cut at a sentence boundary.
 */
export function speechText(md: string, max: number = TTS_MAX_CHARS): string {
  let s = md
    .replace(/^ {0,3}(```|~~~)[^\n]*\n[\s\S]*?(?:\n {0,3}\1[^\n]*|$)/gm, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/^ {0,3}#{1,6}\s+/gm, '')
    .replace(/^ {0,3}>\s?/gm, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/gm, '')
    .replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-*:?\s*$/gm, ' ')
    .replace(/\|/g, ' ')
    .replace(/(\*\*|__|~~)(.+?)\1/g, '$2')
    .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,;:!?]|$)/g, '$1$2')
    .replace(/^ {0,3}(?:[-*_]\s*){3,}$/gm, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
  if (s.length > max) {
    const cut = s.slice(0, max);
    const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('.\n'), cut.lastIndexOf('? '), cut.lastIndexOf('! '));
    s = end > max / 2 ? cut.slice(0, end + 1) : cut;
  }
  return s;
}

/** Replies older than this when they complete are replays, not something to read aloud now. */
const FRESH_MS = 10 * 60_000;

/** Should this completed node be read aloud in the thread on screen? */
export function shouldAutoSpeak(n: Node, threadId: number, now: number = Date.now()): boolean {
  return (
    n.thread_id === threadId &&
    n.role === 'assistant' &&
    n.kind === 'message' &&
    n.status === 'ok' &&
    n.content.trim().length > 0 &&
    now - n.created_at < FRESH_MS
  );
}

export type SpeechPhase = 'idle' | 'loading' | 'playing';

interface SpeechState {
  nodeId: number | null;
  phase: SpeechPhase;
}

export const useSpeechStore = create<SpeechState>(() => ({ nodeId: null, phase: 'idle' }));

// A 44-byte WAV with no samples: enough to start playback on the element inside a gesture.
const SILENT_WAV = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';

let audio: HTMLAudioElement | null = null;
let unlocked = false;
let objectUrl: string | null = null;
let ctrl: AbortController | null = null;

function element(): HTMLAudioElement | null {
  if (typeof Audio === 'undefined') return null;
  if (!audio) {
    audio = new Audio();
    audio.preload = 'auto';
  }
  return audio;
}

/** Call synchronously from a tap/click handler. */
export function unlockAudio(): void {
  if (unlocked) return;
  const el = element();
  if (!el || useSpeechStore.getState().phase !== 'idle') return;
  try {
    el.src = SILENT_WAV;
    void el
      .play()
      .then(() => {
        unlocked = true;
      })
      .catch(() => {});
  } catch {
    // no audio support
  }
}

function release() {
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = null;
}

export function stopSpeaking(): void {
  ctrl?.abort();
  ctrl = null;
  const el = audio;
  if (el) {
    el.onended = null;
    el.onerror = null;
    try {
      el.pause();
    } catch {
      // not playing
    }
  }
  release();
  if (useSpeechStore.getState().phase !== 'idle') useSpeechStore.setState({ nodeId: null, phase: 'idle' });
}

/**
 * Speak one reply. Resolves when playback starts (or immediately when there is nothing to say);
 * rejects when synthesis fails or the browser refuses to play.
 */
export async function speak(nodeId: number, text: string, voice?: string | null): Promise<void> {
  stopSpeaking();
  const clean = speechText(text);
  const el = element();
  if (!clean || !el) return;
  const my = new AbortController();
  ctrl = my;
  useSpeechStore.setState({ nodeId, phase: 'loading' });
  try {
    const out: unknown = await api.call('POST /speech/tts', {
      body: { text: clean, ...(voice ? { voice } : {}) },
      signal: my.signal,
    });
    if (my.signal.aborted) return;
    if (!(out instanceof Blob) || out.size === 0) throw new Error('The box returned no audio.');
    objectUrl = URL.createObjectURL(out);
    const done = () => {
      if (ctrl !== my) return;
      ctrl = null;
      release();
      useSpeechStore.setState({ nodeId: null, phase: 'idle' });
    };
    el.onended = done;
    el.onerror = done;
    el.src = objectUrl;
    await el.play();
    if (my.signal.aborted) return;
    useSpeechStore.setState({ nodeId, phase: 'playing' });
  } catch (e) {
    if (my.signal.aborted || (e as Error)?.name === 'AbortError') return;
    if (ctrl === my) {
      ctrl = null;
      release();
      useSpeechStore.setState({ nodeId: null, phase: 'idle' });
    }
    throw e;
  }
}
