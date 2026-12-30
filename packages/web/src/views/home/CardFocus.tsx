import type { Card } from '@opentruffle/shared';
import { ArrowsOutSimple, ChatsCircle, X } from '@phosphor-icons/react';
import { Link } from '@tanstack/react-router';
import { motion, useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { buttonClass, IconButton } from '../../components/ui/Button';
import { useAssistantName } from '../../lib/auth';
import { isTouchPrimary } from '../../lib/platform';
import { CardView } from './Card';
import { CardAskBar, type CardAskBarHandle } from './CardAskBar';
import { MiniThread } from './MiniThread';

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])';

/** Distance from the bottom (px) within which new content keeps the view pinned to the end. */
const STICK_PX = 140;

/**
 * Return focus after the focus layer closes. The element that opened it is usually the card's
 * title button, which the canvas swapped for a placeholder while the card was lifted out, so it
 * is gone: focus the card's button again by id once the canvas shows the card. Focus the person
 * moved elsewhere in the meantime is left alone.
 */
function restoreFocus(cardId: string, prev: HTMLElement | null, dialogEl: HTMLElement | null): void {
  const stray = () => {
    const a = document.activeElement;
    return !a || a === document.body || (dialogEl?.contains(a) ?? false) || !a.isConnected;
  };
  const attempt = (): boolean => {
    if (!stray()) return true;
    // `prev` is often <body>: the canvas removed the opener in the same commit that mounted this.
    if (prev?.isConnected && prev !== document.body && !dialogEl?.contains(prev)) {
      prev.focus({ preventScroll: true });
      return true;
    }
    const target = document.querySelector<HTMLElement>(
      `[data-testid="card-canvas"] [data-card-id="${CSS.escape(cardId)}"] [data-testid="card-open"]`,
    );
    if (!target) return false;
    target.focus({ preventScroll: true });
    return true;
  };
  if (attempt()) return;
  // The canvas may re-render the card a frame later (its exit and layout animations).
  let tries = 0;
  const again = () => {
    if (attempt() || ++tries >= 10) return;
    requestAnimationFrame(again);
  };
  requestAnimationFrame(again);
}

/**
 * A focused card (§5.3): lifted out of the canvas (a shared-layout animation from its spot),
 * enlarged, with an Ask bar and a conversation beside or below the card.
 * Escape, the close button or a click on the veil put it back.
 */
export function CardFocus({
  card,
  removedNote,
  onClose,
  onDismiss,
}: {
  card: Card;
  /** Set when the card left Home while open (dismissed elsewhere, expired, done). */
  removedNote: string | null;
  onClose: () => void;
  onDismiss: (card: Card) => void;
}) {
  const reduce = useReducedMotion() || isTouchPrimary();
  const name = useAssistantName();
  const [threadId, setThreadId] = useState<number | null>(card.thread_id);
  const scroller = useRef<HTMLDivElement>(null);
  const replies = useRef<HTMLDivElement>(null);
  const messages = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const askRef = useRef<CardAskBarHandle>(null);
  const stick = useRef(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (card.thread_id !== null) setThreadId((cur) => cur ?? card.thread_id);
  }, [card.thread_id]);

  // A tap is often just to read the card. Leave the keyboard closed until the person taps Ask.
  const cardId = card.id;
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    const dialogEl = dialog.current;
    if (isTouchPrimary()) closeButton.current?.focus({ preventScroll: true });
    else askRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (e.defaultPrevented) return;
        e.stopPropagation();
        closeRef.current();
      } else if (e.key === 'Tab' && dialog.current) {
        const items = [...dialog.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
          (x) => x.offsetParent !== null,
        );
        if (items.length === 0) return;
        const first = items[0]!;
        const last = items[items.length - 1]!;
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey);
    const { overflow } = document.body.style;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = overflow;
      restoreFocus(cardId, prev, dialogEl);
    };
  }, [cardId]);

  // At narrow widths the card and conversation scroll together. On wide screens each has its
  // own pane. The outer scroller becomes display:contents, without moving or remounting inputs.
  const scrollToReply = useCallback(() => {
    const el = scroller.current?.clientHeight ? scroller.current : replies.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);
  useLayoutEffect(() => {
    const outer = scroller.current;
    const inner = replies.current;
    const content = messages.current;
    if (!outer || !inner || !content) return;
    const onScroll = (e: Event) => {
      const el = e.currentTarget as HTMLElement;
      if (el.clientHeight) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_PX;
    };
    const ro = new ResizeObserver(() => {
      if (stick.current) scrollToReply();
    });
    for (const el of [inner, outer]) {
      el.addEventListener('scroll', onScroll, { passive: true });
      ro.observe(el);
    }
    ro.observe(content);
    return () => {
      outer.removeEventListener('scroll', onScroll);
      inner.removeEventListener('scroll', onScroll);
      ro.disconnect();
    };
  }, [scrollToReply]);

  const titleId = `focus-title-${card.id}`;

  return createPortal(
    <div
      ref={dialog}
      className="fixed inset-x-0 top-0 bottom-[var(--keyboard-inset,0px)] z-40"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      data-testid="card-focus"
      data-card-id={card.id}
    >
      <motion.div
        className="card-focus-backdrop absolute inset-0"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: reduce ? 0 : 0.22 }}
        aria-hidden="true"
      />
      {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: clicking the veil closes; Escape and the Close button are the keyboard path */}
      <div
        className="safe-top safe-bottom safe-x relative h-full"
        onClick={(e) => {
          if (e.target === e.currentTarget || e.target === scroller.current) onClose();
        }}
      >
        <div className="card-focus-layout mx-auto grid h-full grid-rows-[auto_minmax(0,1fr)_auto] gap-y-2">
          <div className="col-span-full flex items-center justify-between gap-2">
            <IconButton ref={closeButton} label="Close" tone="glass" onClick={onClose} data-testid="card-focus-close">
              <X size={18} weight="bold" />
            </IconButton>
            <h2 id={titleId} className="sr-only">
              {card.title}
            </h2>
            {threadId !== null ? (
              <Link
                to="/convo/$threadId"
                params={{ threadId: String(threadId) }}
                className={buttonClass('quiet', 'sm')}
                data-testid="open-in-convo"
              >
                <ArrowsOutSimple size={14} weight="bold" /> Open in Convo
              </Link>
            ) : null}
          </div>
          <div ref={scroller} className="card-focus-scroll overflow-y-auto overscroll-contain">
            <div className="card-focus-detail min-w-0">
              <motion.div
                layoutId={reduce ? undefined : `card-${card.id}`}
                transition={{ type: 'spring', stiffness: 380, damping: 36 }}
              >
                <CardView card={card} focused onDismiss={onDismiss} />
              </motion.div>
              {removedNote ? (
                <p className="mt-3 text-center text-[13px] text-ink-2" role="status" data-testid="card-removed-note">
                  {removedNote}
                </p>
              ) : null}
            </div>
            <div ref={replies} className="card-focus-replies min-w-0">
              <div ref={messages}>
                {threadId !== null ? (
                  <MiniThread threadId={threadId} />
                ) : (
                  <div className="card-focus-hint mx-auto max-w-[34ch] px-1 text-center text-[14px] text-ink-2">
                    <ChatsCircle size={30} weight="duotone" className="mx-auto mb-2 hidden text-accent" />
                    Ask {name} about this card. Your conversation stays with it.
                  </div>
                )}
              </div>
            </div>
          </div>
          <div className="card-focus-ask min-w-0" data-testid="card-focus-bar">
            <CardAskBar
              ref={askRef}
              cardId={card.id}
              cardTitle={card.title}
              disabled={removedNote !== null}
              onAsked={(id) => {
                setThreadId(id);
                stick.current = true;
                requestAnimationFrame(scrollToReply);
              }}
            />
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
