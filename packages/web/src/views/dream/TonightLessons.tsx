import { Button } from '../../components/ui/Button';
import { Spinner } from '../../components/ui/Spinner';
import { errorMessage } from '../../lib/toast';
import { useLessonToggle, usePendingLessonIds, usePendingLessons } from './data';
import { LessonList } from './LessonList';

/**
 * "Review lessons before dreaming" (§1.4 L15, §4.7.1 awaiting_review): the lessons the next
 * dream will learn, each with a reject toggle. Anything not rejected is learned.
 */
export function TonightLessons({ awaitingReview }: { awaitingReview: boolean }) {
  const q = usePendingLessons(true);
  const toggle = useLessonToggle();
  const pending = usePendingLessonIds();
  // Lint-filtered lessons never reach a dream; only usable ones are listed and counted.
  const lessons = (q.data?.lessons ?? []).filter((l) => !l.lint || l.lint.ok);
  const kept = lessons.filter((l) => !l.rejected).length;

  return (
    <section
      aria-labelledby="tonight-lessons"
      className="glass rounded-[28px] p-4 sm:p-5"
      data-testid="tonight-lessons"
    >
      <div className="mb-3 flex items-baseline justify-between gap-3">
        <h2 id="tonight-lessons" className="font-serif text-[22px] leading-tight text-ink">
          Tonight’s lessons
        </h2>
        {q.data ? (
          <span className="text-[13px] text-ink-3 tabular-nums">
            {kept} of {lessons.length} kept
          </span>
        ) : null}
      </div>
      <p className="mb-4 text-[14px] text-ink-2">
        {awaitingReview
          ? 'These are ready for your review. Reject anything that is wrong; the rest is learned in the next dream.'
          : 'What I plan to learn in the next dream. Reject anything that is wrong before then.'}
      </p>
      {q.isPending ? (
        <div className="flex justify-center py-6 text-ink-3">
          <Spinner size={18} />
        </div>
      ) : q.isError ? (
        <div className="flex flex-col items-start gap-2">
          <p className="text-[14px] text-ink-2">{errorMessage(q.error)}</p>
          <Button size="sm" onClick={() => void q.refetch()}>
            Try again
          </Button>
        </div>
      ) : (
        <LessonList
          lessons={lessons}
          pending={pending}
          showFiltered={false}
          onToggle={(l, reject) => toggle.mutate({ id: l.id, reject })}
          empty="Nothing new to learn yet. Lessons appear here as I notice what to do better."
        />
      )}
    </section>
  );
}
