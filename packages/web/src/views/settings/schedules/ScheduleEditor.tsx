import type { Schedule, Weekday } from '@opentruffle/shared';
import { Plus, X } from '@phosphor-icons/react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useState } from 'react';
import { Button } from '../../../components/ui/Button';
import { cx } from '../../../components/ui/cx';
import { TextField } from '../../../components/ui/Field';
import { Dialog } from '../../../components/ui/Overlay';
import { api } from '../../../lib/api';
import { useBoxTimeZone } from '../../../lib/auth';
import { useThreads } from '../../../lib/convo';
import { errorMessage, toast } from '../../../lib/toast';
import { sk } from '../data';
import { inputClass, Row, SCROLL_DIALOG, Segmented, Select, Switch, TimeInput } from '../ui';
import {
  createBody,
  type DraftErrors,
  type DraftKind,
  describeAction,
  describeSpec,
  draftFromSchedule,
  EVERY_UNITS,
  type EveryUnit,
  emptyDraft,
  type ScheduleDraft,
  specFromDraft,
  updateBody,
  validateDraft,
  WEEKDAY_SHORT,
  WEEKDAYS,
} from './spec';

const KIND_OPTIONS: readonly { value: DraftKind; label: string }[] = [
  { value: 'times', label: 'At set times' },
  { value: 'interval', label: 'Repeating' },
  { value: 'once', label: 'Once' },
  { value: 'cron', label: 'Cron' },
];

function FieldError({ id, children }: { id?: string; children?: string | undefined }) {
  return children ? (
    <p id={id} className="text-[13px] text-stop" role="alert">
      {children}
    </p>
  ) : null;
}

/** Seven toggles, Monday first. */
function DayPicker({ days, onChange, error }: { days: Weekday[]; onChange: (d: Weekday[]) => void; error?: string }) {
  return (
    <fieldset className="flex flex-col gap-1.5">
      <legend className="mb-1.5 text-[13px] font-medium text-ink-2">On these days</legend>
      <div className="flex flex-wrap gap-1.5">
        {WEEKDAYS.map((d) => {
          const on = days.includes(d);
          return (
            <button
              key={d}
              type="button"
              aria-pressed={on}
              onClick={() =>
                onChange(on ? days.filter((x) => x !== d) : WEEKDAYS.filter((x) => x === d || days.includes(x)))
              }
              className={cx(
                'h-9 min-w-11 rounded-full border px-2.5 text-[13.5px] font-medium transition-colors',
                on ? 'border-accent bg-accent text-accent-ink' : 'border-line text-ink-2 hover:text-ink',
              )}
            >
              {WEEKDAY_SHORT[d]}
            </button>
          );
        })}
      </div>
      <div className="flex gap-3 text-[12.5px]">
        <button type="button" className="text-accent hover:underline" onClick={() => onChange([...WEEKDAYS])}>
          Every day
        </button>
        <button
          type="button"
          className="text-accent hover:underline"
          onClick={() => onChange(['mon', 'tue', 'wed', 'thu', 'fri'])}
        >
          Weekdays
        </button>
        <button type="button" className="text-accent hover:underline" onClick={() => onChange(['sat', 'sun'])}>
          Weekends
        </button>
      </div>
      <FieldError>{error}</FieldError>
    </fieldset>
  );
}

function RunTimes({ times, onChange, error }: { times: string[]; onChange: (t: string[]) => void; error?: string }) {
  return (
    <fieldset className="flex flex-col gap-1.5">
      <legend className="mb-1.5 text-[13px] font-medium text-ink-2">At</legend>
      <div className="flex flex-wrap items-center gap-2">
        {times.map((t, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the list is positional; duplicates are allowed while typing
          <span key={i} className="inline-flex items-center gap-1">
            <TimeInput
              label={`Run time ${i + 1}`}
              value={t}
              onChange={(v) => onChange(times.map((x, j) => (j === i ? v : x)))}
            />
            {times.length > 1 ? (
              <button
                type="button"
                aria-label={`Remove ${t || 'time'}`}
                className="grid size-8 place-items-center rounded-full text-ink-3 hover:bg-accent-soft hover:text-ink"
                onClick={() => onChange(times.filter((_, j) => j !== i))}
              >
                <X size={14} />
              </button>
            ) : null}
          </span>
        ))}
        <Button
          size="sm"
          variant="ghost"
          icon={<Plus size={14} />}
          onClick={() => {
            const last = times[times.length - 1] ?? '09:00';
            const [h, m] = last.split(':').map(Number);
            const next = `${String(((h ?? 9) + 3) % 24).padStart(2, '0')}:${String(m ?? 0).padStart(2, '0')}`;
            onChange([...times, next]);
          }}
        >
          Add time
        </Button>
      </div>
      <FieldError>{error}</FieldError>
    </fieldset>
  );
}

/** Create or edit a schedule with the builder: when it runs, on which days, and what it does. */
export function ScheduleEditor({
  open,
  schedule,
  onClose,
}: {
  open: boolean;
  /** null creates a new schedule. */
  schedule: Schedule | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const threads = useThreads();
  const promptId = useId();
  const threadId = useId();
  const everyId = useId();
  const onceId = useId();
  const cronId = useId();
  const gateId = useId();
  // A one-off's date and time are entered and shown in the box's zone, like every other schedule time.
  const timeZone = useBoxTimeZone();
  const [d, setD] = useState<ScheduleDraft>(() => emptyDraft(Date.now(), timeZone));
  const [touched, setTouched] = useState(false);
  useEffect(() => {
    if (!open) return;
    setD(schedule ? draftFromSchedule(schedule, Date.now(), timeZone) : emptyDraft(Date.now(), timeZone));
    setTouched(false);
  }, [open, schedule, timeZone]);

  const set = <K extends keyof ScheduleDraft>(k: K, v: ScheduleDraft[K]) => setD((cur) => ({ ...cur, [k]: v }));
  const errors: DraftErrors = useMemo(() => validateDraft(d), [d]);
  const shown: DraftErrors = touched ? errors : {};
  const valid = Object.keys(errors).length === 0;
  const preview = useMemo(() => {
    const e = validateDraft(d);
    if (e.every || e.window || e.days || e.runTimes || e.onceAt || e.cron) return null;
    return describeSpec(specFromDraft(d), undefined, d.timeZone);
  }, [d]);

  const save = useMutation({
    mutationFn: () =>
      schedule
        ? api.call('PATCH /schedules/:id', { params: { id: schedule.id }, body: updateBody(d) })
        : api.call('POST /schedules', { body: createBody(d) }),
    onSuccess: (s) => {
      qc.setQueryData<Schedule[]>(sk.schedules, (list) =>
        list ? (list.some((x) => x.id === s.id) ? list.map((x) => (x.id === s.id ? s : x)) : [...list, s]) : list,
      );
      void qc.invalidateQueries({ queryKey: sk.schedules });
      toast.success(schedule ? 'Schedule saved' : 'Schedule created', {
        body: describeSpec(s.spec, undefined, timeZone),
      });
      onClose();
    },
    onError: (e) => toast.error('Schedule not saved', { body: errorMessage(e) }),
  });

  const kindOptions =
    d.kind === 'always' ? [...KIND_OPTIONS, { value: 'always' as const, label: 'Always on' }] : KIND_OPTIONS;
  const threadOptions = [
    { value: '', label: 'Main' },
    ...(threads.data ?? [])
      .filter((t) => t.id !== 0 && !t.hidden)
      .map((t) => ({ value: String(t.id), label: t.title ?? `Chat ${t.id}` })),
  ];
  if (d.threadId !== null && !threadOptions.some((o) => o.value === String(d.threadId))) {
    threadOptions.push({ value: String(d.threadId), label: `Chat ${d.threadId}` });
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={schedule ? 'Edit schedule' : 'New schedule'}
      className={`max-w-xl ${SCROLL_DIALOG}`}
    >
      <form
        className="flex flex-col gap-5"
        data-testid="schedule-editor"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          setTouched(true);
          if (valid) save.mutate();
        }}
      >
        <TextField
          label="Name"
          value={d.name}
          onChange={(e) => set('name', e.target.value)}
          placeholder="Morning inbox sweep"
          error={shown.name ?? null}
          data-autofocus
        />

        <div className="flex flex-col gap-3">
          <Segmented label="How often" value={d.kind} options={kindOptions} onChange={(k) => set('kind', k)} />

          {d.kind === 'times' ? (
            <RunTimes times={d.runTimes} onChange={(t) => set('runTimes', t)} error={shown.runTimes} />
          ) : null}

          {d.kind === 'interval' ? (
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <label htmlFor={everyId} className="text-[14.5px] text-ink">
                  Every
                </label>
                <input
                  id={everyId}
                  type="number"
                  min={1}
                  step={1}
                  inputMode="numeric"
                  value={Number.isFinite(d.everyValue) ? d.everyValue : ''}
                  onChange={(e) => set('everyValue', e.target.value === '' ? Number.NaN : Number(e.target.value))}
                  className={inputClass('w-24 tabular-nums')}
                  aria-invalid={shown.every ? true : undefined}
                />
                <Select
                  aria-label="Unit"
                  value={d.everyUnit}
                  options={EVERY_UNITS.map((u) => ({ value: u.unit, label: u.label }))}
                  onChange={(e) => set('everyUnit', e.target.value as EveryUnit)}
                />
              </div>
              <FieldError>{shown.every}</FieldError>
              <Row label="Only between" hint="Skip runs outside these hours.">
                <Switch checked={d.windowOn} onChange={(v) => set('windowOn', v)} label="Only between set hours" />
              </Row>
              {d.windowOn ? (
                <div className="flex flex-wrap items-center gap-2">
                  <TimeInput label="Window start" value={d.windowStart} onChange={(v) => set('windowStart', v)} />
                  <span className="text-ink-3">and</span>
                  <TimeInput label="Window end" value={d.windowEnd} onChange={(v) => set('windowEnd', v)} />
                </div>
              ) : null}
              <FieldError>{shown.window}</FieldError>
            </div>
          ) : null}

          {d.kind === 'once' ? (
            <div className="flex flex-col gap-1.5">
              <label htmlFor={onceId} className="text-[13px] font-medium text-ink-2">
                On
              </label>
              <input
                id={onceId}
                type="datetime-local"
                value={d.onceAt}
                onChange={(e) => set('onceAt', e.target.value)}
                className={inputClass('w-full sm:max-w-xs')}
                aria-invalid={shown.onceAt ? true : undefined}
              />
              <FieldError>{shown.onceAt}</FieldError>
            </div>
          ) : null}

          {d.kind === 'cron' ? (
            <div className="flex flex-col gap-1.5">
              <label htmlFor={cronId} className="text-[13px] font-medium text-ink-2">
                Cron expression (box time zone)
              </label>
              <input
                id={cronId}
                value={d.cron}
                onChange={(e) => set('cron', e.target.value)}
                spellCheck={false}
                autoComplete="off"
                className={inputClass('w-full font-mono sm:max-w-xs')}
                aria-invalid={shown.cron ? true : undefined}
              />
              <FieldError>{shown.cron}</FieldError>
            </div>
          ) : null}

          {d.kind === 'always' ? (
            <p className="text-[14px] text-ink-2">
              Kept running by the box and restarted after {d.restartBackoff || 'a short pause'} if it stops.
            </p>
          ) : null}

          {d.kind === 'interval' || d.kind === 'times' || d.kind === 'cron' ? (
            <DayPicker days={d.days} onChange={(v) => set('days', v)} error={shown.days} />
          ) : null}

          {preview ? (
            <p
              className="rounded-2xl bg-accent-soft px-3.5 py-2.5 text-[14px] text-ink"
              data-testid="schedule-preview"
              aria-live="polite"
            >
              {preview}
            </p>
          ) : null}
        </div>

        {d.actionKind === 'prompt' ? (
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <label htmlFor={promptId} className="text-[13px] font-medium text-ink-2">
                What should it do?
              </label>
              <textarea
                id={promptId}
                value={d.prompt}
                onChange={(e) => set('prompt', e.target.value)}
                rows={4}
                placeholder="Check my inbox for anything urgent and tell me only if something needs me today."
                aria-invalid={shown.prompt ? true : undefined}
                className="resize-y rounded-2xl border border-line bg-glass-strong px-4 py-3 text-[16px] text-ink outline-none placeholder:text-ink-3 focus:border-accent sm:text-[15px] focus:shadow-[0_0_0_4px_var(--accent-soft)]"
              />
              <FieldError>{shown.prompt}</FieldError>
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor={threadId} className="text-[13px] font-medium text-ink-2">
                Reply in
              </label>
              <Select
                id={threadId}
                value={d.threadId === null ? '' : String(d.threadId)}
                options={threadOptions}
                onChange={(e) => set('threadId', e.target.value === '' ? null : Number(e.target.value))}
                className="sm:max-w-xs"
              />
            </div>
          </div>
        ) : d.keptAction ? (
          <p className="text-[14px] text-ink-2">{describeAction(d.keptAction)}. The action is set by its owner.</p>
        ) : null}

        <details className="text-[14px]">
          <summary className="cursor-pointer text-ink-2">Advanced</summary>
          <div className="mt-3 flex flex-col gap-1.5">
            <label htmlFor={gateId} className="text-[13px] font-medium text-ink-2">
              Gate tool
            </label>
            <input
              id={gateId}
              value={d.gateTool}
              onChange={(e) => set('gateTool', e.target.value)}
              placeholder="gmail.work.has_unread"
              spellCheck={false}
              autoComplete="off"
              className={inputClass('w-full font-mono text-[16px] sm:text-[14px]')}
            />
            <p className="text-[12.5px] text-ink-3">
              Runs first; when it answers wake: false, the run is skipped without using the model.
            </p>
          </div>
        </details>

        <Row label="Enabled">
          <Switch checked={d.enabled} onChange={(v) => set('enabled', v)} label="Enabled" />
        </Row>

        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={save.isPending}>
            {schedule ? 'Save' : 'Create'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
