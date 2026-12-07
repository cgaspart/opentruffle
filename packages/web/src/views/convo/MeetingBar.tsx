import { Pause, Record, StopCircle } from '@phosphor-icons/react';
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { Button } from '../../components/ui/Button';
import { useMeetingStore } from '../../lib/meeting';
import { formatDuration } from '../../lib/time';
import { errorMessage, toast } from '../../lib/toast';

function useElapsed(active: boolean): number {
  const elapsed = useMeetingStore((s) => s.elapsed);
  const [ms, setMs] = useState(() => elapsed());
  useEffect(() => {
    setMs(elapsed());
    if (!active) return;
    const t = setInterval(() => setMs(elapsed()), 500);
    return () => clearInterval(t);
  }, [active, elapsed]);
  return ms;
}

/**
 * Meeting notes controls (§1.5 A21) in the meeting's own thread: Record/Pause, End (the box
 * writes the summary into this thread) and the live transcript the box returns per chunk.
 * The recorder itself lives in lib/meeting.ts, so leaving this thread does not stop it.
 */
export function MeetingBar() {
  const meeting = useMeetingStore((s) => s.meeting);
  const phase = useMeetingStore((s) => s.phase);
  const transcript = useMeetingStore((s) => s.transcript);
  const record = useMeetingStore((s) => s.record);
  const pause = useMeetingStore((s) => s.pause);
  const end = useMeetingStore((s) => s.end);
  const recording = phase === 'recording';
  const elapsed = useElapsed(recording);
  if (!meeting) return null;

  const onRecord = () =>
    record().catch((e) =>
      toast.error(meeting.mode === 'online' ? 'Tab audio unavailable' : 'Microphone unavailable', {
        body: errorMessage(e),
      }),
    );
  const onEnd = () =>
    end().then(
      () => toast.success('Meeting ended', { body: 'The summary will appear in this thread.' }),
      (e) => toast.error('Meeting not ended', { body: errorMessage(e) }),
    );

  return (
    <div
      className="glass-strong flex flex-col gap-2 rounded-[22px] py-2 pr-2 pl-4"
      data-testid="meeting-bar"
      data-phase={phase}
    >
      <div className="flex items-center gap-3">
        <span className={`size-2.5 rounded-full ${recording ? 'bg-stop motion-safe:animate-pulse' : 'bg-ink-3'}`} />
        <span className="flex-1 text-[14px] text-ink">
          {phase === 'starting'
            ? 'Starting meeting notes'
            : phase === 'ending'
              ? 'Ending meeting'
              : recording
                ? meeting.mode === 'online'
                  ? 'Recording tab audio'
                  : 'Recording meeting notes'
                : 'Meeting notes paused'}
          <span className="ml-2 font-mono text-[12px] text-ink-3 tabular-nums" data-testid="meeting-elapsed">
            {formatDuration(elapsed)}
          </span>
        </span>
        {recording ? (
          <Button size="sm" onClick={pause} icon={<Pause size={14} weight="fill" />}>
            Pause
          </Button>
        ) : (
          <Button
            size="sm"
            onClick={() => void onRecord()}
            loading={phase === 'starting'}
            disabled={phase === 'starting' || phase === 'ending'}
            icon={<Record size={14} weight="fill" className="text-stop" />}
          >
            Record
          </Button>
        )}
        <Button
          size="sm"
          variant="stop"
          loading={phase === 'ending'}
          disabled={phase === 'starting'}
          onClick={() => void onEnd()}
          icon={<StopCircle size={15} />}
        >
          End
        </Button>
      </div>
      {transcript ? (
        <p
          className="line-clamp-2 pr-2 font-serif text-[14px] text-ink-2 italic"
          aria-live="polite"
          data-testid="meeting-transcript"
        >
          {transcript.length > 240 ? `…${transcript.slice(-240)}` : transcript}
        </p>
      ) : null}
    </div>
  );
}

/** Compact link back to a meeting being recorded, shown everywhere except its own thread. */
export function MeetingPill() {
  const meeting = useMeetingStore((s) => s.meeting);
  const phase = useMeetingStore((s) => s.phase);
  const recording = phase === 'recording';
  const elapsed = useElapsed(recording);
  if (!meeting) return null;
  const label = recording ? 'Recording meeting notes' : 'Meeting notes paused';
  const body = (
    <>
      <span className={`size-2 rounded-full ${recording ? 'bg-stop motion-safe:animate-pulse' : 'bg-ink-3'}`} />
      {label}
      <span className="font-mono text-[12px] text-ink-3 tabular-nums">{formatDuration(elapsed)}</span>
    </>
  );
  const cls =
    'glass-strong inline-flex items-center gap-2 self-center rounded-full px-3.5 py-1.5 text-[13px] text-ink hover:bg-glass-strong';
  return meeting.thread_id === null ? (
    <span className={cls} data-testid="meeting-pill">
      {body}
    </span>
  ) : (
    <Link
      to="/convo/$threadId"
      params={{ threadId: String(meeting.thread_id) }}
      className={cls}
      data-testid="meeting-pill"
    >
      {body}
    </Link>
  );
}

/** The bar in the meeting's thread, the pill elsewhere. */
export function MeetingSlot({ threadId }: { threadId: number | null }) {
  const meetingThread = useMeetingStore((s) => s.meeting?.thread_id);
  if (meetingThread === undefined) return null;
  return meetingThread === threadId ? <MeetingBar /> : <MeetingPill />;
}
