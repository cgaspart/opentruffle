import { ArrowUp } from '@phosphor-icons/react';
import { forwardRef, useImperativeHandle, useRef, useState } from 'react';
import { IconButton } from '../../components/ui/Button';
import { cx } from '../../components/ui/cx';
import { Spinner } from '../../components/ui/Spinner';
import { useAssistantName } from '../../lib/auth';
import { AskCapsule } from '../../shell/BottomBar';
import { VoiceInput } from '../convo/VoiceInput';
import { useCardAsk } from './data';

export interface CardAskBarHandle {
  focus(): void;
}

/**
 * The per-card Ask bar (H4, §5.3 `CardAskBar`): same capsule, mic and send as the shell's Ask
 * bar, but the question goes to the card's own thread and the answer streams under the card.
 */
export const CardAskBar = forwardRef<
  CardAskBarHandle,
  { cardId: string; cardTitle: string; onAsked: (threadId: number) => void; disabled?: boolean }
>(function CardAskBar({ cardId, cardTitle, onAsked, disabled = false }, ref) {
  const name = useAssistantName();
  const ask = useCardAsk(cardId);
  const [text, setText] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => ({ focus: () => inputRef.current?.focus({ preventScroll: true }) }), []);

  const submit = (value = text, spoken = false) => {
    const t = value.trim();
    if (!t || ask.isPending || disabled) return;
    if (!spoken) setText('');
    ask.mutate(t, {
      onSuccess: (res) => {
        onAsked(res.thread_id);
      },
      // Keep a follow-up typed while waiting, including when the first request fails.
      onError: () => setText((draft) => (draft ? `${value} ${draft}` : value)),
    });
  };

  return (
    <AskCapsule className="pl-3">
      <form
        className="flex min-w-0 flex-1"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <label className="sr-only" htmlFor={`card-ask-${cardId}`}>
          Ask {name} about “{cardTitle}”
        </label>
        <input
          ref={inputRef}
          id={`card-ask-${cardId}`}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={disabled ? 'This card is no longer on Home' : `Ask ${name} about this`}
          autoComplete="off"
          enterKeyHint="send"
          disabled={disabled}
          data-testid="card-ask-input"
          className="h-10 min-w-0 flex-1 bg-transparent px-1 text-[16px] text-ink outline-none placeholder:text-ink-3 disabled:opacity-60"
        />
      </form>
      {disabled ? null : (
        <VoiceInput
          onTranscript={(t, mode) => {
            if (mode === 'hold' && !ask.isPending) submit(t, true);
            else {
              setText((cur) => (cur ? `${cur} ${t}` : t));
              inputRef.current?.focus();
            }
          }}
        />
      )}
      <IconButton
        label="Ask"
        tone="accent"
        disabled={!text.trim() || ask.isPending || disabled}
        onClick={() => submit()}
        className={cx(!text.trim() && 'bg-accent-soft text-ink-3')}
        data-testid="card-ask-send"
      >
        {ask.isPending ? <Spinner size={16} /> : <ArrowUp size={18} weight="bold" />}
      </IconButton>
    </AskCapsule>
  );
});
