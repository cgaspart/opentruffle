import { ArrowClockwise, ShieldCheck, WarningCircle } from '@phosphor-icons/react';
import type { UseQueryResult } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { isValidElement, type ReactNode, type SelectHTMLAttributes, useEffect, useId, useRef, useState } from 'react';
import { Button } from '../../components/ui/Button';
import { cx } from '../../components/ui/cx';
import { Dialog } from '../../components/ui/Overlay';
import { Spinner } from '../../components/ui/Spinner';
import { errorMessage } from '../../lib/toast';

/**
 * Building blocks shared by every Settings section: panels on the glass canvas, labelled rows,
 * switches, selects, segmented choices, confirmation dialogs and query loading/error states.
 */

export function SectionHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="mb-5 flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        <h1 className="font-serif text-[32px] leading-[1.08] tracking-[-0.015em] text-ink sm:text-[36px]">{title}</h1>
        {description ? <p className="mt-1.5 max-w-[60ch] text-[15px] text-ink-2">{description}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
    </header>
  );
}

export function Panel({
  id: panelId,
  title,
  description,
  actions,
  children,
  className,
  testId,
}: {
  id?: string;
  title?: string;
  description?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
  testId?: string;
}) {
  const headingId = useId();
  return (
    <section
      id={panelId}
      aria-labelledby={title ? headingId : undefined}
      data-testid={testId}
      className={cx('glass mb-4 scroll-mt-24 rounded-[24px] px-4 py-4 sm:px-5', className)}
    >
      {title || actions ? (
        <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            {title ? (
              <h2 id={headingId} className="text-[16px] font-semibold tracking-[-0.01em] text-ink">
                {title}
              </h2>
            ) : null}
            {description ? <p className="mt-0.5 text-[13.5px] text-ink-3">{description}</p> : null}
          </div>
          {actions ? <div className="flex shrink-0 flex-wrap gap-2">{actions}</div> : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

/**
 * A labelled setting: text on the left, its control on the right. On narrow screens the control
 * goes under the text, except a lone switch, which stays beside its label.
 */
export function Row({
  label,
  hint,
  children,
  htmlFor,
  stack = false,
}: {
  label: ReactNode;
  hint?: ReactNode;
  children?: ReactNode;
  htmlFor?: string;
  stack?: boolean;
}) {
  const beside = !stack && isValidElement(children) && children.type === Switch;
  return (
    <div
      className={cx(
        'flex gap-3 border-line py-3 first:pt-0 last:pb-0 [&+&]:border-t',
        stack
          ? 'flex-col'
          : beside
            ? 'items-center justify-between'
            : 'flex-col sm:flex-row sm:items-center sm:justify-between',
      )}
    >
      <div className={cx('min-w-0 sm:max-w-[58%]', beside && 'flex-1')}>
        {htmlFor ? (
          <label htmlFor={htmlFor} className="text-[14.5px] font-medium text-ink">
            {label}
          </label>
        ) : (
          <div className="text-[14.5px] font-medium text-ink">{label}</div>
        )}
        {hint ? <div className="mt-0.5 text-[13px] text-ink-3">{hint}</div> : null}
      </div>
      {children !== undefined ? <div className="flex shrink-0 flex-wrap items-center gap-2">{children}</div> : null}
    </div>
  );
}

export function Switch({
  checked,
  onChange,
  label,
  disabled,
  id,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
  id?: string;
}) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx(
        // The track is 28px high; `after` extends what can be tapped to 44px.
        'relative inline-flex h-7 w-12 shrink-0 items-center rounded-full border border-line transition-colors duration-200 after:absolute after:-inset-2 disabled:opacity-50',
        checked ? 'bg-accent' : 'bg-line-strong',
      )}
    >
      <span
        aria-hidden="true"
        className={cx(
          'inline-block size-5 rounded-full bg-white shadow-[0_1px_4px_rgb(0_0_0/0.25)] transition-transform duration-200 ease-[var(--ease-out-quint)]',
          checked ? 'translate-x-[22px]' : 'translate-x-[3px]',
        )}
      />
    </button>
  );
}

const fieldClass =
  'h-11 rounded-2xl border border-line bg-glass-strong px-3.5 text-ink outline-none transition-[border,box-shadow] focus:border-accent focus:shadow-[0_0_0_4px_var(--accent-soft)] disabled:opacity-60';

export function inputClass(extra?: string): string {
  return cx(fieldClass, extra);
}

export function Select({
  options,
  className,
  ...rest
}: SelectHTMLAttributes<HTMLSelectElement> & { options: readonly { value: string; label: string }[] }) {
  return (
    <select className={cx(fieldClass, 'pr-8', className)} {...rest}>
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

/** A small radio group drawn as pills. */
export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (v: T) => void;
  disabled?: boolean;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex flex-wrap gap-1 rounded-full bg-accent-soft p-1">
      {options.map((o) => (
        // biome-ignore lint/a11y/useSemanticElements: a segmented control styled as pills
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          disabled={disabled}
          onClick={() => onChange(o.value)}
          className={cx(
            'h-8 rounded-full px-3 text-[13.5px] font-medium transition-colors disabled:opacity-50',
            o.value === value
              ? 'bg-glass-strong text-ink shadow-[0_1px_4px_rgb(0_0_0/0.08)]'
              : 'text-ink-2 hover:text-ink',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function TimeInput({
  value,
  onChange,
  label,
  disabled,
}: {
  value: string;
  onChange: (v: string) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <input
      type="time"
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      className={inputClass('w-[8.5rem] tabular-nums')}
      step={60}
    />
  );
}

export type Tone = 'go' | 'warn' | 'stop' | 'muted' | 'accent';

const TONES: Record<Tone, string> = {
  go: 'bg-go-soft text-go',
  warn: 'bg-[color-mix(in_oklab,var(--amber)_22%,transparent)] text-[color-mix(in_oklab,var(--amber)_50%,var(--ink))]',
  stop: 'bg-stop-soft text-stop',
  muted: 'bg-accent-soft text-ink-2',
  accent: 'bg-accent-soft text-accent',
};

export function Badge({
  tone = 'muted',
  children,
  className,
}: {
  tone?: Tone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cx(
        'inline-flex h-6 shrink-0 items-center gap-1 rounded-full px-2.5 text-[12px] font-medium whitespace-nowrap',
        TONES[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

export function EmptyState({ title, body, children }: { title: string; body?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-start gap-2 rounded-[20px] border border-dashed border-line-strong px-4 py-5">
      <p className="text-[15px] font-medium text-ink">{title}</p>
      {body ? <p className="text-[13.5px] text-ink-3">{body}</p> : null}
      {children}
    </div>
  );
}

export function ErrorNote({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <div role="alert" className="flex items-start gap-3 rounded-[20px] bg-stop-soft px-4 py-3 text-stop">
      <WarningCircle size={20} weight="fill" className="mt-0.5 shrink-0" />
      <div className="min-w-0 flex-1 text-[14px]">{errorMessage(error)}</div>
      {onRetry ? (
        <Button size="sm" variant="ghost" icon={<ArrowClockwise size={14} />} onClick={onRetry}>
          Retry
        </Button>
      ) : null}
    </div>
  );
}

/** Loading → spinner; error → retryable note; data → children(data). */
export function Loaded<T>({
  query,
  children,
  label = 'Loading',
}: {
  query: UseQueryResult<T>;
  children: (data: T) => ReactNode;
  label?: string;
}) {
  if (query.data !== undefined) return <>{children(query.data)}</>;
  if (query.isError) return <ErrorNote error={query.error} onRetry={() => void query.refetch()} />;
  return (
    <div className="flex items-center gap-2 py-3 text-[14px] text-ink-3" role="status">
      <Spinner size={16} /> {label}…
    </div>
  );
}

/**
 * Settings dialogs can be taller than a phone or unfolded-landscape screen (the schedule builder,
 * install prompts). Keep them bounded to the dialog container (which already subtracts safe areas
 * and the on-screen keyboard) and scroll within.
 */
export const SCROLL_DIALOG = 'max-h-full overflow-y-auto overscroll-contain';

/** A confirmation dialog for destructive or consequential actions. */
export function ConfirmDialog({
  open,
  onClose,
  title,
  body,
  confirmLabel,
  tone = 'stop',
  onConfirm,
  busy,
  children,
  confirmDisabled,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  body?: ReactNode;
  confirmLabel: string;
  tone?: 'stop' | 'primary';
  onConfirm: () => void;
  busy?: boolean;
  children?: ReactNode;
  confirmDisabled?: boolean;
}) {
  return (
    <Dialog open={open} onClose={onClose} title={title} className={SCROLL_DIALOG}>
      <div className="flex flex-col gap-4">
        {body ? <div className="text-[15px] text-ink-2">{body}</div> : null}
        {children}
        <div className="flex justify-end gap-2">
          {/* A destructive dialog opens on Cancel, so a stray Enter or Space loses nothing. */}
          <Button variant="ghost" onClick={onClose} data-autofocus={tone === 'stop' ? true : undefined}>
            Cancel
          </Button>
          <Button
            variant={tone === 'stop' ? 'stop' : 'primary'}
            loading={busy}
            disabled={confirmDisabled}
            onClick={onConfirm}
            data-autofocus={tone === 'stop' ? undefined : true}
          >
            {confirmLabel}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

/** `[open, show, hide]` for dialogs keyed by a value (the item being edited). */
export function useDialogState<T>(): [T | null, (v: T) => void, () => void] {
  const [value, setValue] = useState<T | null>(null);
  return [value, setValue, () => setValue(null)];
}

/**
 * Put text on the clipboard; resolves to whether it worked. `navigator.clipboard` exists only on
 * secure origins, and the box is often opened over plain http on the home network, so this falls
 * back to copying a selection.
 */
export async function copyText(value: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // Not allowed here: try the selection copy.
  }
  try {
    const focused = document.activeElement as HTMLElement | null;
    const el = document.createElement('textarea');
    el.value = value;
    el.readOnly = true;
    el.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand('copy');
    el.remove();
    focused?.focus?.({ preventScroll: true });
    return ok;
  } catch {
    return false;
  }
}

export type CopyState = 'idle' | 'copied' | 'failed';

/** What a copy button says in each state. */
export const COPY_LABEL: Record<CopyState, string> = { idle: 'Copy', copied: 'Copied', failed: 'Could not copy' };

/** `[state, copy]` for a copy button: the state says "copied" or "failed" for a moment. */
export function useCopy(): [CopyState, (value: string) => void] {
  const [state, setState] = useState<CopyState>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = (value: string) => {
    void copyText(value).then((ok) => {
      setState(ok ? 'copied' : 'failed');
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setState('idle'), 1800);
    });
  };
  return [state, copy];
}

/** Text that can be copied with one tap (API keys, URLs). */
export function CopyField({ value, label }: { value: string; label: string }) {
  const [state, copy] = useCopy();
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className="sr-only">{label}</span>
      <code className="min-w-0 flex-1 truncate rounded-xl bg-accent-soft px-3 py-2 font-mono text-[13px] text-ink select-all">
        {value}
      </code>
      <Button size="sm" onClick={() => copy(value)}>
        {COPY_LABEL[state]}
      </Button>
    </div>
  );
}

/** "Off while air-gap is on", with the way back to the switch (Settings → Privacy). */
export function AirgapNote({ children, testId = 'airgap-note' }: { children?: ReactNode; testId?: string }) {
  return (
    <p
      className="flex items-start gap-2 rounded-[16px] bg-accent-soft px-3 py-2 text-[13.5px] text-ink-2"
      data-testid={testId}
    >
      <ShieldCheck size={17} weight="duotone" className="mt-0.5 shrink-0 text-accent" />
      <span>
        {children ?? 'Off while air-gap is on.'}{' '}
        <Link to="/settings/$section" params={{ section: 'privacy' }} className="text-accent underline">
          Air-gap settings
        </Link>
      </span>
    </p>
  );
}
