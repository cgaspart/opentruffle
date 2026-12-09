import type { DreamSettings } from '@opentruffle/shared';
import { describeWindow, windowLength } from '../notifications/quiet';
import { Row, Segmented, TimeInput } from '../ui';

export const DURATION_OPTIONS: readonly { value: DreamSettings['duration']; label: string; hint: string }[] = [
  { value: 'light', label: 'Light', hint: 'About an hour. Small refreshes.' },
  { value: 'regular', label: 'Regular', hint: 'A few hours. The usual night.' },
  { value: 'deep', label: 'Deep', hint: 'Uses the whole window when there is a lot to learn.' },
];

/** Minimum Dream window: training plus evals and promotion need room (§4.7). */
export const MIN_WINDOW_MINUTES = 120;

export function dreamWindowError(start: string, end: string): string | null {
  const len = windowLength(start, end);
  if (len === null) return 'Use times like 01:00.';
  if (len === 0) return 'The window needs a start and an end that differ.';
  if (len < MIN_WINDOW_MINUTES) return 'Leave at least two hours.';
  return null;
}

/** The overnight window and how hard to work in it; shared by Settings → Dream and onboarding. */
export function DreamWindowFields({
  value,
  onChange,
  disabled,
}: {
  value: Pick<DreamSettings, 'window' | 'duration'>;
  onChange: (v: Pick<DreamSettings, 'window' | 'duration'>) => void;
  disabled?: boolean;
}) {
  const [start, end] = value.window;
  const error = dreamWindowError(start, end);
  const length = describeWindow(start, end);
  // A fragment: the rows sit beside the caller's own rows, so every pair gets the same divider.
  return (
    <>
      <Row
        label="While you sleep"
        hint={error ? <span className="text-stop">{error}</span> : length ? `${start}–${end} · ${length}` : undefined}
      >
        <TimeInput
          label="Dream window start"
          value={start}
          disabled={disabled}
          onChange={(v) => v && onChange({ ...value, window: [v, end] })}
        />
        <span className="text-ink-3">to</span>
        <TimeInput
          label="Dream window end"
          value={end}
          disabled={disabled}
          onChange={(v) => v && onChange({ ...value, window: [start, v] })}
        />
      </Row>
      <Row label="How deep" hint={DURATION_OPTIONS.find((o) => o.value === value.duration)?.hint}>
        <Segmented
          label="Dream duration"
          value={value.duration}
          options={DURATION_OPTIONS}
          disabled={disabled}
          onChange={(duration) => onChange({ ...value, duration })}
        />
      </Row>
    </>
  );
}
