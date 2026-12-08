import type { MapView } from '@opentruffle/shared';
import { useCallback, useEffect, useRef } from 'react';
import { hub } from '../../lib/events';
import { errorMessage } from '../../lib/toast';
import { AnswerTracker } from './answer';
import { useAskMap } from './data';
import { useMapUi } from './store';

/**
 * Ask the map (M6): `POST /map/query`, then highlight the matches, fly to the focus cluster and
 * stream the answer run into the bottom sheet. Only one question is live at a time; asking again
 * or closing the sheet drops the previous one.
 */
export function useMapAsk(o: { view: MapView; onFocus: (clusterId: string) => void }) {
  const { mutateAsync, isPending } = useAskMap();
  const live = useRef<{ stop: () => void } | null>(null);
  const latest = useRef(o);
  latest.current = o;

  const stop = useCallback(() => {
    live.current?.stop();
    live.current = null;
  }, []);

  useEffect(() => stop, [stop]);

  const ask = useCallback(
    async (question: string) => {
      stop();
      const store = useMapUi.getState();
      const tracker = new AnswerTracker(question);
      // Listen before sending: the run can start streaming before the POST returns.
      const offHub = hub.on('*', (e) => tracker.push(e));
      const offTracker = tracker.subscribe((s) => {
        if (live.current === handle) useMapUi.getState().setAnswer(s);
      });
      const handle = {
        stop: () => {
          offHub();
          offTracker();
        },
      };
      live.current = handle;
      store.setAsk([], null, tracker.current);
      store.closePeek();
      store.setSearchOpen(false);
      try {
        const res = await mutateAsync({ q: question, view: latest.current.view });
        if (live.current !== handle) return;
        useMapUi.getState().setAsk(res.highlight_ids, res.focus_cluster_id, tracker.current);
        if (res.focus_cluster_id) latest.current.onFocus(res.focus_cluster_id);
        if (res.answer_run_id) tracker.setRun(res.answer_run_id);
        else tracker.noRun();
      } catch (e) {
        if (live.current !== handle) return;
        tracker.fail(errorMessage(e));
      }
    },
    [mutateAsync, stop],
  );

  const dismiss = useCallback(() => {
    stop();
    useMapUi.getState().clearAsk();
  }, [stop]);

  return { ask, dismiss, busy: isPending };
}
