import { Pause, Record, StopCircle } from '@phosphor-icons/react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '../../components/ui/Button';
import { api } from '../../lib/api';
import { readPref, writePref } from '../../lib/drafts';
import { formatDuration } from '../../lib/time';
import { errorMessage, toast } from '../../lib/toast';
import { type Recording, startRecording } from '../../lib/voice';
import { ACTIVE_MEETING_PREF } from '../../shell/QuickMenu';

interface ActiveMeeting {
  id: string;
  thread_id: number | null;
  started_at: number;
  /** Set by the quick menu so recording begins as soon as the bar mounts. */
  autostart?: boolean;
}

const CHUNK_MS = 5000;

/**
 * In-person meeting notes (§1.5 A21, quick menu "Start meeting notes"): records the room in
 * timeslices, uploads them in order (`POST /meetings/:id/audio?seq=`), and ends the meeting so
 * the box writes the summary into this thread.
 */
export function MeetingBar({ threadId }: { threadId: number }) {
  const [meeting, setMeeting] = useState<ActiveMeeting | null>(() => {
    const m = readPref<ActiveMeeting | null>(ACTIVE_MEETING_PREF, null);
    return m && m.thread_id === threadId ? m : null;
  });
  const [recording, setRecording] = useState(false);
  const [ending, setEnding] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const rec = useRef<Recording | null>(null);
  const seq = useRef(0);
  const chain = useRef<Promise<unknown>>(Promise.resolve());

  useEffect(() => {
    const m = readPref<ActiveMeeting | null>(ACTIVE_MEETING_PREF, null);
    setMeeting(m && m.thread_id === threadId ? m : null);
  }, [threadId]);

  useEffect(() => {
    if (!recording) return;
    const t = setInterval(() => setElapsed(rec.current?.elapsed() ?? 0), 500);
    return () => clearInterval(t);
  }, [recording]);

  useEffect(() => () => rec.current?.cancel(), []);

  const startRef = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    if (!meeting?.autostart) return;
    const { autostart: _, ...rest } = meeting;
    writePref(ACTIVE_MEETING_PREF, rest);
    setMeeting(rest);
    void startRef.current();
  }, [meeting]);

  if (!meeting) return null;

  const upload = (blob: Blob) => {
    const n = seq.current++;
    chain.current = chain.current
      .then(() => api.binary('POST /meetings/:id/audio', { params: { id: meeting.id }, query: { seq: n }, body: blob }))
      .catch((e) => toast.error('Some meeting audio was not saved', { body: errorMessage(e) }));
  };

  const start = async () => {
    try {
      rec.current = await startRecording({ onChunk: upload, timeslice: CHUNK_MS });
      setRecording(true);
    } catch (e) {
      toast.error('Microphone unavailable', { body: errorMessage(e) });
    }
  };

  startRef.current = start;

  const pause = async () => {
    const r = rec.current;
    rec.current = null;
    setRecording(false);
    await r?.stop();
  };

  const end = async () => {
    setEnding(true);
    try {
      await pause();
      await chain.current;
      await api.call('POST /meetings/:id/end', { params: { id: meeting.id } });
      writePref(ACTIVE_MEETING_PREF, null);
      setMeeting(null);
      toast.success('Meeting ended', { body: 'The summary will appear in this thread.' });
    } catch (e) {
      toast.error('Meeting not ended', { body: errorMessage(e) });
    } finally {
      setEnding(false);
    }
  };

  return (
    <div className="glass-strong flex items-center gap-3 rounded-[22px] py-2 pr-2 pl-4" data-testid="meeting-bar">
      <span className={`size-2.5 rounded-full ${recording ? 'bg-stop motion-safe:animate-pulse' : 'bg-ink-3'}`} />
      <span className="flex-1 text-[14px] text-ink">
        {recording ? 'Recording meeting notes' : 'Meeting notes paused'}
        <span className="ml-2 font-mono text-[12px] text-ink-3 tabular-nums">{formatDuration(elapsed)}</span>
      </span>
      {recording ? (
        <Button size="sm" onClick={() => void pause()} icon={<Pause size={14} weight="fill" />}>
          Pause
        </Button>
      ) : (
        <Button size="sm" onClick={() => void start()} icon={<Record size={14} weight="fill" className="text-stop" />}>
          Record
        </Button>
      )}
      <Button size="sm" variant="stop" loading={ending} onClick={() => void end()} icon={<StopCircle size={15} />}>
        End
      </Button>
    </div>
  );
}
