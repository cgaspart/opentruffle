import type { GateDecision } from '@opentruffle/shared';
import { cx } from '../../components/ui/cx';
import { type EvalBar, evalGroups, MAX_SE_UNITS } from './format';

/**
 * Eval deltas, candidate vs best, as a small diverging bar list (§5.3, §4.7.5). Bars are scaled
 * in standard errors of the paired bootstrap, so "long" means "clearly beyond noise" for every
 * metric alike; the label on the right gives the change in the metric's own unit.
 */
export function EvalBars({ gate }: { gate: GateDecision }) {
  const groups = evalGroups(gate.results);
  return (
    <div className="flex flex-col gap-4" data-testid="eval-bars">
      <div
        className={cx(
          'rounded-[18px] px-3.5 py-2.5 text-[13.5px]',
          gate.decision === 'promote' ? 'bg-go-soft text-go' : 'bg-stop-soft text-stop',
        )}
      >
        <p className="font-medium">
          {gate.decision === 'promote' ? 'Kept: better for you, nothing else worse' : 'Not kept'}
        </p>
        {gate.reasons.length > 0 ? (
          <ul className="mt-1 list-disc pl-4 text-ink-2">
            {gate.reasons.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        ) : null}
      </div>
      {groups.map((g) => (
        <section key={g.kind} aria-label={g.label}>
          <h4 className="mb-1.5 text-[12px] font-medium tracking-[0.04em] text-ink-3 uppercase">{g.label}</h4>
          <ul className="flex flex-col gap-1.5">
            {g.bars.map((b) => (
              <EvalRow key={b.metric} bar={b} />
            ))}
          </ul>
        </section>
      ))}
      <p className="text-[12px] text-ink-3">
        Bars show the change against the previous best in standard errors (capped at {MAX_SE_UNITS}); right is better.
      </p>
    </div>
  );
}

function EvalRow({ bar }: { bar: EvalBar }) {
  const width = `${Math.abs(bar.fraction) * 50}%`;
  const right = bar.fraction >= 0;
  return (
    <li className="flex flex-col gap-1 py-0.5 text-[13.5px]">
      <div className="flex items-baseline justify-between gap-3">
        <span className="min-w-0 truncate text-ink-2" title={bar.label}>
          {bar.label}
        </span>
        <span
          className={cx(
            'shrink-0 whitespace-nowrap font-mono text-[12px] tabular-nums',
            bar.tone === 'better' ? 'text-go' : bar.tone === 'worse' ? 'text-stop' : 'text-ink-3',
          )}
        >
          {bar.deltaText}
        </span>
      </div>
      <span
        role="img"
        aria-label={bar.description}
        data-tone={bar.tone}
        className="relative h-1.5 rounded-full bg-[color-mix(in_oklab,var(--ink)_7%,transparent)]"
      >
        <span aria-hidden="true" className="absolute top-[-3px] bottom-[-3px] left-1/2 w-px bg-line-strong" />
        <span
          aria-hidden="true"
          className={cx(
            'absolute top-0 bottom-0 rounded-full',
            bar.tone === 'better' ? 'bg-go' : bar.tone === 'worse' ? 'bg-stop' : 'bg-ink-3/60',
          )}
          style={right ? { left: '50%', width } : { right: '50%', width }}
        />
      </span>
    </li>
  );
}
