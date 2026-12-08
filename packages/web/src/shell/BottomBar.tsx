import { ArrowUp, DotsNine, GearSix, House, Plus } from '@phosphor-icons/react';
import { Link, useMatches, useNavigate } from '@tanstack/react-router';
import { type ReactNode, useRef, useState } from 'react';
import { IconButton } from '../components/ui/Button';
import { cx } from '../components/ui/cx';
import { useAssistantName } from '../lib/auth';
import { MAIN_THREAD_ID, useSendMessage } from '../lib/convo';
import { useKeyboardInset } from '../lib/keyboard';
import { useUiStore } from '../lib/stores';
import { errorMessage, toast } from '../lib/toast';
import { VoiceInput } from '../views/convo/VoiceInput';
import { QuickMenu } from './QuickMenu';

const roundLink =
  'glass inline-flex size-12 shrink-0 items-center justify-center rounded-full text-ink transition-transform duration-150 hover:bg-glass-strong active:scale-[0.92]';

/**
 * Bottom bar frame (§5.2): Map (or Home, on the Map) on the left, the Ask bar in the centre,
 * Settings on the right. Views that need a richer centre (Convo's composer) pass their own.
 */
export function BottomBarFrame({ children, above }: { children: ReactNode; above?: ReactNode }) {
  const matches = useMatches();
  const left = matches.reduce<'map' | 'home'>((acc, m) => m.staticData?.leftIcon ?? acc, 'map');
  // Stay above the on-screen keyboard where the browser does not resize the layout for it (iOS).
  useKeyboardInset();
  return (
    <div
      className="pointer-events-none fixed inset-x-0 bottom-[var(--keyboard-inset,0px)] z-30"
      data-testid="bottom-bar"
    >
      <div className="h-10 bg-gradient-to-b from-transparent to-[color-mix(in_oklab,var(--canvas)_70%,transparent)]" />
      <div className="safe-bottom bg-[color-mix(in_oklab,var(--canvas)_70%,transparent)] px-3">
        <div className="pointer-events-auto mx-auto flex max-w-[820px] flex-col gap-2">
          {above}
          <nav aria-label="Main" className="flex items-end gap-2 sm:gap-3">
            {left === 'home' ? (
              <Link to="/" aria-label="Home" title="Home" className={roundLink}>
                <House size={20} weight="duotone" />
              </Link>
            ) : (
              <Link to="/map" aria-label="Map" title="Map" className={roundLink}>
                <DotsNine size={22} weight="bold" />
              </Link>
            )}
            <div className="min-w-0 flex-1">{children}</div>
            <Link to="/settings" aria-label="Settings" title="Settings" className={roundLink}>
              <GearSix size={21} weight="duotone" />
            </Link>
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
    if (!t) return;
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
        <IconButton label="Quick actions" onClick={() => setQuick(!quickOpen)} pressed={quickOpen}>
          <Plus size={20} weight="bold" className={cx('transition-transform', quickOpen && 'rotate-45')} />
        </IconButton>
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
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setViaVoice(false);
            }}
            placeholder={`Ask ${name}`}
            autoComplete="off"
            enterKeyHint="send"
            className="h-10 min-w-0 flex-1 bg-transparent px-1 text-[16px] text-ink outline-none placeholder:text-ink-3"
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
          <ArrowUp size={18} weight="bold" />
        </IconButton>
      </AskCapsule>
    </div>
  );
}
