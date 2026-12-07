import { PRESENCE_PING_MS } from '@opentruffle/shared';
import { api } from './api';
import { useUiStore } from './stores';

/**
 * Foreground presence (`POST /presence`): every PRESENCE_PING_MS while visible, on visibility
 * changes and when the on-screen thread changes. The server uses it for unread bookkeeping and
 * Dream's idle detection.
 */
export function startPresence(): () => void {
  let timer: ReturnType<typeof setInterval> | null = null;
  let lastThread: number | null | undefined;

  const ping = (foreground: boolean) => {
    const thread = useUiStore.getState().viewingThreadId;
    lastThread = thread;
    void api
      .call('POST /presence', { body: { foreground, ...(foreground && thread !== null ? { thread_id: thread } : {}) } })
      .catch(() => {});
  };

  const visible = () => document.visibilityState === 'visible';
  const arm = () => {
    if (timer) clearInterval(timer);
    timer = visible() ? setInterval(() => ping(true), PRESENCE_PING_MS) : null;
  };
  const onVisibility = () => {
    ping(visible());
    arm();
  };

  document.addEventListener('visibilitychange', onVisibility);
  const unsub = useUiStore.subscribe((s) => {
    if (s.viewingThreadId !== lastThread && visible()) ping(true);
  });
  if (visible()) ping(true);
  arm();

  return () => {
    document.removeEventListener('visibilitychange', onVisibility);
    unsub();
    if (timer) clearInterval(timer);
  };
}
