import type { DreamPhase } from '@opentruffle/shared';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import type { ProgressLine } from './events';
import { PHASE_LABEL } from './format';

/** Lines on screen; older ones blur away above the newest. */
export const VISIBLE_LINES = 5;

interface DreamProgressProps {
  phase: DreamPhase | null;
  pct: number | null;
  lines: readonly ProgressLine[];
}

/**
 * "Thinking through what matters most to you" (§5.3 DreamProgress, §1.4 L20): the newest lines
 * of `dream.progress` stream in crisp at the bottom while earlier ones sink into blur.
 */
export function DreamProgress({ phase, pct, lines }: DreamProgressProps) {
  const reduce = useReducedMotion();
  const shown = lines.slice(-VISIBLE_LINES);
  const pctText = pct === null ? null : `${Math.round(pct)}%`;
  return (
    <div className="flex flex-col gap-3" data-testid="dream-progress">
      <p className="ot-shimmer font-serif text-[21px] leading-snug">Thinking through what matters most to you…</p>
      <div className="flex items-center gap-3 text-[13px] text-ink-2">
        <span className="min-w-0 flex-1 truncate" data-testid="dream-phase">
          {phase ? PHASE_LABEL[phase] : 'Getting ready'}
        </span>
        {pctText ? <span className="tabular-nums text-ink-3">{pctText}</span> : null}
      </div>
      <div
        role="progressbar"
        aria-label="Dream progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct === null ? undefined : Math.round(pct)}
        className="h-1 overflow-hidden rounded-full bg-[color-mix(in_oklab,var(--ink)_8%,transparent)]"
      >
        <div
          className="h-full rounded-full bg-[linear-gradient(90deg,var(--peach),var(--rose),var(--violet))] transition-[width] duration-700 ease-[var(--ease-out-quint)]"
          style={{ width: `${Math.max(2, Math.min(100, pct ?? 2))}%` }}
        />
      </div>
      {shown.length > 0 ? (
        <ol aria-live="polite" aria-label="What I am thinking through" className="flex flex-col gap-1 pt-1">
          <AnimatePresence initial={false}>
            {shown.map((l, i) => {
              const age = shown.length - 1 - i;
              return (
                <motion.li
                  key={l.key}
                  layout={!reduce}
                  initial={reduce ? false : { opacity: 0, y: 10, filter: 'blur(6px)' }}
                  animate={{
                    opacity: Math.max(0.18, 1 - age * 0.2),
                    y: 0,
                    filter: `blur(${Math.min(4, age * 0.9)}px)`,
                  }}
                  exit={reduce ? { opacity: 0 } : { opacity: 0, y: -8, filter: 'blur(6px)' }}
                  transition={{ duration: reduce ? 0 : 0.6, ease: [0.22, 1, 0.36, 1] }}
                  className="ot-dream-line font-serif text-[16px] leading-snug text-ink-2 italic"
                  aria-hidden={age > 0 ? true : undefined}
                >
                  {l.text}
                </motion.li>
              );
            })}
          </AnimatePresence>
        </ol>
      ) : null}
    </div>
  );
}
