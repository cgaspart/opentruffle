import { CheckCircle, Info, WarningCircle, X } from '@phosphor-icons/react';
import { useNavigate } from '@tanstack/react-router';
import { AnimatePresence, motion } from 'motion/react';
import { useEffect } from 'react';
import { type Toast, useToastStore } from '../../lib/toast';
import { cx } from './cx';

function ToastItem({ t }: { t: Toast }) {
  const dismiss = useToastStore((s) => s.dismiss);
  const navigate = useNavigate();
  useEffect(() => {
    if (!Number.isFinite(t.ttl)) return;
    const h = setTimeout(() => dismiss(t.id), t.ttl);
    return () => clearTimeout(h);
  }, [t.id, t.ttl, dismiss]);
  const Icon = t.tone === 'error' ? WarningCircle : t.tone === 'success' ? CheckCircle : Info;
  const open = () => {
    if (!t.link) return;
    dismiss(t.id);
    const url = new URL(t.link, window.location.origin);
    if (url.origin === window.location.origin) void navigate({ href: `${url.pathname}${url.search}${url.hash}` });
  };
  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: -16, scale: 0.97 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: -10, transition: { duration: 0.15 } }}
      transition={{ type: 'spring', stiffness: 500, damping: 36 }}
      role={t.tone === 'error' ? 'alert' : 'status'}
      className="glass-strong pointer-events-auto flex w-[min(420px,calc(100vw-max(24px,env(safe-area-inset-left)+env(safe-area-inset-right))))] items-start gap-3 rounded-[22px] py-3 pr-0.5 pl-4"
    >
      <Icon
        size={20}
        weight="fill"
        className={cx(
          'mt-0.5 shrink-0',
          t.tone === 'error' ? 'text-stop' : t.tone === 'success' ? 'text-go' : 'text-accent',
        )}
      />
      <div className="min-w-0 flex-1">
        {t.link ? (
          <button type="button" onClick={open} className="text-left font-medium text-ink hover:underline">
            {t.title}
          </button>
        ) : (
          <p className="font-medium text-ink">{t.title}</p>
        )}
        {t.body ? <p className="mt-0.5 text-[13.5px] text-ink-2">{t.body}</p> : null}
        {t.action ? (
          <button
            type="button"
            className="mt-1.5 text-[13.5px] font-medium text-accent hover:underline"
            onClick={() => {
              t.action?.run();
              dismiss(t.id);
            }}
          >
            {t.action.label}
          </button>
        ) : null}
      </div>
      <button
        type="button"
        aria-label="Dismiss"
        onClick={() => dismiss(t.id)}
        className="-my-[11px] grid size-11 shrink-0 place-items-center rounded-full text-ink-3 hover:bg-accent-soft hover:text-ink"
      >
        <X size={15} />
      </button>
    </motion.div>
  );
}

export function Toaster() {
  const toasts = useToastStore((s) => s.toasts);
  return (
    <div
      aria-live="polite"
      className="safe-top safe-x pointer-events-none fixed inset-x-0 top-0 z-[60] flex flex-col items-center gap-2"
    >
      <AnimatePresence initial={false}>
        {toasts.map((t) => (
          <ToastItem key={t.id} t={t} />
        ))}
      </AnimatePresence>
    </div>
  );
}
