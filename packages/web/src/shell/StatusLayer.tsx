import { Export, WifiSlash, X } from '@phosphor-icons/react';
import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useState } from 'react';
import { Spinner } from '../components/ui/Spinner';
import { readPref, writePref } from '../lib/drafts';
import { isIOS, isStandalone } from '../lib/platform';
import { useConnectionStore } from '../lib/stores';

/** "Reconnecting" pill: shown when the event stream has been down for more than a moment. */
export function ConnectionPill() {
  const stream = useConnectionStore((s) => s.stream);
  const online = useConnectionStore((s) => s.online);
  const down = !online || stream === 'reconnecting';
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (!down) {
      setShow(false);
      return;
    }
    const t = setTimeout(() => setShow(true), online ? 1500 : 0);
    return () => clearTimeout(t);
  }, [down, online]);
  return (
    <AnimatePresence>
      {show && (
        <motion.div
          initial={{ opacity: 0, y: -8 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -8 }}
          role="status"
          data-testid="connection-pill"
          className="glass-strong safe-top fixed top-2 left-1/2 z-40 flex -translate-x-1/2 items-center gap-2 rounded-full px-3.5 py-1.5 text-[13px] text-ink-2"
        >
          {online ? <Spinner size={13} /> : <WifiSlash size={14} />}
          {online ? 'Reconnecting to your box' : 'You are offline'}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

const INSTALL_HINT_PREF = 'install-hint.dismissed';

/**
 * iOS Safari cannot prompt to install; explain the Share → Add to Home Screen path once. Push
 * notifications on iPhone only work from the installed app.
 */
export function InstallHint() {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    setVisible(isIOS() && !isStandalone() && !readPref(INSTALL_HINT_PREF, false));
  }, []);
  if (!visible) return null;
  return (
    <div className="glass-strong safe-top fixed inset-x-3 top-2 z-30 mx-auto flex max-w-md items-start gap-3 rounded-[22px] p-3 pl-4">
      <Export size={20} className="mt-0.5 shrink-0 text-accent" weight="duotone" />
      <p className="flex-1 text-[14px] text-ink-2">
        Install the app: tap <span className="font-medium text-ink">Share</span>, then{' '}
        <span className="font-medium text-ink">Add to Home Screen</span>. Notifications on iPhone need the installed
        app.
      </p>
      <button
        type="button"
        aria-label="Dismiss"
        className="rounded-full p-1.5 text-ink-3 hover:bg-accent-soft"
        onClick={() => {
          writePref(INSTALL_HINT_PREF, true);
          setVisible(false);
        }}
      >
        <X size={14} />
      </button>
    </div>
  );
}
