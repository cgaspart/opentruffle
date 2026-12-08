import type { Memory, MemoryKind } from '@opentruffle/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '../../../components/ui/Button';
import { TextArea } from '../../../components/ui/Field';
import { Dialog } from '../../../components/ui/Overlay';
import { api, isApiError } from '../../../lib/api';
import { errorMessage, toast } from '../../../lib/toast';
import { sk } from '../data';
import { inputClass, SCROLL_DIALOG, Select } from '../ui';
import { fromDateInput, toDateInput } from './history';
import { TagInput } from './TagInput';

export const KIND_OPTIONS: readonly { value: MemoryKind; label: string }[] = [
  { value: 'fact', label: 'Fact' },
  { value: 'preference', label: 'Preference' },
  { value: 'decision', label: 'Decision' },
  { value: 'episode', label: 'Event' },
];

export const KIND_LABEL: Record<MemoryKind, string> = {
  fact: 'Fact',
  preference: 'Preference',
  decision: 'Decision',
  episode: 'Event',
};

/**
 * Create or edit a memory. Editing the statement or its kind is ADD-only on the box: the old
 * version is kept as history and the edit becomes the current version.
 */
export function MemoryEditor({
  open,
  memory,
  initialTags,
  onClose,
}: {
  open: boolean;
  /** null = create. */
  memory: Memory | null;
  initialTags?: string[];
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [text, setText] = useState('');
  const [kind, setKind] = useState<MemoryKind>('fact');
  const [tags, setTags] = useState<string[]>([]);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [importance, setImportance] = useState(0.5);
  const [error, setError] = useState<string | null>(null);
  const fromId = useId();
  const toId = useId();
  const kindId = useId();
  const impId = useId();

  // Seed the fields when the dialog opens, or when it switches to another memory, and only then:
  // the list behind it re-renders (and refetches on `memory.changed`) while the person types, and
  // that must not wipe the draft. `initialTags` is read at that moment, whatever its identity.
  const seededFor = useRef<string | null>(null);
  const seedKey = open ? (memory?.id ?? 'new') : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: seeding follows seedKey alone (see above)
  useEffect(() => {
    if (seedKey === seededFor.current) return;
    seededFor.current = seedKey;
    if (seedKey === null) return;
    setText(memory?.text ?? '');
    setKind(memory?.kind ?? 'fact');
    setTags(memory?.tags ?? initialTags ?? []);
    setFrom(toDateInput(memory?.valid_from));
    setTo(toDateInput(memory?.valid_to));
    setImportance(memory?.importance ?? 0.5);
    setError(null);
  }, [seedKey]);

  const save = useMutation({
    mutationFn: async () => {
      const validFrom = fromDateInput(from);
      const validTo = fromDateInput(to);
      if (validFrom === undefined || validTo === undefined)
        throw new Error('Use full dates for “true from” and “until”.');
      if (validFrom !== null && validTo !== null && validTo <= validFrom)
        throw new Error('“Until” must be after “true from”.');
      if (!memory) {
        return api.call('POST /memory/items', {
          body: {
            text: text.trim(),
            kind,
            tags,
            importance,
            ...(validFrom !== null ? { valid_from: validFrom } : {}),
            ...(validTo !== null ? { valid_to: validTo } : {}),
          },
        });
      }
      return api.call('PATCH /memory/items/:id', {
        params: { id: memory.id },
        body: {
          ...(text.trim() !== memory.text ? { text: text.trim() } : {}),
          ...(kind !== (memory.kind ?? 'fact') ? { kind } : {}),
          tags,
          importance,
          // Dates are edited at day precision: only send them when the day actually changed.
          ...(from !== toDateInput(memory.valid_from) ? { valid_from: validFrom } : {}),
          ...(to !== toDateInput(memory.valid_to) ? { valid_to: validTo } : {}),
        },
      });
    },
    onSuccess: () => {
      toast.success(memory ? 'Memory updated' : 'Memory saved');
      void qc.invalidateQueries({ queryKey: sk.memoryItemsAll });
      void qc.invalidateQueries({ queryKey: sk.memoryTags });
      onClose();
    },
    onError: (e) => {
      if (isApiError(e, 409)) setError('This is no longer the current version. Close this and edit the newest one.');
      else setError(errorMessage(e));
    },
  });

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={memory ? 'Edit memory' : 'New memory'}
      className={`max-w-lg ${SCROLL_DIALOG}`}
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim()) save.mutate();
        }}
      >
        <TextArea
          label="What should it remember?"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Ada prefers calls after 4pm on weekdays."
          data-autofocus
          required
        />
        {memory && text.trim() !== memory.text ? (
          <p className="-mt-2 text-[12.5px] text-ink-3">The current wording is kept in this memory’s history.</p>
        ) : null}
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <label htmlFor={kindId} className="text-[13px] font-medium text-ink-2">
              Kind
            </label>
            <Select
              id={kindId}
              value={kind}
              onChange={(e) => setKind(e.target.value as MemoryKind)}
              options={KIND_OPTIONS}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={impId} className="text-[13px] font-medium text-ink-2">
              Importance <span className="text-ink-3 tabular-nums">{Math.round(importance * 100)}%</span>
            </label>
            <input
              id={impId}
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={importance}
              onChange={(e) => setImportance(Number(e.target.value))}
              className="h-11 accent-[var(--accent)]"
            />
          </div>
        </div>
        <TagInput value={tags} onChange={setTags} />
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <label htmlFor={fromId} className="text-[13px] font-medium text-ink-2">
              True from <span className="text-ink-3">(optional)</span>
            </label>
            <input
              id={fromId}
              type="date"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
              className={inputClass()}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={toId} className="text-[13px] font-medium text-ink-2">
              Until <span className="text-ink-3">(optional)</span>
            </label>
            <input id={toId} type="date" value={to} onChange={(e) => setTo(e.target.value)} className={inputClass()} />
          </div>
        </div>
        {error ? (
          <p role="alert" className="text-[13.5px] text-stop">
            {error}
          </p>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={save.isPending} disabled={!text.trim()}>
            {memory ? 'Save changes' : 'Save memory'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
