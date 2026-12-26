import { ArrowSquareOut, CaretDown, CaretUp, Sparkle, X } from '@phosphor-icons/react';
import { Link } from '@tanstack/react-router';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useMemo, useState } from 'react';
import { IconButton } from '../../components/ui/Button';
import { cx } from '../../components/ui/cx';
import { Dots, Spinner } from '../../components/ui/Spinner';
import { closeOpenFence, renderMarkdown } from '../../lib/markdown';
import { SourcesChip } from '../convo/Parts';
import { type AnswerState, answerCitations, answerText } from './answer';

function statusLine(a: AnswerState, matches: number): string {
  const found = matches === 0 ? 'No close matches' : `${matches} match${matches === 1 ? '' : 'es'} on the map`;
  switch (a.phase) {
    case 'searching':
      return 'Looking through your map';
    case 'answering':
      return `${found}. Writing an answer`;
    case 'no_answer':
      return found;
    case 'error':
      return found;
    case 'done':
      return found;
  }
}

/**
 * The Ask answer as a bottom sheet above the Ask bar (§5.3): highlights stay on the map while it
 * is open; closing it clears them. The answer streams in with its sources and can continue in
 * Convo (the side thread the query ran in).
 */
export function AnswerSheet({
  answer,
  matches,
  onClose,
}: {
  answer: AnswerState;
  matches: number;
  onClose: () => void;
}) {
  const reduce = useReducedMotion();
  const [collapsed, setCollapsed] = useState(false);
  const text = answerText(answer);
  const streaming = answer.messages.some((m) => m.streaming) || answer.phase === 'answering';
  const html = useMemo(() => (text ? renderMarkdown(streaming ? closeOpenFence(text) : text) : ''), [text, streaming]);
  const citations = answerCitations(answer);

  return (
    <motion.section
      initial={reduce ? { opacity: 0 } : { opacity: 0, y: 16 }}
      animate={{ opacity: 1, y: 0 }}
      exit={reduce ? { opacity: 0 } : { opacity: 0, y: 12 }}
      transition={{ type: 'spring', stiffness: 420, damping: 36 }}
      className="glass-strong flex max-h-[min(46dvh,calc(var(--viewport-h)-var(--keyboard-inset,0px)-11rem),420px)] flex-col overflow-hidden rounded-[26px] [@media(max-height:680px)]:max-h-[min(38dvh,calc(var(--viewport-h)-var(--keyboard-inset,0px)-10rem),260px)]"
      aria-label="Map answer"
      data-testid="map-answer"
      data-phase={answer.phase}
    >
      <header className="flex items-center gap-2 px-4 pt-3 pb-2">
        <Sparkle size={16} weight="fill" className="shrink-0 text-accent" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="truncate text-[14px] font-medium text-ink" title={answer.question}>
            {answer.question}
          </p>
          <p className="flex items-center gap-1.5 text-[12.5px] text-ink-3" aria-live="polite">
            {answer.phase === 'searching' ? <Spinner size={12} /> : null}
            {statusLine(answer, matches)}
          </p>
        </div>
        <IconButton
          label={collapsed ? 'Expand answer' : 'Collapse answer'}
          size="sm"
          onClick={() => setCollapsed((c) => !c)}
        >
          {collapsed ? <CaretUp size={15} /> : <CaretDown size={15} />}
        </IconButton>
        <IconButton label="Close answer" size="sm" onClick={onClose} data-testid="map-answer-close">
          <X size={15} weight="bold" />
        </IconButton>
      </header>
      <AnimatePresence initial={false}>
        {collapsed ? null : (
          <motion.div
            key="body"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: reduce ? 0 : 0.2 }}
            className="min-h-0 overflow-y-auto overscroll-contain px-4 pb-3"
          >
            {html ? (
              <div
                className={cx('prose-ot text-[17px]', streaming && 'ot-caret')}
                data-testid="map-answer-text"
                // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitised by DOMPurify in renderMarkdown
                dangerouslySetInnerHTML={{ __html: html }}
              />
            ) : answer.phase === 'answering' || answer.phase === 'searching' ? (
              <Dots className="py-2" />
            ) : answer.phase === 'no_answer' ? (
              <p className="text-[14px] text-ink-2">
                {matches > 0 ? 'The highlighted items are the closest matches.' : 'Nothing on the map matched that.'}
              </p>
            ) : null}
            {answer.phase === 'error' ? (
              <p className="mt-2 text-[14px] text-stop" role="alert">
                {answer.error ?? 'The answer failed.'}
              </p>
            ) : null}
            {citations.length > 0 || answer.threadId !== null ? (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                {citations.length > 0 ? <SourcesChip citations={citations} /> : null}
                {answer.threadId !== null ? (
                  <Link
                    to="/convo/$threadId"
                    params={{ threadId: String(answer.threadId) }}
                    className="inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-[13px] font-medium text-ink-2 transition-colors hover:bg-accent-soft hover:text-ink"
                    data-testid="map-answer-continue"
                  >
                    <ArrowSquareOut size={14} /> Continue in Convo
                  </Link>
                ) : null}
              </div>
            ) : null}
          </motion.div>
        )}
      </AnimatePresence>
    </motion.section>
  );
}
