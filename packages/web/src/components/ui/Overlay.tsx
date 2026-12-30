import { X } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { type KeyboardEvent as ReactKeyboardEvent, type ReactNode, useCallback, useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { IconButton } from './Button';
import { cx } from './cx';

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])';

/** A combobox or menu button whose popup is showing: Escape is for the popup. */
const OPEN_POPUP = '[role="combobox"][aria-expanded="true"],[aria-haspopup][aria-expanded="true"]';

/** The modals that are open, oldest first. Only the last one answers Escape and holds Tab. */
const openModals: string[] = [];
const isTopModal = (id: string) => openModals[openModals.length - 1] === id;

/**
 * Esc to close (when dismissible), Tab cycles inside, focus restored on close. Returns the key
 * handler for the modal's panel.
 *
 * Escape goes to the innermost thing that wants it. Pressed inside the panel it reaches React
 * first, so a control in the dialog can take it (`preventDefault()`), and the panel's handler
 * closes the dialog only when none did and no popup is open on the focused control. Pressed
 * anywhere else, the top modal answers on the document, ahead of the page. Either way the key
 * stops there: the page beneath a modal never sees it, and neither does a modal under this one.
 */
export function useModalFocus(
  open: boolean,
  ref: React.RefObject<HTMLElement | null>,
  onClose: () => void,
  dismissible: boolean,
): (e: ReactKeyboardEvent) => void {
  const id = useId();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const dismissRef = useRef(dismissible);
  dismissRef.current = dismissible;
  useEffect(() => {
    if (!open) return;
    const prev = document.activeElement as HTMLElement | null;
    const el = ref.current;
    openModals.push(id);
    const t = setTimeout(() => {
      // A quick tap can already have focused a field as the panel opens. Moving focus to
      // the first button at that point would send the next Enter to the wrong action.
      if (!isTopModal(id) || el?.contains(document.activeElement)) return;
      // The first field or button of the content, not the dialog's own close button.
      const target =
        el?.querySelector<HTMLElement>('[data-autofocus]') ??
        [...(el?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])].find((x) => !x.hasAttribute('data-dialog-close')) ??
        el;
      target?.focus({ preventScroll: true });
    }, 30);
    const onKey = (e: KeyboardEvent) => {
      if (!isTopModal(id)) return;
      if (e.key === 'Escape') {
        // Inside the panel the key is left for React (the handler below).
        if (el?.contains(e.target as globalThis.Node | null)) return;
        e.stopPropagation();
        if (dismissRef.current) closeRef.current();
      } else if (e.key === 'Tab' && el) {
        const items = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.offsetParent !== null);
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
    document.addEventListener('keydown', onKey, true);
    return () => {
      clearTimeout(t);
      document.removeEventListener('keydown', onKey, true);
      const at = openModals.lastIndexOf(id);
      if (at >= 0) openModals.splice(at, 1);
      prev?.focus?.({ preventScroll: true });
    };
  }, [open, ref, id]);

  return useCallback(
    (e: ReactKeyboardEvent) => {
      if (e.key !== 'Escape' || !isTopModal(id)) return;
      if (e.defaultPrevented) {
        // A control inside took the key. It still goes no further than this modal.
        e.stopPropagation();
        return;
      }
      const popup = (e.target as Element).closest?.(OPEN_POPUP);
      if (popup && ref.current?.contains(popup)) return;
      e.stopPropagation();
      if (dismissRef.current) closeRef.current();
    },
    [id, ref],
  );
}

interface OverlayProps {
  open: boolean;
  onClose: () => void;
  title: string;
  /** Visually hide the title (it still labels the dialog). */
  hideTitle?: boolean;
  /** Whether Escape or clicking the backdrop closes the dialog (default true). */
  dismissible?: boolean;
  children: ReactNode;
  className?: string;
}

interface DialogProps extends OverlayProps {
  /**
   * Where the dialog shows its own Close button. On a phone a dialog is a bottom sheet that can
   * fill the screen, with only a strip of backdrop left to tap, so a dismissible one always has
   * the button there (`phone`, the default). `always` keeps it on wide screens too, for a dialog
   * whose content has no button that closes it.
   */
  closeButton?: 'phone' | 'always';
}

export function Dialog({
  open,
  onClose,
  title,
  hideTitle,
  dismissible = true,
  closeButton = 'phone',
  children,
  className,
}: DialogProps) {
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();
  const reduce = useReducedMotion();
  const onKeyDown = useModalFocus(open, ref, onClose, dismissible);
  if (typeof document === 'undefined') return null;
  return createPortal(
    <AnimatePresence>
      {open && (
        <div className="fixed inset-x-0 top-0 bottom-[var(--keyboard-inset,0px)] z-50 flex items-end justify-center pt-[max(0.75rem,env(safe-area-inset-top))] pr-[max(0.75rem,env(safe-area-inset-right))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] sm:items-center sm:pt-[max(1.5rem,env(safe-area-inset-top))] sm:pr-[max(1.5rem,env(safe-area-inset-right))] sm:pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:pl-[max(1.5rem,env(safe-area-inset-left))] [@media(max-height:680px)]:pt-[max(0.75rem,env(safe-area-inset-top))] [@media(max-height:680px)]:pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <motion.div
            className="absolute inset-0 bg-[var(--veil)] backdrop-blur-[2px]"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={dismissible ? onClose : undefined}
          />
          <motion.div
            ref={ref}
            role="dialog"
            aria-modal="true"
            aria-labelledby={id}
            tabIndex={-1}
            onKeyDown={onKeyDown}
            className={cx(
              'glass-strong relative max-h-full w-full max-w-md overflow-y-auto overscroll-contain rounded-[28px] p-5 outline-none sm:p-6',
              className,
            )}
            initial={reduce ? { opacity: 0 } : { opacity: 0, y: 24, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reduce ? { opacity: 0 } : { opacity: 0, y: 12, scale: 0.98 }}
            transition={{ type: 'spring', stiffness: 420, damping: 34 }}
          >
            {dismissible ? (
              // A row of no height in the panel's top corner, 6px out into the padding: it takes
              // no room in the flow and stays put while a tall sheet scrolls (a sticky offset
              // counts from inside the panel's padding, so -6px is also where it rests).
              <div
                className={cx(
                  'pointer-events-none sticky -top-1.5 z-10 -mt-1.5 mb-1.5 flex h-0 justify-end',
                  closeButton === 'phone' && 'dialog-close-compact',
                )}
              >
                <IconButton
                  label="Close"
                  size="sm"
                  tone="glass"
                  onClick={onClose}
                  className="pointer-events-auto -mr-1.5"
                  data-dialog-close=""
                  data-testid="dialog-close"
                >
                  <X size={14} weight="bold" />
                </IconButton>
              </div>
            ) : null}
            <h2
              id={id}
              className={cx(
                'mb-4 font-serif text-[22px] leading-tight',
                hideTitle && 'sr-only',
                // Room for the Close button beside the title.
                dismissible && (closeButton === 'always' ? 'pr-10' : 'dialog-title-compact'),
              )}
            >
              {title}
            </h2>
            {children}
          </motion.div>
        </div>
      )}
    </AnimatePresence>,
    document.body,
  );
}

export function Drawer({
  open,
  onClose,
  title,
  hideTitle,
  dismissible = true,
  children,
  className,
  side = 'left',
}: OverlayProps & { side?: 'left' | 'right' }) {
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();
  const reduce = useReducedMotion();
  const onKeyDown = useModalFocus(open, ref, onClose, dismissible);
  if (typeof document === 'undefined') return null;
  const offset = side === 'left' ? '-104%' : '104%';
  return createPortal(
    <AnimatePresence>
      {open && (
        <div className="fixed inset-0 z-50">
          <motion.div
            className="absolute inset-0 bg-[var(--veil)]"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={dismissible ? onClose : undefined}
          />
          <motion.div
            ref={ref}
            role="dialog"
            aria-modal="true"
            aria-labelledby={id}
            tabIndex={-1}
            onKeyDown={onKeyDown}
            className={cx(
              'glass-strong safe-top safe-bottom absolute top-0 bottom-0 flex w-[min(380px,calc(100vw-max(48px,env(safe-area-inset-left)+env(safe-area-inset-right))))] flex-col outline-none',
              side === 'left' ? 'safe-left left-0 rounded-r-[28px]' : 'safe-right right-0 rounded-l-[28px]',
              className,
            )}
            initial={reduce ? { opacity: 0 } : { x: offset }}
            animate={reduce ? { opacity: 1 } : { x: 0 }}
            exit={reduce ? { opacity: 0 } : { x: offset }}
            transition={{ type: 'spring', stiffness: 380, damping: 38 }}
          >
            <h2 id={id} className={cx('px-5 pt-3 pb-2 font-serif text-[22px]', hideTitle && 'sr-only')}>
              {title}
            </h2>
            {children}
          </motion.div>
        </div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
