import type { CSSProperties } from 'react';
import { cx } from '../../components/ui/cx';
import { orbColors } from './palette';

export interface OrbProps {
  /** Adapter palette; null paints the grey base orb. */
  palette: readonly string[] | null;
  /** Depth in the adapter tree: colour gains intensity as dreams accumulate. */
  depth?: number;
  size?: number;
  /** A night that kept nothing: drawn as hollow glass. */
  hollow?: boolean;
  /** Dreaming now: the glow breathes. */
  live?: boolean;
  className?: string;
}

/** One dream as an orb: layered radial gradients under a frosted glass shell (§5.3). */
export function Orb({ palette, depth = 1, size = 96, hollow = false, live = false, className }: OrbProps) {
  const [o1, o2, o3, o4] = orbColors(palette, palette ? depth : 0);
  const style = {
    '--orb-size': `${size}px`,
    '--o1': o1,
    '--o2': o2,
    '--o3': o3,
    '--o4': o4,
  } as CSSProperties;
  return (
    <span
      aria-hidden="true"
      className={cx('ot-orb', className)}
      data-hollow={hollow ? 'true' : undefined}
      data-live={live ? 'true' : undefined}
      data-testid="orb"
      style={style}
    >
      <span className="ot-orb__glow" />
      <span className="ot-orb__body" />
      <span className="ot-orb__glass" />
    </span>
  );
}
