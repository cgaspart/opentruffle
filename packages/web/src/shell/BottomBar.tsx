import { ArrowUp, DotsNine, GearSix, House, Plus } from '@phosphor-icons/react';
import { Link, useMatches, useNavigate } from '@tanstack/react-router';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { IconButton } from '../components/ui/Button';
import { cx } from '../components/ui/cx';
import { Spinner } from '../components/ui/Spinner';
import { useAssistantName } from '../lib/auth';
import { MAIN_THREAD_ID, useSendMessage } from '../lib/convo';
import { useUiStore } from '../lib/stores';
import { errorMessage, toast } from '../lib/toast';
import { PrivateChatButton } from '../views/convo/PrivateChat';
import { VoiceInput } from '../views/convo/VoiceInput';
import { QuickMenu } from './QuickMenu';
import { ConnectionPill, InstallHint } from './StatusLayer';

const navLink =
  'glass inline-flex h-12 w-full shrink-0 items-center justify-center gap-2 rounded-full text-[14px] font-medium text-ink transition-transform duration-150 hover:bg-glass-strong active:scale-[0.96]';

/**
 * The bar's text field is focused or holds text: on a phone the two round buttons are aside then
 * (`.bar-row` in theme.css, which is where this is decided; the field carries `data-bar-field`).
 */
const FIELD_BUSY = ':has([data-bar-field]:is(:focus, :not(:placeholder-shown)))';
/** How long the row keeps its shape after a finger lifts, so the tap's own effect lands first. */
const HOLD_MS = 320;

/**
 * A tap on the mic, Send or + takes the focus from the field, which would bring the round buttons
 * back and slide the capsule's buttons away from under the finger. So while a pointer is down on a
 * row that has stepped aside, and for a moment after, the row stays as it is (`data-hold`).
 */
function useRowHold() {
  const row = useRef<HTMLElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const onPointerDown = useCallback(() => {
    const el = row.current;
    let aside = false;
    try {
      aside = !!el?.matches(FIELD_BUSY);
    } catch {
      // No `:has()`: the row never steps aside in this browser.
    }
    if (!el || (!aside && !el.hasAttribute('data-hold'))) return;
    clearTimeout(timer.current);
    el.setAttribute('data-hold', '');
    const release = () => {
      window.removeEventListener('pointerup', release, true);
      window.removeEventListener('pointercancel', release, true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => el.removeAttribute('data-hold'), HOLD_MS);
    };
    window.addEventListener('pointerup', release, true);
    window.addEventListener('pointercancel', release, true);
  }, []);
  return { row, onPointerDown };
}

/**
 * Bottom bar frame (§5.2): Map (or Home, on the Map) on the left, the Ask bar in the centre,
 * Settings on the right. Views that need a richer centre (Convo's composer) pass their own. On a
 * phone the two round buttons step aside while the centre's field is in use.
 */
export function BottomBarFrame({
  children,
  above,
  frost = false,
}: {
  children: ReactNode;
  above?: ReactNode;
  /** Blur what scrolls under the bar (Convo, where long text runs beneath it). */
  frost?: boolean;
}) {
  const matches = useMatches();
  const left = matches.reduce<'map' | 'home'>((acc, m) => m.staticData?.leftIcon ?? acc, 'map');
  const hold = useRowHold();
  return (
    <div
      className={cx(
        // Clipped sideways: the round buttons leave towards the screen's edges on a phone.
        'pointer-events-none fixed inset-x-0 bottom-[var(--keyboard-inset,0px)] z-30 overflow-x-clip',
        frost && 'bar-frost',
      )}
      data-testid="bottom-bar"
    >
      <div className="h-[var(--bar-fade,40px)] bg-gradient-to-b from-transparent to-[var(--bar-tint)]" />
      <div className="safe-bottom safe-x bg-[var(--bar-tint)]">
        <div className="pointer-events-auto mx-auto flex max-w-[820px] flex-col gap-2">
          <InstallHint />
          <ConnectionPill />
          {above}
          <nav
            ref={hold.row}
            aria-label="Main"
            className="bar-row flex items-end"
            onPointerDownCapture={hold.onPointerDown}
          >
            <div className="bar-side bar-side-start">
              {left === 'home' ? (
                <Link to="/" aria-label="Home" title="Home" className={navLink}>
                  <House size={20} weight="duotone" />
                  <span className="hidden sm:inline">Home</span>
                </Link>
              ) : (
                <Link to="/map" aria-label="Map" title="Map" className={navLink}>
                  <DotsNine size={22} weight="bold" />
                  <span className="hidden sm:inline">Map</span>
                </Link>
              )}
            </div>
            <div className="min-w-0 flex-1">{children}</div>
            <div className="bar-side bar-side-end">
              <Link to="/settings" aria-label="Settings" title="Settings" className={navLink}>
                <GearSix size={21} weight="duotone" />
                <span className="hidden sm:inline">Settings</span>
              </Link>
            </div>
          </nav>
        </div>
      </div>
    </div>
  );
}

/** The capsule that holds +, the text field, mic and send. */
export function AskCapsule({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cx(
        'glass-strong relative flex min-h-12 items-end gap-1 rounded-[26px] p-1 transition-shadow focus-within:shadow-[0_0_0_4px_var(--accent-soft),var(--shadow-float)]',
        className,
      )}
    >
      {children}
    </div>
  );
}

/** Ask bar for screens other than Convo: sends into Main and opens it. */
export function AskBar() {
  const name = useAssistantName();
  const navigate = useNavigate();
  const send = useSendMessage(MAIN_THREAD_ID);
  const [text, setText] = useState('');
  const [viaVoice, setViaVoice] = useState(false);
  const quickOpen = useUiStore((s) => s.quickMenuOpen);
  const setQuick = useUiStore((s) => s.setQuickMenu);
  const inputRef = useRef<HTMLInputElement>(null);

  const submit = (value = text, voice = viaVoice) => {
    const t = value.trim();
    if (!t || send.isPending) return;
    send.mutate(
      { text: t, voice },
      {
        onSuccess: () => {
          setText('');
          setViaVoice(false);
          void navigate({ to: '/convo' });
        },
        onError: (e) => toast.error('Message not sent', { body: errorMessage(e) }),
      },
    );
  };

  return (
    <div className="relative">
      <QuickMenu open={quickOpen} onClose={() => setQuick(false)} />
      <AskCapsule>
        <IconButton
          label="Quick actions"
          onClick={() => setQuick(!quickOpen)}
          aria-haspopup="menu"
          aria-expanded={quickOpen}
        >
          <Plus size={20} weight="bold" className={cx('transition-transform', quickOpen && 'rotate-45')} />
        </IconButton>
        <PrivateChatButton />
        <form
          className="flex min-w-0 flex-1"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <label className="sr-only" htmlFor="ask-input">
            Ask {name}
          </label>
          <input
            ref={inputRef}
            id="ask-input"
            data-bar-field=""
            value={text}
            readOnly={send.isPending}
            onChange={(e) => {
              setText(e.target.value);
              setViaVoice(false);
            }}
            placeholder={`Ask ${name}`}
            autoComplete="off"
            enterKeyHint="send"
            className="h-10 min-w-0 flex-1 bg-transparent px-1 text-[16px] text-ink outline-none placeholder:truncate placeholder:text-ink-3"
          />
        </form>
        <VoiceInput
          onTranscript={(t, mode) => {
            if (mode === 'hold') submit(t, true);
            else {
              setText((cur) => (cur ? `${cur} ${t}` : t));
              setViaVoice(true);
              inputRef.current?.focus();
            }
          }}
        />
        <IconButton
          label="Send"
          tone="accent"
          disabled={!text.trim() || send.isPending}
          onClick={() => submit()}
          className={cx(!text.trim() && 'bg-accent-soft text-ink-3')}
        >
          {send.isPending ? <Spinner size={16} /> : <ArrowUp size={18} weight="bold" />}
        </IconButton>
      </AskCapsule>
    </div>
  );
}
