import { ArrowLeft } from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import { Button } from '../../components/ui/Button';
import { cx } from '../../components/ui/cx';
import { STEP_TITLE, STEPS, type Step, stepIndex } from './flow';

/** Dots for the steps, with the current one stretched. */
export function Progress({ step }: { step: Step }) {
  const at = stepIndex(step);
  return (
    <div
      className="flex items-center gap-1.5 text-[13px] font-medium text-ink-2"
      role="progressbar"
      aria-label="Setup progress"
      aria-valuemin={1}
      aria-valuemax={STEPS.length}
      aria-valuenow={at + 1}
      aria-valuetext={`Step ${at + 1} of ${STEPS.length}: ${STEP_TITLE[step]}`}
    >
      <span className="mr-1 tabular-nums">
        Step {at + 1} of {STEPS.length}
      </span>
      {STEPS.map((s, i) => (
        <span
          key={s}
          className={cx(
            'hidden h-1.5 rounded-full motion-safe:transition-all min-[400px]:block',
            i === at ? 'w-6 bg-accent' : i < at ? 'w-1.5 bg-accent/60' : 'w-1.5 bg-line-strong',
          )}
        />
      ))}
    </div>
  );
}

/** One onboarding screen: title, lede, content and the footer actions. */
export function StepFrame({
  step,
  title,
  lede,
  children,
  footer,
  onBack,
}: {
  step: Step;
  title: ReactNode;
  lede?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  onBack?: (() => void) | null;
}) {
  return (
    <section
      className="flex flex-col gap-6 [@media(max-height:680px)]:gap-4"
      data-testid={`onboarding-${step}`}
      aria-labelledby={`ob-${step}-title`}
    >
      <div className="flex items-center justify-between gap-3">
        {onBack ? (
          <Button
            variant="ghost"
            size="sm"
            icon={<ArrowLeft size={14} />}
            onClick={onBack}
            // A 44px hit area on touch screens, without moving the row.
            className="relative [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:inset-x-0 [@media(pointer:coarse)]:after:-inset-y-1.5 [@media(pointer:coarse)]:after:content-['']"
          >
            Back
          </Button>
        ) : (
          <span />
        )}
        <Progress step={step} />
      </div>
      <div>
        <h1
          id={`ob-${step}-title`}
          className="font-serif text-[36px] leading-[1.06] tracking-[-0.02em] text-ink sm:text-[40px]"
        >
          {title}
        </h1>
        {lede ? <p className="mt-2 text-[16px] text-ink-2">{lede}</p> : null}
      </div>
      {children}
      {footer ? <div className="flex flex-wrap items-center justify-end gap-2">{footer}</div> : null}
    </section>
  );
}

export function SkipButton({ onClick, children = 'Skip for now' }: { onClick: () => void; children?: ReactNode }) {
  return (
    <Button variant="ghost" onClick={onClick}>
      {children}
    </Button>
  );
}
