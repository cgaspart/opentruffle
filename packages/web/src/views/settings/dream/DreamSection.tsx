import type { Adapter, DreamSettings, DreamStatus } from '@opentruffle/shared';
import { ArrowCounterClockwise, Info, MoonStars, Wrench } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { Button, buttonClass } from '../../../components/ui/Button';
import { api } from '../../../lib/api';
import { useBoxTimeZone } from '../../../lib/auth';
import { useEvent } from '../../../lib/events';
import { qk } from '../../../lib/query';
import { errorMessage, toast } from '../../../lib/toast';
import { awaitActivation, type DreamsOverview } from '../../dream/data';
import { adaptersServe, DEFERRED_SWITCH } from '../../dream/format';
import { sk } from '../data';
import { formatWhen } from '../schedules/spec';
import { Badge, ConfirmDialog, EmptyState, Loaded, Panel, Row, SectionHeader, Switch, type Tone } from '../ui';
import { DreamWindowFields, dreamWindowError } from './DreamWindowFields';

export function dreamModeNote(s: Pick<DreamStatus, 'mode' | 'mode_reason'>): string | null {
  switch (s.mode) {
    case 'weights':
      return null;
    case 'insights_only':
      return `Training is off on this box${s.mode_reason ? ` (${s.mode_reason})` : ''}. Each night it still reviews the day and writes insights, but the model itself does not change.`;
    case 'disabled_profile':
      return 'The current model profile leaves no room for Dream. Switch to Standard or Lean (or Turbo) under Models to train at night.';
    case 'disabled':
      return 'Dream is switched off.';
  }
}

const ADAPTER_STATUS: Record<Adapter['status'], { label: string; tone: Tone }> = {
  active: { label: 'In use', tone: 'go' },
  candidate: { label: 'Being checked', tone: 'accent' },
  previous: { label: 'Previous', tone: 'muted' },
  retired: { label: 'Retired', tone: 'muted' },
  rejected: { label: 'Did not pass', tone: 'stop' },
};

function useDreams() {
  return useQuery({
    queryKey: sk.dreams,
    queryFn: ({ signal }) => api.call('GET /dreams', { signal }),
  });
}

function useSaveDreamSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: DreamSettings) => api.call('PUT /dreams/settings', { body }),
    onMutate: async (body) => {
      await qc.cancelQueries({ queryKey: sk.dreamSettings });
      const prev = qc.getQueryData<DreamSettings>(sk.dreamSettings);
      qc.setQueryData(sk.dreamSettings, body);
      return { prev };
    },
    onError: (e, _b, ctx) => {
      if (ctx?.prev) qc.setQueryData(sk.dreamSettings, ctx.prev);
      toast.error('Dream settings not saved', { body: errorMessage(e) });
    },
    onSuccess: (next) => {
      qc.setQueryData(sk.dreamSettings, next);
      void qc.invalidateQueries({ queryKey: qk.settings });
      void qc.invalidateQueries({ queryKey: sk.dreams, exact: true });
    },
  });
}

function SettingsPanel({ value }: { value: DreamSettings }) {
  const save = useSaveDreamSettings();
  // Times are edited locally and saved only once the window is valid.
  const [draft, setDraft] = useState<Pick<DreamSettings, 'window' | 'duration'> | null>(null);
  const shown = draft ?? { window: value.window, duration: value.duration };
  return (
    <Panel title="Overnight" testId="dream-settings">
      <Row label="Dream at night" hint="Learn from the day and fine-tune the model while the box is idle.">
        <Switch
          checked={value.enabled}
          onChange={(enabled) => save.mutate({ ...value, enabled })}
          label="Dream at night"
        />
      </Row>
      <DreamWindowFields
        value={shown}
        disabled={!value.enabled}
        onChange={(next) => {
          if (dreamWindowError(next.window[0], next.window[1])) {
            setDraft(next);
            return;
          }
          setDraft(null);
          save.mutate({ ...value, ...next });
        }}
      />
      <Row label="Review lessons first" hint="See tonight’s lessons on the Dream page and reject any before it trains.">
        <Switch
          checked={value.review_before}
          disabled={!value.enabled}
          onChange={(review_before) => save.mutate({ ...value, review_before })}
          label="Review lessons first"
        />
      </Row>
    </Panel>
  );
}

function AdaptersPanel({ status, adapters }: { status: DreamStatus; adapters: Adapter[] }) {
  const qc = useQueryClient();
  const tz = useBoxTimeZone();
  const [confirmReset, setConfirmReset] = useState(false);
  const [confirmActivate, setConfirmActivate] = useState<Adapter | null>(null);
  const finishSwitch = (msg: string, targetId: string | null) => (next: DreamStatus) => {
    qc.setQueryData<DreamsOverview>(sk.dreams, (d) => (d ? { ...d, status: next } : d));
    const serves = adaptersServe(next.mode);
    void qc.invalidateQueries({ queryKey: qk.dreamAll });
    toast.success(msg, {
      body: serves ? 'The model reloads in a moment.' : DEFERRED_SWITCH,
    });
    if (serves && next.active_adapter_id !== targetId) void awaitActivation(qc, targetId);
  };
  const activate = useMutation({
    mutationFn: (id: string) => api.call('POST /adapters/:id/activate', { params: { id } }),
    onSuccess: (next, id) => {
      finishSwitch('Switched version', id)(next);
      setConfirmActivate(null);
    },
    onError: (e) => toast.error('Could not switch', { body: errorMessage(e) }),
  });
  const reset = useMutation({
    mutationFn: () => api.call('POST /adapters/reset'),
    onSuccess: (next) => {
      finishSwitch('Back to the base model', null)(next);
      setConfirmReset(false);
    },
    onError: (e) => toast.error('Could not reset', { body: errorMessage(e) }),
  });
  const sorted = [...adapters].sort((a, b) => b.created_at - a.created_at);
  const deferred = !adaptersServe(status.mode);
  return (
    <Panel
      title="Versions"
      description="Each night that passes its checks becomes a new version. You can go back at any time."
      actions={
        status.active_adapter_id ? (
          <Button
            size="sm"
            variant="ghost"
            icon={<ArrowCounterClockwise size={14} />}
            onClick={() => setConfirmReset(true)}
          >
            Reset to base
          </Button>
        ) : null
      }
      testId="adapters"
    >
      {sorted.length === 0 ? (
        <EmptyState title="No versions yet" body="After its first night of training, versions appear here." />
      ) : (
        <ul>
          {sorted.map((a) => {
            const st = ADAPTER_STATUS[a.status];
            return (
              <li
                key={a.id}
                className="flex flex-col items-start gap-2 border-line py-2.5 first:pt-0 last:pb-0 [&+&]:border-t sm:flex-row sm:items-center sm:justify-between"
                data-testid="adapter-row"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[14.5px] font-medium text-ink">
                      {formatWhen(a.created_at, Date.now(), undefined, tz)}
                    </span>
                    <Badge tone={st.tone}>{st.label}</Badge>
                  </div>
                  {/* Training figures (rank, loss) are on the Dream page; here it is which model. */}
                  <p className="mt-0.5 truncate text-[12.5px] text-ink-3">
                    Built on {a.base_model}
                    {a.metrics?.consolidation ? ' · earlier nights combined' : ''}
                  </p>
                </div>
                {a.status === 'previous' || a.status === 'retired' ? (
                  <Button
                    size="sm"
                    loading={activate.isPending && activate.variables === a.id}
                    onClick={() => setConfirmActivate(a)}
                  >
                    Use this version
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      <ConfirmDialog
        open={confirmActivate !== null}
        onClose={() => setConfirmActivate(null)}
        title="Use this version?"
        body={
          deferred
            ? `Later versions stay saved, so you can switch back at any time. ${DEFERRED_SWITCH}`
            : 'The model restarts with this version, which takes about a minute. Later versions stay saved, so you can switch back at any time.'
        }
        confirmLabel="Use this version"
        tone="primary"
        busy={activate.isPending}
        onConfirm={() => confirmActivate && activate.mutate(confirmActivate.id)}
      />
      <ConfirmDialog
        open={confirmReset}
        onClose={() => setConfirmReset(false)}
        title="Reset to the base model?"
        body={
          deferred
            ? `It stops using what it trained into the model. Memories and insights are kept, and the next night starts fresh from the base. ${DEFERRED_SWITCH}`
            : 'It stops using what it trained into the model. Memories and insights are kept, and the next night starts fresh from the base.'
        }
        confirmLabel="Reset"
        busy={reset.isPending}
        onConfirm={() => reset.mutate()}
      />
    </Panel>
  );
}

/** Settings → Dream (§4.7, §5.3): enable, window, depth, review-before and adapter versions. */
export function DreamSection() {
  const qc = useQueryClient();
  const [confirmDoctor, setConfirmDoctor] = useState(false);
  const settings = useQuery({
    queryKey: sk.dreamSettings,
    queryFn: ({ signal }) => api.call('GET /dreams/settings', { signal }),
  });
  const dreams = useDreams();
  useEvent('dream.finished', () => void qc.invalidateQueries({ queryKey: qk.dreamAll }));
  const doctor = useMutation({
    mutationFn: () => api.call('POST /dreams/doctor', { body: {} }),
    onSuccess: (r) => {
      setConfirmDoctor(false);
      void qc.invalidateQueries({ queryKey: qk.dreamAll });
      if (r.skipped) {
        toast.info('Dream check skipped', { body: r.reason ?? 'This profile does not support training.' });
      } else if (r.ok) {
        toast.success('Dream check passed', { body: 'This box is ready for training.' });
      } else {
        toast.error('Dream check did not pass', { body: r.reason ?? 'Dream remains in insights-only mode.' });
      }
    },
    onError: (e) => {
      setConfirmDoctor(false);
      toast.error('Dream check could not run', { body: errorMessage(e) });
    },
  });
  const note = dreams.data ? dreamModeNote(dreams.data.status) : null;
  const status = dreams.data?.status;
  // The window below is box-local wall-clock time, so the next night is shown in the box's zone.
  const tz = useBoxTimeZone();
  const when = (ts: number) => formatWhen(ts, Date.now(), undefined, tz);
  return (
    <div>
      <SectionHeader
        title="Dreaming"
        description="At night it reviews what happened, turns it into lessons and trains them into the model."
        actions={
          <Link to="/dream" className={buttonClass('quiet', 'md')}>
            <MoonStars size={16} /> Open Dream
          </Link>
        }
      />
      {note ? (
        <div
          className="mb-4 flex items-start gap-3 rounded-[20px] bg-accent-soft px-4 py-3 text-[14px] text-ink"
          role="note"
          data-testid="dream-mode"
        >
          <Info size={18} className="mt-0.5 shrink-0 text-accent" />
          <div className="min-w-0 flex-1">
            <p className="break-words">{note}</p>
            {status?.mode === 'insights_only' ? (
              <div className="mt-2.5">
                <Button
                  size="sm"
                  icon={<Wrench size={14} />}
                  loading={doctor.isPending}
                  onClick={() => setConfirmDoctor(true)}
                >
                  Run Dream check
                </Button>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
      <ConfirmDialog
        open={confirmDoctor}
        onClose={() => !doctor.isPending && setConfirmDoctor(false)}
        title="Run Dream check?"
        body="This verifies the evaluation pack, training checkpoint, trainer container and adapter serving. The model engine pauses for a few minutes and restarts automatically when the check finishes."
        confirmLabel="Run check"
        tone="primary"
        busy={doctor.isPending}
        onConfirm={() => doctor.mutate()}
      />
      {status?.current && status.phase !== null ? (
        <p className="mb-4 text-[14px] text-ink-2" role="status">
          Dreaming now{status.pct !== null ? ` · ${Math.round(status.pct)}%` : ''}
          {status.back_by ? ` · back by ${when(status.back_by)}` : ''}
        </p>
      ) : status?.next_window_start ? (
        <p className="mb-4 text-[14px] text-ink-2" data-testid="dream-next-night">
          Next night: {when(status.next_window_start)}
        </p>
      ) : null}
      <Loaded query={settings} label="Loading Dream settings">
        {(v) => <SettingsPanel value={v} />}
      </Loaded>
      <Loaded query={dreams} label="Loading versions">
        {(d) => <AdaptersPanel status={d.status} adapters={d.adapters} />}
      </Loaded>
    </div>
  );
}
