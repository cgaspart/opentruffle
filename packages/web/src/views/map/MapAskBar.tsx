import { ArrowUp, MagnifyingGlass } from '@phosphor-icons/react';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { IconButton } from '../../components/ui/Button';
import { cx } from '../../components/ui/cx';
import { Spinner } from '../../components/ui/Spinner';
import { AskCapsule } from '../../shell/BottomBar';
import { VoiceInput } from '../convo/VoiceInput';
import { useMapUi } from './store';

/** Wide enough for the placeholder's example; a phone gets the short form, not "Ask the map, li". */
const ROOMY = '(min-width: 640px)';
const watchRoomy = (onChange: () => void) => {
  const mq = window.matchMedia?.(ROOMY);
  mq?.addEventListener('change', onChange);
  return () => mq?.removeEventListener('change', onChange);
};
const isRoomy = () => window.matchMedia?.(ROOMY).matches !== false;

/**
 * Map Ask bar (§5.3 `MapAskBar`, M6): questions go to `map_query` rather than Main. The mic
 * reuses Convo's dictation: hold to ask by voice, tap to dictate into the field.
 */
export function MapAskBar({ onAsk, busy }: { onAsk: (q: string) => void; busy: boolean }) {
  const [text, setText] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const draft = useMapUi((s) => s.askDraft);
  const openSearch = useMapUi((s) => s.setSearchOpen);
  const roomy = useSyncExternalStore(watchRoomy, isRoomy, () => true);

  useEffect(() => {
    if (!draft) return;
    setText(draft.text);
    const el = inputRef.current;
    if (el) {
      el.focus();
      el.setSelectionRange(draft.text.length, draft.text.length);
    }
  }, [draft]);

  const submit = (value = text) => {
    const q = value.trim();
    if (!q || busy) return;
    onAsk(q);
    setText('');
  };

  return (
    <AskCapsule>
      <IconButton label="Search the map" onClick={() => openSearch(true)} data-testid="map-search-open">
        <MagnifyingGlass size={19} weight="bold" />
      </IconButton>
      <form
        className="flex min-w-0 flex-1"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <label className="sr-only" htmlFor="map-ask-input">
          Ask the map
        </label>
        <input
          ref={inputRef}
          id="map-ask-input"
          data-bar-field=""
          data-testid="map-ask-input"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={roomy ? 'Ask the map, like “what was I working on last week?”' : 'Ask the map'}
          autoComplete="off"
          enterKeyHint="search"
          className="h-10 min-w-0 flex-1 bg-transparent px-1 text-[16px] text-ink outline-none placeholder:truncate placeholder:text-ink-3"
        />
      </form>
      <VoiceInput
        onTranscript={(t, mode) => {
          if (mode === 'hold') submit(t);
          else {
            setText((cur) => (cur ? `${cur} ${t}` : t));
            inputRef.current?.focus();
          }
        }}
      />
      <IconButton
        label="Ask"
        tone="accent"
        data-testid="map-ask-send"
        disabled={!text.trim() || busy}
        onClick={() => submit()}
        className={cx(!text.trim() && !busy && 'bg-accent-soft text-ink-3')}
      >
        {busy ? <Spinner size={16} /> : <ArrowUp size={18} weight="bold" />}
      </IconButton>
    </AskCapsule>
  );
}
