import { cx } from './cx';

/** The app mark: a small lit orb (same light as the canvas pools). */
export function OrbMark({ size = 40, className, live = false }: { size?: number; className?: string; live?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cx('relative inline-block shrink-0 rounded-full', live && 'motion-safe:animate-pulse', className)}
      style={{
        width: size,
        height: size,
        background:
          'radial-gradient(circle at 32% 28%, rgb(255 255 255 / 0.95) 0 8%, transparent 32%), radial-gradient(circle at 30% 30%, var(--peach), transparent 62%), radial-gradient(circle at 72% 70%, var(--violet), transparent 66%), radial-gradient(circle at 60% 30%, var(--rose), var(--violet))',
        boxShadow: `0 ${size / 6}px ${size / 2.2}px -${size / 6}px color-mix(in oklab, var(--violet) 70%, transparent), inset 0 -${size / 10}px ${size / 5}px color-mix(in oklab, var(--violet) 45%, transparent)`,
      }}
    />
  );
}
