import type { Card } from '@opentruffle/shared';
import { ArrowsOutSimple, X } from '@phosphor-icons/react';
import { Link } from '@tanstack/react-router';
import { motion, useReducedMotion } from 'motion/react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { buttonClass, IconButton } from '../../components/ui/Button';
import { useAssistantName } from '../../lib/auth';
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
 * enlarged, with its Ask bar at the bottom and the card's mini-thread streaming below it.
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
  const reduce = useReducedMotion();
  const name = useAssistantName();
  const [threadId, setThreadId] = useState<number | null>(card.thread_id);
  const scroller = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const askRef = useRef<CardAskBarHandle>(null);
  const stick = useRef(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (card.thread_id !== null) setThreadId((cur) => cur ?? card.thread_id);
  }, [card.thread_id]);

  // Focus the Ask bar on open, trap Tab inside, Escape closes, focus returns on close.
  const cardId = card.id;
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    const dialogEl = dialog.current;
    const t = setTimeout(() => askRef.current?.focus(), 60);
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
      clearTimeout(t);
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = overflow;
      restoreFocus(cardId, prev, dialogEl);
    };
  }, [cardId]);

  // Keep the newest streamed text in view while the person has not scrolled away from it.
  useLayoutEffect(() => {
    const el = scroller.current;
    const col = column.current;
    if (!el || !col) return;
    const onScroll = () => {
      stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_PX;
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    const ro = new ResizeObserver(() => {
      if (stick.current) el.scrollTo({ top: el.scrollHeight });
    });
    ro.observe(col);
    return () => {
      el.removeEventListener('scroll', onScroll);
      ro.disconnect();
    };
  }, []);

  const titleId = `focus-title-${card.id}`;

  return createPortal(
    <div
      ref={dialog}
      className="fixed inset-0 z-40"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      data-testid="card-focus"
      data-card-id={card.id}
    >
      <motion.div
        className="absolute inset-0 bg-[color-mix(in_oklab,var(--canvas)_45%,transparent)] backdrop-blur-[14px]"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: reduce ? 0 : 0.22 }}
        aria-hidden="true"
      />
      {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: clicking the veil closes; Escape and the Close button are the keyboard path */}
      <div
        ref={scroller}
        className="no-scrollbar absolute inset-x-0 top-0 bottom-[var(--keyboard-inset,0px)] overflow-y-auto overscroll-contain"
        onClick={(e) => {
          if (e.target === e.currentTarget || e.target === column.current) onClose();
        }}
      >
        <div
          ref={column}
          className="safe-top mx-auto flex min-h-full w-full max-w-[640px] flex-col gap-4 pr-[max(0.75rem,env(safe-area-inset-right))] pb-[calc(env(safe-area-inset-bottom)+120px)] pl-[max(0.75rem,env(safe-area-inset-left))] sm:pr-[max(1rem,env(safe-area-inset-right))] sm:pl-[max(1rem,env(safe-area-inset-left))]"
        >
          <motion.div
            className="flex items-center justify-between gap-2 pt-1"
            initial={{ opacity: 0, y: -6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            transition={{ duration: reduce ? 0 : 0.2 }}
          >
            <IconButton label="Close" tone="glass" onClick={onClose} data-testid="card-focus-close">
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
          </motion.div>

          <motion.div
            layoutId={reduce ? undefined : `card-${card.id}`}
            transition={{ type: 'spring', stiffness: 380, damping: 36 }}
          >
            <CardView card={card} focused onDismiss={onDismiss} />
          </motion.div>

          {removedNote ? (
            <p className="text-center text-[13px] text-ink-3" role="status" data-testid="card-removed-note">
              {removedNote}
            </p>
          ) : null}

          {threadId !== null ? (
            <MiniThread threadId={threadId} />
          ) : (
            <motion.p
              className="px-1 text-center text-[13.5px] text-ink-3"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
            >
              Ask {name} anything about this card. The conversation stays with it.
            </motion.p>
          )}
        </div>
      </div>

      <motion.div
        className="safe-bottom safe-x pointer-events-none fixed inset-x-0 bottom-[var(--keyboard-inset,0px)]"
        data-testid="card-focus-bar"
        initial={reduce ? { opacity: 0 } : { opacity: 0, y: 16 }}
        animate={{ opacity: 1, y: 0 }}
        exit={reduce ? { opacity: 0 } : { opacity: 0, y: 16 }}
        transition={{ duration: reduce ? 0 : 0.22 }}
      >
        <div className="pointer-events-auto mx-auto max-w-[640px]">
          <CardAskBar
            ref={askRef}
            cardId={card.id}
            cardTitle={card.title}
            disabled={removedNote !== null}
            onAsked={(id) => {
              setThreadId(id);
              stick.current = true;
              requestAnimationFrame(() =>
                scroller.current?.scrollTo({
                  top: scroller.current.scrollHeight,
                  behavior: reduce ? 'auto' : 'smooth',
                }),
              );
            }}
          />
        </div>
      </motion.div>
    </div>,
    document.body,
  );
}
