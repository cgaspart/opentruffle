import type { Mood } from '../lib/stores';

/**
 * The full-bleed canvas behind every screen: three light pools whose behaviour follows the
 * assistant's mood (see theme.css). Purely decorative.
 */
export function GradientCanvas({ mood }: { mood: Mood }) {
  return (
    <div className="ot-canvas" data-mood={mood} data-testid="canvas" aria-hidden="true">
      <div className="ot-canvas-stage">
        <div className="ot-pool ot-pool--peach" />
        <div className="ot-pool ot-pool--rose" />
        <div className="ot-pool ot-pool--violet" />
        <div className="ot-sweep" />
      </div>
    </div>
  );
}
