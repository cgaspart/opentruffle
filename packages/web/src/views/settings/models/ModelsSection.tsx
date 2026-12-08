import type { EngineProfile, EngineStatus, RunTrigger, SystemStatus } from '@opentruffle/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { cx } from '../../../components/ui/cx';
import { api } from '../../../lib/api';
import { errorMessage, toast } from '../../../lib/toast';
import { sk } from '../data';
import { formatGiB, formatMs, formatRate, formatUptime, percent } from '../system/format';
import { Badge, ConfirmDialog, Loaded, Panel, SectionHeader, type Tone } from '../ui';

export const PROFILES: readonly { value: EngineProfile; label: string; hint: string; dream: boolean }[] = [
  {
    value: 'standard',
    label: 'Standard',
    hint: 'Qwen4 35B on llama.cpp with Dream adapters. The best balance.',
    dream: true,
  },
  {
    value: 'lean',
    label: 'Lean',
    hint: 'A smaller quantization and no reranker. Leaves memory for other work.',
    dream: true,
  },
  {
    value: 'turbo',
    label: 'Turbo',
    hint: 'The same model on Gufo, about three times faster to read long prompts. Dream adapters are not applied.',
    dream: false,
  },
  {
    value: 'max',
    label: 'Max',
    hint: 'The largest model the box can hold, on Gufo. Dream is off.',
    dream: false,
  },
];

const ENGINE_LABEL: Record<EngineStatus['unit'], string> = {
  'ot-llm-core': 'Core model',
  'ot-llm-embed': 'Embeddings',
  'ot-gufo': 'Gufo',
  'ot-searxng': 'Web search',
  'ot-browser': 'Browser',
};

export function engineTone(e: EngineStatus): Tone {
  if (e.state === 'failed' || e.health?.status === 'error' || e.health?.status === 'down') return 'stop';
  if (e.state === 'activating' || e.health?.status === 'loading') return 'warn';
  if (e.state === 'active') return 'go';
  return 'muted';
}

export function engineLabel(e: EngineStatus): string {
  if (e.state === 'failed') return 'Failed';
  if (e.health?.status === 'loading' || e.state === 'activating') return 'Starting';
  if (e.health?.status === 'error' || e.health?.status === 'down') return 'Not responding';
  if (e.state === 'active') return 'Running';
  if (e.state === 'inactive') return 'Stopped';
  return 'Unknown';
}

const TRIGGER_LABEL: Record<RunTrigger, string> = {
  user: 'Your messages',
  card: 'Home cards',
  schedule: 'Schedules',
  proactive: 'Proactive',
  worker: 'Background workers',
  dream: 'Dream',
  api: 'API',
};

function ProfilePanel({ current }: { current: EngineProfile }) {
  const qc = useQueryClient();
  const [pending, setPending] = useState<EngineProfile | null>(null);
  const save = useMutation({
    mutationFn: (profile: EngineProfile) => api.call('PUT /system/profile', { body: { profile } }),
    onSuccess: (r) => {
      qc.setQueryData(sk.systemProfile, r);
      void qc.invalidateQueries({ queryKey: sk.systemStatus });
      toast.success(`Switching to ${PROFILES.find((p) => p.value === r.profile)?.label ?? r.profile}`, {
        body: 'The model restarts; replies pause for a minute or two.',
      });
      setPending(null);
    },
    onError: (e) => toast.error('Profile not changed', { body: errorMessage(e) }),
  });
  const target = PROFILES.find((p) => p.value === pending);
  return (
    <Panel title="Profile" description="Which engine and model the box runs." testId="model-profile">
      <div role="radiogroup" aria-label="Model profile" className="grid gap-2 sm:grid-cols-2">
        {PROFILES.map((p) => {
          const on = p.value === current;
          return (
            // biome-ignore lint/a11y/useSemanticElements: a card-style radio with a title and description
            <button
              key={p.value}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => !on && setPending(p.value)}
              className={cx(
                'flex flex-col items-start gap-1 rounded-[18px] border px-3.5 py-3 text-left transition-colors',
                on ? 'border-accent bg-accent-soft' : 'border-line hover:border-line-strong',
              )}
            >
              <span className="flex items-center gap-2 text-[15px] font-medium text-ink">
                {p.label}
                {on ? <Badge tone="accent">Current</Badge> : null}
              </span>
              <span className="text-[13px] text-ink-3">{p.hint}</span>
            </button>
          );
        })}
      </div>
      <ConfirmDialog
        open={pending !== null}
        onClose={() => setPending(null)}
        title={`Switch to ${target?.label ?? ''}?`}
        body={
          <>
            The model engine restarts, which takes a minute or two. Work in progress waits and continues afterwards.
            {target && !target.dream ? ' Dream adapters are not used in this profile.' : ''}
          </>
        }
        confirmLabel="Switch"
        tone="primary"
        busy={save.isPending}
        onConfirm={() => pending && save.mutate(pending)}
      />
    </Panel>
  );
}

function Meter({ label, used, total }: { label: string; used: number; total: number | null }) {
  const pct = percent(used, total);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex justify-between text-[13px]">
        <span className="text-ink-2">{label}</span>
        <span className="tabular-nums text-ink-3">
          {formatGiB(used)} of {formatGiB(total)}
        </span>
      </div>
      {/* biome-ignore lint/a11y/useSemanticElements: native <meter> cannot be styled consistently across browsers */}
      <div
        className="h-2 overflow-hidden rounded-full bg-accent-soft"
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct ?? 0}
      >
        <div
          className={cx('h-full rounded-full', (pct ?? 0) > 90 ? 'bg-stop' : 'bg-accent')}
          style={{ width: `${pct ?? 0}%` }}
        />
      </div>
    </div>
  );
}

function StatusPanels({ s }: { s: SystemStatus }) {
  const latency = (Object.keys(s.latency) as RunTrigger[]).filter((k) => s.latency[k]);
  return (
    <>
      <Panel title="Engines" description={`Version ${s.version} · up ${formatUptime(s.uptime_s)}`} testId="engines">
        <ul>
          {s.engines.map((e) => (
            <li
              key={e.unit}
              className="flex flex-wrap items-center justify-between gap-2 border-line py-2.5 first:pt-0 last:pb-0 [&+&]:border-t"
            >
              <div className="min-w-0">
                <div className="text-[14.5px] font-medium text-ink">{ENGINE_LABEL[e.unit]}</div>
                <div className="text-[12.5px] text-ink-3">
                  {e.unit}
                  {e.tok_s?.decode !== undefined ? ` · ${formatRate(e.tok_s.decode)} out` : ''}
                  {e.tok_s?.prefill !== undefined ? ` · ${formatRate(e.tok_s.prefill)} in` : ''}
                  {e.health?.detail ? ` · ${e.health.detail}` : ''}
                </div>
              </div>
              <Badge tone={engineTone(e)}>{engineLabel(e)}</Badge>
            </li>
          ))}
        </ul>
      </Panel>
      <Panel title="Speed and memory" testId="model-stats">
        <dl className="mb-4 grid grid-cols-2 gap-3">
          <div className="rounded-[16px] bg-accent-soft px-3 py-2.5">
            <dt className="text-[12.5px] text-ink-3">Reading prompts</dt>
            <dd className="text-[18px] font-semibold tabular-nums text-ink">{formatRate(s.tok_s.prefill)}</dd>
          </div>
          <div className="rounded-[16px] bg-accent-soft px-3 py-2.5">
            <dt className="text-[12.5px] text-ink-3">Writing replies</dt>
            <dd className="text-[18px] font-semibold tabular-nums text-ink">{formatRate(s.tok_s.decode)}</dd>
          </div>
        </dl>
        <div className="flex flex-col gap-3">
          <Meter label="Memory" used={s.memory.used_bytes} total={s.memory.total_bytes} />
          {s.memory.gtt_used_bytes !== null ? (
            <Meter label="Graphics memory" used={s.memory.gtt_used_bytes} total={s.memory.gtt_total_bytes} />
          ) : null}
        </div>
      </Panel>
      <Panel title="Slots" description="Conversations the model can hold at once." testId="slots">
        <ul className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {s.slots.map((sl) => {
            const ctx = sl.n_ctx && sl.n_past !== undefined ? percent(sl.n_past, sl.n_ctx) : null;
            return (
              <li key={sl.id} className="rounded-[16px] border border-line px-3 py-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-[13.5px] font-medium text-ink">Slot {sl.id}</span>
                  <Badge tone={sl.busy ? 'accent' : 'muted'}>{sl.busy ? 'Busy' : 'Free'}</Badge>
                </div>
                <div className="mt-1 text-[12px] text-ink-3">
                  {sl.thread_id !== null && sl.thread_id !== undefined
                    ? `Chat ${sl.thread_id === 0 ? 'Main' : sl.thread_id}`
                    : 'Idle'}
                  {ctx !== null ? ` · ${ctx}% context` : ''}
                </div>
              </li>
            );
          })}
        </ul>
        <p className="mt-3 text-[12.5px] text-ink-3">
          Jobs: {s.jobs.running} running, {s.jobs.queued} waiting
          {s.jobs.failed_24h ? `, ${s.jobs.failed_24h} failed today` : ''}
        </p>
      </Panel>
      {latency.length ? (
        <Panel title="Time to finish" description="How long tasks take from start to answer." testId="latency">
          <table className="w-full text-[13.5px]">
            <thead>
              <tr className="text-left text-[12px] text-ink-3">
                <th scope="col" className="pb-1.5 font-medium">
                  Started by
                </th>
                <th scope="col" className="pb-1.5 text-right font-medium">
                  Typical
                </th>
                <th scope="col" className="pb-1.5 text-right font-medium">
                  Slow (p90)
                </th>
              </tr>
            </thead>
            <tbody>
              {latency.map((k) => {
                const l = s.latency[k]!;
                return (
                  <tr key={k} className="border-t border-line">
                    <td className="py-1.5 text-ink">
                      {TRIGGER_LABEL[k]} <span className="text-ink-3">({l.n})</span>
                    </td>
                    <td className="py-1.5 text-right tabular-nums text-ink-2">{formatMs(l.p50_ms)}</td>
                    <td className="py-1.5 text-right tabular-nums text-ink-2">{formatMs(l.p90_ms)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Panel>
      ) : null}
    </>
  );
}

/** Settings → Models (§2, §5.3): profile, engine health, speed, slots and memory. */
export function ModelsSection() {
  const profile = useQuery({
    queryKey: sk.systemProfile,
    queryFn: ({ signal }) => api.call('GET /system/profile', { signal }),
  });
  const status = useQuery({
    queryKey: sk.systemStatus,
    queryFn: ({ signal }) => api.call('GET /system/status', { signal }),
    refetchInterval: 5000,
  });
  return (
    <div>
      <SectionHeader
        title="Models"
        description="Everything runs on the box. Nothing is sent to a cloud model unless you allow it under Privacy."
      />
      <Loaded query={profile} label="Loading profile">
        {(p) => <ProfilePanel current={p.profile} />}
      </Loaded>
      <Loaded query={status} label="Loading engine status">
        {(s) => <StatusPanels s={s} />}
      </Loaded>
    </div>
  );
}
