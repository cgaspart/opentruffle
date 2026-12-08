import type { Lesson } from '@opentruffle/shared';
import { ArrowCounterClockwise, ArrowSquareOut, Prohibit } from '@phosphor-icons/react';
import { Link } from '@tanstack/react-router';
import { cx } from '../../components/ui/cx';
import { Spinner } from '../../components/ui/Spinner';
import { CATEGORY_LABEL } from './format';

interface LessonListProps {
  lessons: Lesson[];
  onToggle(lesson: Lesson, reject: boolean): void;
  /** Lesson ids with a reject/restore request in flight. */
  pending?: ReadonlySet<string>;
  /** Show lessons the lint dropped (in the detail sheet; tonight's list only shows usable ones). */
  showFiltered?: boolean;
  empty?: string;
}

/** Lessons with a reject toggle (§1.4 L15). Lint-filtered lessons are listed apart, read-only. */
export function LessonList({ lessons, onToggle, pending, showFiltered = true, empty }: LessonListProps) {
  const usable = lessons.filter((l) => !l.lint || l.lint.ok);
  const filtered = lessons.filter((l) => l.lint && !l.lint.ok);
  if (usable.length === 0 && (!showFiltered || filtered.length === 0)) {
    return <p className="py-2 text-[14px] text-ink-3">{empty ?? 'No lessons.'}</p>;
  }
  return (
    <div className="flex flex-col gap-3">
      {usable.length > 0 ? (
        <ul className="flex flex-col gap-2" aria-label="Lessons">
          {usable.map((l) => (
            <LessonRow key={l.id} lesson={l} busy={pending?.has(l.id) ?? false} onToggle={onToggle} />
          ))}
        </ul>
      ) : null}
      {showFiltered && filtered.length > 0 ? (
        <details className="group rounded-[18px] px-1 text-[13.5px] text-ink-3">
          <summary className="cursor-pointer select-none py-1 hover:text-ink-2">
            {filtered.length} {filtered.length === 1 ? 'lesson' : 'lessons'} filtered out by my checks
          </summary>
          <ul className="mt-2 flex flex-col gap-2">
            {filtered.map((l) => (
              <li key={l.id} className="rounded-[16px] border border-line px-3 py-2.5">
                <p className="text-ink-2">{l.text}</p>
                <p className="mt-1 text-[12.5px]">{l.lint?.reasons.join(' · ') || 'Did not pass the lesson rules.'}</p>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

function LessonRow({
  lesson,
  busy,
  onToggle,
}: {
  lesson: Lesson;
  busy: boolean;
  onToggle(lesson: Lesson, reject: boolean): void;
}) {
  const rejected = lesson.rejected;
  const more = lesson.applies_to.length;
  return (
    <li
      data-testid="lesson"
      data-lesson-id={lesson.id}
      data-rejected={rejected ? 'true' : 'false'}
      className={cx(
        'rounded-[20px] border px-3.5 py-3 transition-[background,border,opacity] duration-200',
        rejected ? 'border-dashed border-line-strong bg-transparent' : 'border-line bg-glass',
      )}
    >
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="mb-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px]">
            <span className="rounded-full bg-accent-soft px-2 py-0.5 font-medium text-accent">
              {CATEGORY_LABEL[lesson.category]}
            </span>
            {rejected ? <span className="font-medium text-stop">Rejected</span> : null}
          </div>
          <p
            className={cx(
              'font-serif text-[16.5px] leading-snug',
              rejected ? 'text-ink-3 line-through decoration-1' : 'text-ink',
            )}
          >
            {lesson.text}
          </p>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-ink-3">
            <Link
              to="/convo"
              search={{ node: lesson.moment_node_id }}
              className="inline-flex items-center gap-1 hover:text-ink-2 hover:underline"
            >
              See the moment <ArrowSquareOut size={12} />
            </Link>
            {more > 0 ? <span>Also applies to {more === 1 ? '1 other moment' : `${more} other moments`}</span> : null}
          </div>
        </div>
        <button
          type="button"
          onClick={() => onToggle(lesson, !rejected)}
          disabled={busy}
          aria-pressed={rejected}
          aria-label={rejected ? `Restore lesson: ${lesson.text}` : `Reject lesson: ${lesson.text}`}
          title={rejected ? 'Restore this lesson' : 'Reject this lesson'}
          className={cx(
            'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-[13px] font-medium transition-[background,color,transform] duration-150 active:scale-[0.96] disabled:opacity-60',
            rejected
              ? 'bg-glass-strong text-ink hover:bg-accent-soft'
              : 'text-ink-2 hover:bg-stop-soft hover:text-stop',
          )}
        >
          {busy ? <Spinner size={13} /> : rejected ? <ArrowCounterClockwise size={14} /> : <Prohibit size={14} />}
          {rejected ? 'Restore' : 'Reject'}
        </button>
      </div>
    </li>
  );
}
