import { SpeakerHigh, Stop } from '@phosphor-icons/react';
import { useEffect, useRef } from 'react';
import { Button } from '../../components/ui/Button';
import { Spinner } from '../../components/ui/Spinner';
import { useSettings } from '../../lib/auth';
import { isCatchingUp, useEvent } from '../../lib/events';
import { shouldAutoSpeak, speak, stopSpeaking, useSpeechStore } from '../../lib/speech';
import { errorMessage, toast } from '../../lib/toast';

/**
 * Settings → Audio "auto-speak replies" (`settings.audio.auto_speak`): each reply that completes
 * live in the thread on screen is read with the chosen voice. Leaving the thread stops it.
 */
export function useAutoSpeak(threadId: number): void {
  const { data: settings } = useSettings();
  const on = settings?.audio?.auto_speak === true;
  const voice = settings?.audio?.voice ?? null;
  const spoken = useRef(new Set<number>());

  useEvent('node.completed', (e) => {
    const n = e.payload.node;
    if (!on || !shouldAutoSpeak(n, threadId) || spoken.current.has(n.id)) return;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    if (isCatchingUp()) return;
    spoken.current.add(n.id);
    speak(n.id, n.content, voice).catch((err: unknown) => {
      const blocked = (err as DOMException)?.name === 'NotAllowedError';
      toast.info(blocked ? 'Tap the mic or send once to hear replies' : 'Could not read the reply aloud', {
        body: blocked ? 'This browser only plays sound after a tap.' : errorMessage(err),
      });
    });
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: switching threads must stop the voice
  useEffect(() => () => stopSpeaking(), [threadId]);
  useEffect(() => {
    if (!on) stopSpeaking();
  }, [on]);
}

/** Stop control while a reply is being read aloud. */
export function SpeakingBar() {
  const phase = useSpeechStore((s) => s.phase);
  if (phase === 'idle') return null;
  return (
    <div className="glass-strong flex items-center gap-3 rounded-[22px] py-2 pr-2 pl-4" data-testid="speaking-bar">
      {phase === 'loading' ? <Spinner size={14} /> : <SpeakerHigh size={16} className="text-accent" weight="fill" />}
      <span className="flex-1 text-[14px] text-ink">
        {phase === 'loading' ? 'Preparing voice' : 'Reading the reply'}
      </span>
      <Button size="sm" onClick={() => stopSpeaking()} icon={<Stop size={14} weight="fill" />}>
        Stop
      </Button>
    </div>
  );
}
