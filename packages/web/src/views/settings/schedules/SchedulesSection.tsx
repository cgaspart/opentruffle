import type { Schedule, ScheduleOwner, Settings } from '@opentruffle/shared';
import { MagnifyingGlass, PencilSimple, Play, Plus, Trash } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useState } from 'react';
import { Button } from '../../../components/ui/Button';
import { api } from '../../../lib/api';
import { useBoxTimeZone, useSettings } from '../../../lib/auth';
import { useEvent } from '../../../lib/events';
import { errorMessage, toast } from '../../../lib/toast';
import { merge, sk, usePatchSettings } from '../data';
import {
  Badge,
  ConfirmDialog,
  EmptyState,
  inputClass,
  Loaded,
  Panel,
  Row,
  SectionHeader,
  Select,
  Switch,
  TimeInput,
  useDialogState,
} from '../ui';
import { BriefingFeeds } from './BriefingFeeds';
import { ScheduleEditor } from './ScheduleEditor';
import {
  describeAction,
  describeSpec,
  filterSchedules,
  formatWhen,
  OWNER_LABEL,
  RUN_STATUS_LABEL,
  type ScheduleFilter,
  type ScheduleSort,
  sortSchedules,
} from './spec';

const SORTS: readonly { value: ScheduleSort; label: string }[] = [
  { value: 'next', label: 'Next run' },
  { value: 'name', label: 'Name' },
  { value: 'last', label: 'Last run' },
];
const OWNERS: readonly { value: ScheduleOwner | 'all'; label: string }[] = [
  { value: 'all', label: 'Everyone' },
  { value: 'user', label: 'Yours' },
  { value: 'app', label: 'Apps' },
  { value: 'system', label: 'System' },
];
const STATES: readonly { value: ScheduleFilter['state']; label: string }[] = [
  { value: 'all', label: 'Any state' },
  { value: 'enabled', label: 'On' },
  { value: 'paused', label: 'Paused' },
];

function useToggleSchedule() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string; enabled: boolean }) =>
      api.call('PATCH /schedules/:id', { params: { id: v.id }, body: { enabled: v.enabled } }),
    onMutate: async (v) => {
      await qc.cancelQueries({ queryKey: sk.schedules });
      const prev = qc.getQueryData<Schedule[]>(sk.schedules);
      qc.setQueryData<Schedule[]>(sk.schedules, (l) =>
        l?.map((s) => (s.id === v.id ? { ...s, enabled: v.enabled } : s)),
      );
      return { prev };
    },
    onError: (e, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(sk.schedules, ctx.prev);
      toast.error('Schedule not changed', { body: errorMessage(e) });
    },
    onSuccess: (s) => qc.setQueryData<Schedule[]>(sk.schedules, (l) => l?.map((x) => (x.id === s.id ? s : x))),
  });
}

function ScheduleRow({ s, onEdit, onDelete }: { s: Schedule; onEdit: () => void; onDelete: () => void }) {
  const qc = useQueryClient();
  const toggle = useToggleSchedule();
  const run = useMutation({
    mutationFn: () => api.call('POST /schedules/:id/run', { params: { id: s.id } }),
    onSuccess: () => {
      toast.success(`${s.name} is running`);
      void qc.invalidateQueries({ queryKey: sk.schedules });
    },
    onError: (e) => toast.error('Could not run it', { body: errorMessage(e) }),
  });
  const failing = s.last_status === 'error';
  // Specs like "At 00:30" are box-local, so Next/Last are shown in the box's zone to match them.
  const tz = useBoxTimeZone();
  const when = (ts: number) => formatWhen(ts, Date.now(), undefined, tz);
  return (
    <li
      className="flex flex-col gap-2 border-line py-3 first:pt-0 last:pb-0 [&+&]:border-t sm:flex-row sm:items-start sm:justify-between"
      data-testid="schedule-row"
      data-schedule-id={s.id}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[15px] font-medium text-ink">{s.name}</span>
          {s.owner !== 'user' ? (
            <Badge>{s.app_id ? `${OWNER_LABEL[s.owner]} · ${s.app_id}` : OWNER_LABEL[s.owner]}</Badge>
          ) : null}
          {!s.enabled ? <Badge>Paused</Badge> : null}
          {failing ? <Badge tone="stop">Last run failed</Badge> : null}
        </div>
        <p className="mt-0.5 text-[13.5px] text-ink-2" data-testid="schedule-when">
          {describeSpec(s.spec, undefined, tz)}
        </p>
        <p className="mt-0.5 line-clamp-2 text-[13px] text-ink-3">{describeAction(s.action)}</p>
        <p className="mt-1 text-[12.5px] text-ink-3" data-testid="schedule-next">
          {s.enabled && s.next_run_at !== null ? `Next: ${when(s.next_run_at)}` : 'Not scheduled'}
          {s.last_run_at !== null
            ? ` · Last: ${when(s.last_run_at)}${s.last_status ? ` (${RUN_STATUS_LABEL[s.last_status]})` : ''}`
            : ''}
        </p>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        <Switch
          checked={s.enabled}
          onChange={(enabled) => toggle.mutate({ id: s.id, enabled })}
          label={`${s.name} enabled`}
        />
        <Button
          size="sm"
          icon={<Play size={14} />}
          loading={run.isPending}
          onClick={() => run.mutate()}
          aria-label={`Run ${s.name} now`}
        >
          Run now
        </Button>
        <Button size="sm" icon={<PencilSimple size={14} />} onClick={onEdit} aria-label={`Edit ${s.name}`}>
          Edit
        </Button>
        {s.owner === 'user' ? (
          <Button
            size="sm"
            variant="ghost"
            icon={<Trash size={14} />}
            onClick={onDelete}
            aria-label={`Delete ${s.name}`}
          >
            Delete
          </Button>
        ) : null}
      </div>
    </li>
  );
}

function BriefingPanel({ s }: { s: Settings }) {
  const patch = usePatchSettings();
  const b = s.briefing;
  return (
    <Panel
      title="Morning briefing"
      description="A summary of your day on Home, ready when you wake up."
      testId="briefing"
    >
      <Row label="Daily briefing">
        <Switch
          checked={b.enabled}
          onChange={(enabled) => patch.mutate(merge(s, 'briefing', { enabled }))}
          label="Daily briefing"
        />
      </Row>
      <Row label="Ready by">
        <TimeInput
          label="Briefing time"
          value={b.time}
          disabled={!b.enabled}
          onChange={(time) => time && patch.mutate(merge(s, 'briefing', { time }))}
        />
      </Row>
      <Row
        label="News feeds"
        hint="RSS and Atom feeds it reads for the “Worth knowing” part, alongside web search and your calendar."
        stack
      >
        <BriefingFeeds disabled={!b.enabled} />
      </Row>
    </Panel>
  );
}

/** Settings → Schedules (§1.5 A3/A19, §5.3): every recurring job, with a schedule builder. */
export function SchedulesSection() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as { new?: unknown; id?: string };
  const settings = useSettings();
  const sortId = useId();
  const ownerId = useId();
  const stateId = useId();
  const query = useQuery({
    queryKey: sk.schedules,
    queryFn: ({ signal }) => api.call('GET /schedules', { signal }).then((r) => r.schedules),
  });
  const [filter, setFilter] = useState<ScheduleFilter>({ q: '', owner: 'all', state: 'all' });
  const [sort, setSort] = useState<ScheduleSort>('next');
  const [editor, setEditor] = useState<{ schedule: Schedule | null } | null>(null);
  const [deleting, askDelete, hideDelete] = useDialogState<Schedule>();

  // `?new=1` from the + menu opens a blank editor; `?id=` opens one schedule.
  useEffect(() => {
    if (search.new !== undefined) {
      setEditor({ schedule: null });
      void navigate({ to: '.', search: (s: Record<string, unknown>) => ({ ...s, new: undefined }), replace: true });
    }
  }, [search.new, navigate]);
  useEffect(() => {
    if (!search.id || !query.data) return;
    const s = query.data.find((x) => x.id === search.id);
    if (s) setEditor({ schedule: s });
    void navigate({ to: '.', search: (p: Record<string, unknown>) => ({ ...p, id: undefined }), replace: true });
  }, [search.id, query.data, navigate]);

  useEvent('schedule.fired', () => void qc.invalidateQueries({ queryKey: sk.schedules }));

  const remove = useMutation({
    mutationFn: (s: Schedule) => api.call('DELETE /schedules/:id', { params: { id: s.id } }),
    onSuccess: (_r, s) => {
      qc.setQueryData<Schedule[]>(sk.schedules, (l) => l?.filter((x) => x.id !== s.id));
      toast.success(`${s.name} deleted`);
      hideDelete();
    },
    onError: (e) => toast.error('Not deleted', { body: errorMessage(e) }),
  });

  const visible = useMemo(
    () => (query.data ? sortSchedules(filterSchedules(query.data, filter), sort) : []),
    [query.data, filter, sort],
  );

  return (
    <div>
      <SectionHeader
        title="Schedules"
        description="Things it does on its own: your routines, app syncs and system upkeep."
        actions={
          <Button variant="primary" icon={<Plus size={16} />} onClick={() => setEditor({ schedule: null })}>
            New schedule
          </Button>
        }
      />
      <Panel testId="schedules">
        <div className="mb-4 flex flex-wrap items-end gap-2">
          <label className="relative min-w-0 flex-1 basis-56">
            <span className="sr-only">Search schedules</span>
            <MagnifyingGlass
              size={16}
              className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-ink-3"
            />
            <input
              type="search"
              value={filter.q}
              onChange={(e) => setFilter((f) => ({ ...f, q: e.target.value }))}
              placeholder="Search"
              className={inputClass('w-full pl-10')}
            />
          </label>
          <label htmlFor={ownerId} className="sr-only">
            Owner
          </label>
          <Select
            id={ownerId}
            value={filter.owner}
            options={OWNERS}
            onChange={(e) => setFilter((f) => ({ ...f, owner: e.target.value as ScheduleFilter['owner'] }))}
          />
          <label htmlFor={stateId} className="sr-only">
            State
          </label>
          <Select
            id={stateId}
            value={filter.state}
            options={STATES}
            onChange={(e) => setFilter((f) => ({ ...f, state: e.target.value as ScheduleFilter['state'] }))}
          />
          <label htmlFor={sortId} className="sr-only">
            Sort by
          </label>
          <Select id={sortId} value={sort} options={SORTS} onChange={(e) => setSort(e.target.value as ScheduleSort)} />
        </div>
        <Loaded query={query} label="Loading schedules">
          {(list) =>
            list.length === 0 ? (
              <EmptyState
                title="No schedules yet"
                body="Ask in Convo (“every weekday at 8, check my inbox”) or create one here."
              />
            ) : visible.length === 0 ? (
              <p className="text-[14px] text-ink-3">Nothing matches these filters.</p>
            ) : (
              <ul aria-label="Schedules">
                {visible.map((s) => (
                  <ScheduleRow
                    key={s.id}
                    s={s}
                    onEdit={() => setEditor({ schedule: s })}
                    onDelete={() => askDelete(s)}
                  />
                ))}
              </ul>
            )
          }
        </Loaded>
      </Panel>
      <Loaded query={settings}>{(s) => <BriefingPanel s={s} />}</Loaded>
      <ScheduleEditor open={editor !== null} schedule={editor?.schedule ?? null} onClose={() => setEditor(null)} />
      <ConfirmDialog
        open={deleting !== null}
        onClose={hideDelete}
        title={`Delete ${deleting?.name ?? ''}?`}
        body="It stops running. Past results stay where they were posted."
        confirmLabel="Delete"
        busy={remove.isPending}
        onConfirm={() => deleting && remove.mutate(deleting)}
      />
    </div>
  );
}
