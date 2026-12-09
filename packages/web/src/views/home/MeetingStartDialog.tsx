import type { MeetingMode } from '@opentruffle/shared';
import { Microphone, Monitor } from '@phosphor-icons/react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { Button } from '../../components/ui/Button';
import { Dialog } from '../../components/ui/Overlay';
import { displayAudioSupported, useMeetingStore } from '../../lib/meeting';
import { isTouchPrimary } from '../../lib/platform';
import { qk } from '../../lib/query';
import { errorMessage, toast } from '../../lib/toast';
import { effectiveMeetingMode, type MeetingStartRequest } from './meeting-link';

/**
 * "Join to take notes" (§4.8 meeting prep): the card's link opens Home with a meeting-start
 * request, and this dialog asks for the click that starts recording. The click matters: sharing a
 * tab's audio (online meetings) and, on some browsers, the microphone need a user gesture, so the
 * recorder is started inside the button's handler. The meeting is created with the calendar
 * event's title and id (`POST /meetings`), and its thread opens.
 */
export function MeetingStartDialog({ request, onClose }: { request: MeetingStartRequest | null; onClose: () => void }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const active = useMeetingStore((s) => s.meeting);
  const phase = useMeetingStore((s) => s.phase);
  const [busy, setBusy] = useState<MeetingMode | null>(null);
  // Set while (and after) this dialog starts the recorder, so its own meeting is not "another one".
  const [startedHere, setStartedHere] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset whenever a new request opens or closes
  useEffect(() => {
    setStartedHere(false);
  }, [request]);
  const onlineSupported = displayAudioSupported() && !isTouchPrimary();
  const { mode, downgraded } = effectiveMeetingMode(request?.mode ?? 'in_person', onlineSupported);
  const title = request?.title ?? 'this meeting';
  const linkedToCalendar = Boolean(request?.calendar_event_id);

  const start = async (m: MeetingMode) => {
    if (!request || busy) return;
    setBusy(m);
    setStartedHere(true);
    try {
      const meeting = await useMeetingStore.getState().start(m, {
        ...(request.title ? { title: request.title } : {}),
        ...(request.calendar_event_id ? { calendar_event_id: request.calendar_event_id } : {}),
      });
      await qc.invalidateQueries({ queryKey: qk.threads });
      if (meeting.thread_id !== null) {
        void navigate({
          to: '/convo/$threadId',
          params: { threadId: String(meeting.thread_id) },
          replace: true,
        });
      } else {
        toast.success('Taking notes', { body: 'The summary appears when you end the meeting.' });
        onClose();
      }
    } catch (e) {
      setStartedHere(false);
      toast.error(m === 'online' ? 'Tab audio unavailable' : 'Microphone unavailable', { body: errorMessage(e) });
    } finally {
      setBusy(null);
    }
  };

  const openActive = () => {
    if (active?.thread_id != null) {
      void navigate({ to: '/convo/$threadId', params: { threadId: String(active.thread_id) }, replace: true });
    } else {
      onClose();
    }
  };

  const running = !startedHere && (active !== null || phase !== 'idle');
  return (
    <Dialog open={request !== null} onClose={onClose} title={running ? 'Notes are already running' : 'Take notes?'}>
      <div className="flex flex-col gap-4" data-testid="meeting-start" data-mode={mode}>
        {running ? (
          <>
            <p className="text-[14.5px] text-ink-2">
              Another meeting is being recorded. End it before starting notes for {title}.
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button onClick={onClose}>Close</Button>
              <Button variant="primary" onClick={openActive} data-autofocus>
                Open current notes
              </Button>
            </div>
          </>
        ) : (
          <>
            <p className="text-[14.5px] text-ink-2">
              {mode === 'online' ? (
                <>
                  Records the audio of the tab you share for <strong className="text-ink">{title}</strong>, plus your
                  microphone, and writes notes in{' '}
                  {linkedToCalendar ? 'a thread linked to the calendar event.' : 'a new meeting thread.'}
                </>
              ) : (
                <>
                  Records <strong className="text-ink">{title}</strong> with this device’s microphone and writes notes
                  in {linkedToCalendar ? 'a thread linked to the calendar event.' : 'a new meeting thread.'}
                </>
              )}
            </p>
            {downgraded ? (
              <p className="text-[13px] text-ink-3" data-testid="meeting-start-downgraded">
                This browser cannot share tab audio, so it records the room with the microphone instead.
              </p>
            ) : null}
            <div className="flex flex-wrap justify-end gap-2">
              <Button onClick={onClose} disabled={busy !== null}>
                Not now
              </Button>
              {mode === 'online' ? (
                <Button
                  icon={<Microphone size={15} />}
                  loading={busy === 'in_person'}
                  disabled={busy !== null}
                  onClick={() => void start('in_person')}
                >
                  Use microphone
                </Button>
              ) : null}
              <Button
                variant="primary"
                icon={mode === 'online' ? <Monitor size={15} /> : <Microphone size={15} />}
                loading={busy === mode}
                disabled={busy !== null}
                onClick={() => void start(mode)}
                data-autofocus
              >
                {mode === 'online' ? 'Share tab and start' : 'Start notes'}
              </Button>
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}
