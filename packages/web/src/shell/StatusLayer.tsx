import { Export, WifiSlash, X } from '@phosphor-icons/react';
import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Spinner } from '../components/ui/Spinner';
import { readPref, writePref } from '../lib/drafts';
import { isIOS, isStandalone } from '../lib/platform';
import { useConnectionStore, useUiStore } from '../lib/stores';

/**
 * "Reconnecting" pill: shown when the event stream has been down for more than a moment. Rendered
 * by the bottom bar, stacked above it like the meeting pill: at the top of the screen it sat on
 * Convo's thread title.
 */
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
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: 8 }}
          role="status"
          data-testid="connection-pill"
          className="glass-strong inline-flex items-center gap-2 self-center whitespace-nowrap rounded-full px-3.5 py-1.5 text-[13px] text-ink-2"
        >
          {online ? <Spinner size={13} /> : <WifiSlash size={14} />}
          {online ? 'Reconnecting to your box' : 'You are offline'}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

const INSTALL_HINT_PREF = 'install-hint.dismissed';
/** The gap between the rows stacked above the bottom bar (`gap-2` in BottomBarFrame). */
const BAR_STACK_GAP = 8;

/**
 * iOS Safari cannot prompt to install; explain the Share → Add to Home Screen path once. Push
 * notifications on iPhone only work from the installed app. Rendered by the bottom bar, stacked
 * above it: at the top of the screen it covered every view's header (and Safari's Share button
 * is at the bottom anyway).
 */
export function InstallHint() {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    setVisible(isIOS() && !isStandalone() && !readPref(INSTALL_HINT_PREF, false));
  }, []);
  // The hint adds its height to the bar. Say how much, so each view keeps the same room clear
  // above the bar with it as without: `--bar-notice` for the scrolling views' bottom padding, the
  // store for the Map's camera. (Convo measures the whole bar itself.)
  const box = useRef<HTMLDivElement>(null);
  const setBarNotice = useUiStore((s) => s.setBarNotice);
  useLayoutEffect(() => {
    const el = box.current;
    if (!visible || !el) return;
    const root = document.documentElement;
    const publish = () => {
      const height = Math.ceil(el.getBoundingClientRect().height);
      const px = height ? height + BAR_STACK_GAP : 0;
      root.style.setProperty('--bar-notice', `${px}px`);
      setBarNotice(px);
    };
    publish();
    const ro = new ResizeObserver(publish);
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.style.removeProperty('--bar-notice');
      setBarNotice(0);
    };
  }, [visible, setBarNotice]);
  if (!visible) return null;
  return (
    <div
      ref={box}
      className="install-hint glass-strong mx-auto flex w-full max-w-md items-center gap-2 rounded-[20px] py-0.5 pr-1 pl-3.5"
      data-testid="install-hint"
    >
      <Export size={20} className="shrink-0 text-accent" weight="duotone" aria-hidden="true" />
      <p className="flex-1 py-1 text-[13.5px] leading-[18px] text-ink-2">
        For notifications, tap <span className="font-medium text-ink">Share</span>, then{' '}
        <span className="font-medium text-ink">Add to Home Screen</span>.
      </p>
      <button
        type="button"
        aria-label="Dismiss"
        className="flex size-11 shrink-0 items-center justify-center self-start rounded-full text-ink-3 hover:bg-accent-soft hover:text-ink"
        onClick={() => {
          writePref(INSTALL_HINT_PREF, true);
          setVisible(false);
        }}
      >
        <X size={15} />
      </button>
    </div>
  );
}
