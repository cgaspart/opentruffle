import type { MapView } from '@opentruffle/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { hub } from '../../lib/events';
import { errorMessage } from '../../lib/toast';
import { MapAskSession } from './ask';
import { useAskMap } from './data';
import { useMapUi } from './store';

/**
 * Ask the map (M6) for the Map view: one `MapAskSession` for the view's lifetime. A question
 * belongs to the view it was asked in, so switching All time / Now (by the toggle or by history)
 * drops it.
 */
export function useMapAsk(o: { view: MapView; onFocus: (clusterId: string) => void }) {
  const { mutateAsync, isPending } = useAskMap();
  const latest = useRef({ ...o, mutateAsync });
  latest.current = { ...o, mutateAsync };

  const [session] = useState(
    () =>
      new MapAskSession({
        subscribe: (fn) => hub.on('*', fn),
        post: (body) => latest.current.mutateAsync(body),
        ui: () => useMapUi.getState(),
        view: () => latest.current.view,
        onFocus: (id) => latest.current.onFocus(id),
        errorMessage,
      }),
  );

  useEffect(() => () => session.stop(), [session]);

  const askedIn = useRef(o.view);
  useEffect(() => {
    if (askedIn.current === o.view) return;
    askedIn.current = o.view;
    session.dismiss();
  }, [session, o.view]);

  const ask = useCallback((question: string) => session.ask(question), [session]);
  const dismiss = useCallback(() => session.dismiss(), [session]);

  return { ask, dismiss, busy: isPending };
}
