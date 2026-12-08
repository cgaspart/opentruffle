import type { MapView } from '@opentruffle/shared';
import { useId } from 'react';

const OPTIONS: { value: MapView; label: string; hint: string }[] = [
  { value: 'all', label: 'All time', hint: 'Everything I know' },
  { value: 'now', label: 'Now', hint: 'The last 7 days, clustered on their own' },
];

/**
 * All time / Now (§5.3 `TimeToggle`, M5): native radios styled as a segmented pill, so arrow
 * keys and screen readers work as they would on any radio group.
 */
export function TimeToggle({ value, onChange }: { value: MapView; onChange: (v: MapView) => void }) {
  const name = useId();
  return (
    <fieldset className="glass relative m-0 flex h-10 items-center rounded-full border-0 p-1" data-testid="time-toggle">
      <legend className="sr-only">Time range</legend>
      {OPTIONS.map((o) => (
        <label key={o.value} title={o.hint} className="relative">
          <input
            type="radio"
            name={name}
            value={o.value}
            checked={o.value === value}
            onChange={() => onChange(o.value)}
            className="peer sr-only"
          />
          <span className="flex h-8 cursor-pointer items-center rounded-full px-3.5 text-[13.5px] font-medium whitespace-nowrap text-ink-2 transition-[background,color] duration-150 peer-checked:bg-ink peer-checked:text-canvas peer-focus-visible:outline-2 peer-focus-visible:outline-accent hover:text-ink peer-checked:hover:text-canvas">
            {o.label}
          </span>
        </label>
      ))}
    </fieldset>
  );
}
