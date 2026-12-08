import type { Settings } from '@opentruffle/shared';
import { Microphone, SpeakerHigh, Stop } from '@phosphor-icons/react';
import { useCallback, useEffect, useId, useState } from 'react';
import { Button } from '../../../components/ui/Button';
import { useSettings } from '../../../lib/auth';
import { speak, stopSpeaking, unlockAudio, useSpeechStore } from '../../../lib/speech';
import { errorMessage, toast } from '../../../lib/toast';
import { micSupported, openMic } from '../../../lib/voice';
import { merge, usePatchSettings } from '../data';
import { Loaded, Panel, Row, SectionHeader, Select, Switch } from '../ui';

/** Kokoro voices shipped with the box's TTS (§4.9). The first is the default. */
export const VOICES: readonly { value: string; label: string }[] = [
  { value: 'af_heart', label: 'Heart (US, warm)' },
  { value: 'af_bella', label: 'Bella (US)' },
  { value: 'af_nicole', label: 'Nicole (US, soft)' },
  { value: 'af_sarah', label: 'Sarah (US)' },
  { value: 'af_sky', label: 'Sky (US)' },
  { value: 'am_adam', label: 'Adam (US)' },
  { value: 'am_michael', label: 'Michael (US)' },
  { value: 'bf_emma', label: 'Emma (UK)' },
  { value: 'bf_isabella', label: 'Isabella (UK)' },
  { value: 'bm_george', label: 'George (UK)' },
  { value: 'bm_lewis', label: 'Lewis (UK)' },
];

export function voiceOptions(current: string): { value: string; label: string }[] {
  return VOICES.some((v) => v.value === current) ? [...VOICES] : [...VOICES, { value: current, label: current }];
}

/** A sample sentence spoken in the chosen voice. */
const SAMPLE_NODE = -1;

function useMicrophones() {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [labelled, setLabelled] = useState(false);
  const refresh = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    const all = await navigator.mediaDevices.enumerateDevices();
    const mics = all.filter((d) => d.kind === 'audioinput');
    setDevices(mics);
    setLabelled(mics.some((d) => d.label));
  }, []);
  useEffect(() => {
    void refresh().catch(() => {});
    const md = navigator.mediaDevices;
    if (!md?.addEventListener) return;
    const on = () => void refresh().catch(() => {});
    md.addEventListener('devicechange', on);
    return () => md.removeEventListener('devicechange', on);
  }, [refresh]);
  return { devices, labelled, refresh };
}

function MicPanel({ s }: { s: Settings }) {
  const patch = usePatchSettings();
  const id = useId();
  const { devices, labelled, refresh } = useMicrophones();
  const [asking, setAsking] = useState(false);
  const current = s.audio.mic_device_id ?? '';
  const options = [
    { value: '', label: 'System default' },
    ...devices
      .filter((d) => d.deviceId && d.deviceId !== 'default')
      .map((d, i) => ({ value: d.deviceId, label: d.label || `Microphone ${i + 1}` })),
  ];
  if (current && !options.some((o) => o.value === current))
    options.push({ value: current, label: 'Saved microphone (not connected)' });
  if (!micSupported()) {
    return (
      <Panel title="Microphone">
        <p className="text-[14.5px] text-ink-2">Voice input is not available in this browser.</p>
      </Panel>
    );
  }
  return (
    <Panel title="Microphone" description="Used for dictation and meeting notes on this device.">
      <Row label="Input" htmlFor={id}>
        <Select
          id={id}
          value={current}
          options={options}
          onChange={(e) => patch.mutate(merge(s, 'audio', { mic_device_id: e.target.value || null }))}
          className="max-w-[18rem]"
        />
      </Row>
      {!labelled ? (
        <Row label="See microphone names" hint="The browser shows names once you allow the microphone.">
          <Button
            size="sm"
            icon={<Microphone size={14} />}
            loading={asking}
            onClick={async () => {
              setAsking(true);
              try {
                const src = await openMic();
                src.release();
                await refresh();
              } catch (e) {
                toast.error('Microphone not allowed', { body: errorMessage(e) });
              } finally {
                setAsking(false);
              }
            }}
          >
            Allow
          </Button>
        </Row>
      ) : null}
    </Panel>
  );
}

function VoicePanel({ s }: { s: Settings }) {
  const patch = usePatchSettings();
  const id = useId();
  const phase = useSpeechStore((st) => (st.nodeId === SAMPLE_NODE ? st.phase : 'idle'));
  const name = s.assistant_name || 'your assistant';
  return (
    <Panel title="Voice" description="How replies sound when they are read aloud." testId="voice">
      <Row label="Voice" htmlFor={id}>
        <Select
          id={id}
          value={s.audio.voice}
          options={voiceOptions(s.audio.voice)}
          onChange={(e) => patch.mutate(merge(s, 'audio', { voice: e.target.value }))}
          className="max-w-[16rem]"
        />
        {phase === 'idle' ? (
          <Button
            size="sm"
            icon={<SpeakerHigh size={14} />}
            onClick={() => {
              unlockAudio();
              speak(SAMPLE_NODE, `Hi ${s.user_name || 'there'}, this is how ${name} sounds.`, s.audio.voice).catch(
                (e) => toast.error('Could not play the sample', { body: errorMessage(e) }),
              );
            }}
          >
            Listen
          </Button>
        ) : (
          <Button size="sm" icon={<Stop size={14} />} loading={phase === 'loading'} onClick={stopSpeaking}>
            Stop
          </Button>
        )}
      </Row>
      <Row label="Read replies aloud" hint="When you ask by voice, the answer is spoken back.">
        <Switch
          checked={s.audio.auto_speak}
          onChange={(auto_speak) => patch.mutate(merge(s, 'audio', { auto_speak }))}
          label="Read replies aloud"
        />
      </Row>
    </Panel>
  );
}

/** Settings → Audio (§5.3): microphone, voice and auto-speak. */
export function AudioSection() {
  const settings = useSettings();
  useEffect(
    () => () => {
      if (useSpeechStore.getState().nodeId === SAMPLE_NODE) stopSpeaking();
    },
    [],
  );
  return (
    <div>
      <SectionHeader title="Audio" description="Speech runs on the box. Nothing you say leaves it." />
      <Loaded query={settings}>
        {(s) => (
          <>
            <MicPanel s={s} />
            <VoicePanel s={s} />
          </>
        )}
      </Loaded>
    </div>
  );
}
