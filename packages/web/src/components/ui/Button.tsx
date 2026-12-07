import { type ButtonHTMLAttributes, forwardRef, type ReactNode } from 'react';
import { cx } from './cx';
import { Spinner } from './Spinner';

type Variant = 'primary' | 'quiet' | 'ghost' | 'go' | 'stop';
type Size = 'sm' | 'md' | 'lg';

const variants: Record<Variant, string> = {
  primary: 'bg-accent text-accent-ink hover:brightness-110 active:brightness-95 shadow-[0_6px_18px_-8px_var(--accent)]',
  quiet: 'glass text-ink hover:bg-glass-strong',
  ghost: 'text-ink-2 hover:text-ink hover:bg-accent-soft',
  go: 'bg-go text-white hover:brightness-110 dark:text-canvas',
  stop: 'bg-stop-soft text-stop hover:bg-stop hover:text-white',
};

const sizes: Record<Size, string> = {
  sm: 'h-8 px-3 text-[13px] gap-1.5',
  md: 'h-10 px-4 text-[14.5px] gap-2',
  lg: 'h-12 px-5 text-[15.5px] gap-2',
};

const base =
  'inline-flex select-none items-center justify-center rounded-full font-medium tracking-[-0.005em] transition-[background,filter,transform,color] duration-150 active:scale-[0.97] disabled:opacity-50 disabled:active:scale-100';

/** Button styling for links (`<Link className={buttonClass('primary')}>`). */
export function buttonClass(variant: Variant = 'quiet', size: Size = 'md', className?: string): string {
  return cx(base, variants[variant], sizes[size], className);
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  loading?: boolean;
  icon?: ReactNode;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'quiet', size = 'md', loading = false, icon, className, children, disabled, type = 'button', ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={buttonClass(variant, size, className)}
      {...rest}
    >
      {loading ? <Spinner size={14} /> : icon}
      {children}
    </button>
  );
});

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  label: string;
  size?: 'sm' | 'md' | 'lg';
  tone?: 'plain' | 'glass' | 'accent' | 'stop';
  pressed?: boolean;
}

const iconSizes = { sm: 'size-8', md: 'size-10', lg: 'size-12' };
const tones = {
  plain: 'text-ink-2 hover:text-ink hover:bg-accent-soft',
  glass: 'glass text-ink hover:bg-glass-strong',
  accent: 'bg-accent text-accent-ink hover:brightness-110',
  stop: 'bg-ink text-canvas hover:brightness-125',
};

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, size = 'md', tone = 'plain', pressed, className, children, type = 'button', ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      className={cx(
        'inline-flex shrink-0 select-none items-center justify-center rounded-full transition-[background,color,transform,filter] duration-150 active:scale-[0.92] disabled:opacity-40 disabled:active:scale-100',
        iconSizes[size],
        tones[tone],
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
});
