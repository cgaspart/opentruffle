import { Hash, X } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { cx } from '../../../components/ui/cx';
import { api } from '../../../lib/api';
import { sk } from '../data';
import { addTag, normalizeTag, rankTagSuggestions } from './history';

/** Debounce a changing value. */
export function useDebounced<T>(value: T, ms = 220): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const h = setTimeout(() => setV(value), ms);
    return () => clearTimeout(h);
  }, [value, ms]);
  return v;
}

/** Tag counts for autocomplete (`GET /memory/tags?prefix=`), cached per prefix. */
export function useTagSuggestions(typed: string, exclude: readonly string[]) {
  const prefix = useDebounced(normalizeTag(typed), 150);
  const query = useQuery({
    queryKey: [...sk.memoryTags, prefix],
    queryFn: ({ signal }) =>
      api.call('GET /memory/tags', { query: prefix ? { prefix } : {}, signal }).then((r) => r.tags),
    staleTime: 60_000,
    placeholderData: (prev) => prev,
  });
  return useMemo(() => rankTagSuggestions(query.data ?? [], typed, exclude), [query.data, typed, exclude]);
}

interface ComboProps {
  label: string;
  placeholder?: string;
  exclude: readonly string[];
  onPick: (tag: string) => void;
  /** Allow picking typed text that is not an existing tag. */
  allowNew?: boolean;
  onBackspaceEmpty?: () => void;
  className?: string;
}

/** A text box with a tag suggestion list (ARIA combobox). */
export function TagCombo({ label, placeholder, exclude, onPick, allowNew, onBackspaceEmpty, className }: ComboProps) {
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const suggestions = useTagSuggestions(text, exclude);
  const typed = normalizeTag(text);
  const options = useMemo(() => {
    const list = suggestions.map((s) => ({ tag: s.tag, count: s.count as number | null }));
    if (allowNew && typed && !list.some((s) => s.tag === typed) && !exclude.includes(typed)) {
      list.unshift({ tag: typed, count: null });
    }
    return list;
  }, [suggestions, allowNew, typed, exclude]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: typing moves the highlight back to the first suggestion
  useEffect(() => setActive(0), [text]);

  const listShown = open && options.length > 0;

  const pick = (tag: string) => {
    onPick(tag);
    setText('');
    setOpen(false);
    inputRef.current?.focus();
  };

  return (
    <div className={cx('relative min-w-0', className)}>
      <input
        ref={inputRef}
        role="combobox"
        aria-label={label}
        aria-expanded={listShown}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open && options[active] ? `${listId}-${active}` : undefined}
        value={text}
        placeholder={placeholder}
        autoComplete="off"
        onChange={(e) => {
          setText(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 120)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setOpen(true);
            setActive((i) => Math.min(options.length - 1, i + 1));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActive((i) => Math.max(0, i - 1));
          } else if (e.key === 'Enter' || (e.key === ',' && allowNew)) {
            const chosen = open ? options[active]?.tag : undefined;
            if (chosen || (allowNew && typed)) {
              e.preventDefault();
              pick(chosen ?? typed);
            }
          } else if (e.key === 'Escape' && listShown) {
            // Escape closes the suggestions, not the dialog around them: a dialog leaves the key
            // alone once a control inside it has taken it.
            e.preventDefault();
            setOpen(false);
          } else if (e.key === 'Backspace' && text === '') {
            onBackspaceEmpty?.();
          }
        }}
        className="h-9 w-full min-w-[8rem] bg-transparent px-1 text-[16px] text-ink outline-none placeholder:text-ink-3 sm:text-[15px]"
      />
      {listShown ? (
        <ul
          id={listId}
          // biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: ARIA 1.2 combobox pattern; the input owns focus
          role="listbox"
          aria-label={`${label} suggestions`}
          className="glass-strong absolute top-full left-0 z-20 mt-1 max-h-64 w-64 overflow-auto rounded-2xl p-1"
        >
          {options.map((o, i) => (
            // biome-ignore lint/a11y/useFocusableInteractive: focus stays on the input (aria-activedescendant)
            <li
              key={o.tag}
              id={`${listId}-${i}`}
              // biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: options of the combobox listbox; keys are handled on the input
              role="option"
              aria-selected={i === active}
              onMouseDown={(e) => {
                e.preventDefault();
                pick(o.tag);
              }}
              onMouseEnter={() => setActive(i)}
              className={cx(
                'flex cursor-pointer items-center justify-between gap-3 rounded-xl px-3 py-2 text-[14px]',
                i === active ? 'bg-accent-soft text-ink' : 'text-ink-2',
              )}
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <Hash size={13} className="shrink-0 text-ink-3" />
                <span className="truncate">{o.tag}</span>
              </span>
              <span className="shrink-0 text-[12px] text-ink-3 tabular-nums">{o.count === null ? 'new' : o.count}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function TagChip({ tag, onRemove, onClick }: { tag: string; onRemove?: () => void; onClick?: () => void }) {
  return (
    <span className="inline-flex h-7 items-center gap-1 rounded-full bg-accent-soft pr-1 pl-2.5 text-[13px] text-ink">
      {onClick ? (
        <button type="button" className="hover:underline" onClick={onClick} title={`Show memories tagged ${tag}`}>
          #{tag}
        </button>
      ) : (
        <span>#{tag}</span>
      )}
      {onRemove ? (
        <button
          type="button"
          aria-label={`Remove tag ${tag}`}
          onClick={onRemove}
          className="inline-flex size-5 items-center justify-center rounded-full text-ink-3 hover:bg-glass-strong hover:text-ink"
        >
          <X size={11} weight="bold" />
        </button>
      ) : (
        <span className="w-1" />
      )}
    </span>
  );
}

/** Chips plus a combobox for editing a memory's tags. */
export function TagInput({
  value,
  onChange,
  label = 'Tags',
}: {
  value: string[];
  onChange: (tags: string[]) => void;
  label?: string;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-[13px] font-medium text-ink-2">{label}</span>
      <div className="flex min-h-12 flex-wrap items-center gap-1.5 rounded-2xl border border-line bg-glass-strong px-2 py-1.5 focus-within:border-accent focus-within:shadow-[0_0_0_4px_var(--accent-soft)]">
        {value.map((t) => (
          <TagChip key={t} tag={t} onRemove={() => onChange(value.filter((x) => x !== t))} />
        ))}
        <TagCombo
          label={label}
          placeholder={value.length ? 'Add a tag' : 'family, work, ada…'}
          exclude={value}
          allowNew
          onPick={(t) => onChange(addTag(value, t))}
          onBackspaceEmpty={() => value.length && onChange(value.slice(0, -1))}
          className="flex-1"
        />
      </div>
    </div>
  );
}
