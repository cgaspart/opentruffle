import { Check, Microphone, X } from '@phosphor-icons/react';
import { AnimatePresence, motion } from 'motion/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { IconButton } from '../../components/ui/Button';
import { cx } from '../../components/ui/cx';
import { Waveform } from '../../components/ui/Waveform';
import { api } from '../../lib/api';
import { useSettings } from '../../lib/auth';
import { stopSpeaking, unlockAudio } from '../../lib/speech';
import { useUiStore } from '../../lib/stores';
import { formatDuration } from '../../lib/time';
import { errorMessage, toast } from '../../lib/toast';
import { MicError, type Recording, startRecording } from '../../lib/voice';

/** Holding the mic longer than this is push-to-talk; a shorter press toggles dictation. */
export const HOLD_MS = 350;

type Phase = 'idle' | 'starting' | 'recording' | 'transcribing';

/**
 * Dictation (§1.2 C7, §5.3 VoiceInput). Tap to start and tap the check to finish (the text lands
 * in the composer); hold to talk and release to send. While listening the canvas sweeps
 * peach → pink → violet and a live waveform covers the field.
 */
export function VoiceInput({
  onTranscript,
  stepAside = false,
}: {
  onTranscript: (text: string, mode: 'tap' | 'hold') => void;
  /** On a phone, hide the idle mic button (never a dictation in progress) to make room. */
  stepAside?: boolean;
}) {
  const [phase, setPhase] = useState<Phase>('idle');
  const [elapsed, setElapsed] = useState(0);
  const rec = useRef<Recording | null>(null);
  const pressAt = useRef(0);
  const mode = useRef<'tap' | 'hold'>('tap');
  const releasedEarly = useRef(false);
  /** Bumped by cancel and unmount; a start or transcription under an old generation is discarded. */
  const generation = useRef(0);
  const transcribeCtrl = useRef<AbortController | null>(null);
  const setListening = useUiStore((s) => s.setListening);
  const { data: settings } = useSettings();
  const deviceId = settings?.audio.mic_device_id ?? null;

  useEffect(() => setListening(phase === 'recording'), [phase, setListening]);
  useEffect(
    () => () => {
      generation.current += 1;
      transcribeCtrl.current?.abort();
      transcribeCtrl.current = null;
      rec.current?.cancel();
      rec.current = null;
      setListening(false);
    },
    [setListening],
  );
  useEffect(() => {
    if (phase !== 'recording') return;
    const t = setInterval(() => setElapsed(rec.current?.elapsed() ?? 0), 250);
    return () => clearInterval(t);
  }, [phase]);

  const finish = useCallback(async () => {
    const r = rec.current;
    if (!r) return;
    rec.current = null;
    const gen = generation.current;
    const ac = new AbortController();
    transcribeCtrl.current = ac;
    setPhase('transcribing');
    try {
      const blob = await r.stop();
      if (gen !== generation.current) return;
      if (blob.size === 0) throw new MicError('failed', 'No audio was captured.');
      const { text } = await api.transcribe(blob, { signal: ac.signal });
      if (gen !== generation.current) return;
      const clean = text.trim();
      if (clean) onTranscript(clean, mode.current);
      else toast.info('Nothing was heard', { body: 'Try again a little closer to the mic.' });
    } catch (e) {
      if (gen !== generation.current || (e as Error)?.name === 'AbortError') return;
      toast.error('Dictation failed', { body: errorMessage(e) });
    } finally {
      if (transcribeCtrl.current === ac) transcribeCtrl.current = null;
      if (gen === generation.current) {
        setPhase('idle');
        setElapsed(0);
      }
    }
  }, [onTranscript]);

  const cancel = useCallback(() => {
    generation.current += 1;
    transcribeCtrl.current?.abort();
    transcribeCtrl.current = null;
    rec.current?.cancel();
    rec.current = null;
    setPhase('idle');
    setElapsed(0);
  }, []);

  const begin = useCallback(async () => {
    if (phase !== 'idle') return;
    setPhase('starting');
    releasedEarly.current = false;
    const gen = ++generation.current;
    // Replies being read aloud would end up in the transcript.
    stopSpeaking();
    unlockAudio();
    try {
      const r = await startRecording({ deviceId });
      if (gen !== generation.current) {
        // Cancelled, or the composer unmounted, while the mic was starting.
        r.cancel();
        return;
      }
      rec.current = r;
      setPhase('recording');
      // The finger lifted while the mic was starting: treat it as a tap.
      if (releasedEarly.current) mode.current = 'tap';
    } catch (e) {
      if (gen !== generation.current) return;
      setPhase('idle');
      toast.error(e instanceof MicError && e.reason === 'denied' ? 'Microphone blocked' : 'Microphone unavailable', {
        body: errorMessage(e),
      });
    }
  }, [phase, deviceId]);

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || phase !== 'idle') return;
    e.preventDefault();
    // Keep receiving pointerup even once the overlay covers the button.
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // synthetic events have no active pointer
    }
    pressAt.current = performance.now();
    mode.current = 'hold';
    void begin();
  };
  const onPointerUp = () => {
    if (pressAt.current === 0) return;
    const held = performance.now() - pressAt.current;
    pressAt.current = 0;
    if (held < HOLD_MS) {
      mode.current = 'tap';
      releasedEarly.current = true;
      return;
    }
    if (rec.current) void finish();
    else releasedEarly.current = true;
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if ((e.key === 'Enter' || e.key === ' ') && phase === 'idle') {
      e.preventDefault();
      mode.current = 'tap';
      void begin();
    }
  };

  const levels = useCallback(() => rec.current?.levels() ?? [], []);
  const active = phase === 'recording' || phase === 'transcribing' || phase === 'starting';

  return (
    <>
      <IconButton
        label={phase === 'idle' ? 'Dictate (tap, or hold to talk)' : 'Listening'}
        onPointerDown={onPointerDown}
        onPointerUp={onPointerUp}
        onPointerCancel={() => {
          if (pressAt.current !== 0) {
            pressAt.current = 0;
            cancel();
          }
        }}
        onPointerLeave={() => pressAt.current !== 0 && onPointerUp()}
        onKeyDown={onKeyDown}
        onContextMenu={(e) => e.preventDefault()}
        pressed={active}
        data-testid="mic"
        className={cx('touch-none', stepAside && !active && 'max-sm:hidden')}
      >
        <Microphone size={20} weight={active ? 'fill' : 'regular'} />
      </IconButton>
      <AnimatePresence>
        {active ? (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            className="absolute inset-0 z-10 flex items-center gap-2 rounded-[26px] bg-glass-strong p-1 pl-3"
            data-testid="voice-overlay"
            role="status"
            aria-label={phase === 'transcribing' ? 'Transcribing' : 'Listening'}
          >
            <IconButton label="Cancel dictation" size="sm" onClick={cancel}>
              <X size={16} />
            </IconButton>
            {phase === 'transcribing' ? (
              <span className="ot-shimmer flex-1 text-center text-[14.5px] font-medium">Transcribing</span>
            ) : (
              <>
                <Waveform levels={levels} className="h-8 min-w-0 flex-1" />
                <span className="w-10 text-right font-mono text-[12px] text-ink-3 tabular-nums">
                  {formatDuration(elapsed)}
                </span>
              </>
            )}
            <IconButton
              label="Finish dictation"
              tone="accent"
              onClick={() => void finish()}
              disabled={phase !== 'recording'}
              data-testid="mic-done"
            >
              <Check size={18} weight="bold" />
            </IconButton>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </>
  );
}
