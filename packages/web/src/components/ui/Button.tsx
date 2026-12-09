import { type ButtonHTMLAttributes, forwardRef, type ReactNode } from 'react';
import { cx } from './cx';
import { Spinner } from './Spinner';

type Variant = 'primary' | 'quiet' | 'ghost' | 'go' | 'stop';
type Size = 'sm' | 'md' | 'lg';

const variants: Record<Variant, string> = {
  primary: 'bg-accent text-accent-ink hover:brightness-110 active:brightness-95 shadow-[0_6px_18px_-8px_var(--accent)]',
  quiet: 'glass text-ink hover:bg-glass-strong',
  ghost: 'text-ink-2 hover:text-ink hover:bg-accent-soft',
  // `text-accent-ink` (white in light, near-black in dark) follows the app's theme; a `dark:` variant
  // would follow the OS setting instead and leave white text on the pale dark-theme fills.
  go: 'bg-go text-accent-ink hover:brightness-110',
  stop: 'bg-stop-soft text-stop hover:bg-stop hover:text-accent-ink',
};

const sizes: Record<Size, string> = {
  // 32px tall to look at. On touch screens an invisible area centred on it is 44px tall, so the
  // target grows without moving anything. The area has a height, not insets: insets count from
  // inside a border, and the quiet variant has one. It needs the button to be positioned, so a
  // caller that wants a small button absolute positions a wrapper instead.
  sm: "relative h-8 px-3 text-[13px] gap-1.5 [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:inset-x-0 [@media(pointer:coarse)]:after:top-1/2 [@media(pointer:coarse)]:after:h-11 [@media(pointer:coarse)]:after:-translate-y-1/2 [@media(pointer:coarse)]:after:content-['']",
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
// On touch screens the smaller sizes get an invisible hit area of 44px, centred, without changing
// layout. Sized, not inset, so it is 44px with a border (the glass tone) and without one.
const hit44 =
  "[@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:top-1/2 [@media(pointer:coarse)]:after:left-1/2 [@media(pointer:coarse)]:after:size-11 [@media(pointer:coarse)]:after:-translate-x-1/2 [@media(pointer:coarse)]:after:-translate-y-1/2 [@media(pointer:coarse)]:after:content-['']";
const iconHit = {
  sm: hit44,
  md: hit44,
  lg: '',
};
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
        'relative inline-flex shrink-0 select-none items-center justify-center rounded-full transition-[background,color,transform,filter] duration-150 active:scale-[0.92] disabled:opacity-40 disabled:active:scale-100',
        iconSizes[size],
        iconHit[size],
        tones[tone],
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
});
