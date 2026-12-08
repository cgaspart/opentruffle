import { RunTrigger, type SystemStatus } from '@opentruffle/shared';
import { useQuery } from '@tanstack/react-query';
import { cx } from '../../../components/ui/cx';
import { api } from '../../../lib/api';
import { EXTRA, StorageStatus } from '../../../lib/extras';
import { sk } from '../data';
import { Badge, Loaded, Panel, type Tone } from '../ui';
import { formatGiB, formatMs, percent } from './format';

export const TRIGGER_LABEL: Record<RunTrigger, string> = {
  user: 'Your messages',
  card: 'Home cards',
  schedule: 'Schedules',
  proactive: 'Proactive',
  worker: 'Background workers',
  dream: 'Dream',
  api: 'API',
};

export interface LatencyRow {
  trigger: RunTrigger;
  label: string;
  n: number;
  p50: string;
  p90: string;
  p99: string;
}

/** O9 rows in a stable order (the RunTrigger order), only triggers with finished runs. */
export function latencyRows(latency: SystemStatus['latency']): LatencyRow[] {
  return RunTrigger.options.flatMap((t) => {
    const l = latency[t];
    if (!l || l.n <= 0) return [];
    return [
      {
        trigger: t,
        label: TRIGGER_LABEL[t],
        n: l.n,
        p50: formatMs(l.p50_ms),
        p90: formatMs(l.p90_ms),
        p99: formatMs(l.p99_ms),
      },
    ];
  });
}

/**
 * "Useful speed" (O9): how long tasks take from start to answer, per what started them, over
 * the finished runs of the last 7 days.
 */
export function LatencyPanel() {
  const status = useQuery({
    queryKey: sk.systemStatus,
    queryFn: ({ signal }) => api.call('GET /system/status', { signal }),
    refetchInterval: 30_000,
  });
  return (
    <Panel
      title="Time to finish"
      description="How long tasks take from start to answer, over the last 7 days."
      testId="latency"
    >
      <Loaded query={status} label="Loading task times">
        {(s) => {
          const rows = latencyRows(s.latency);
          if (!rows.length) return <p className="text-[14px] text-ink-3">No finished tasks in the last 7 days yet.</p>;
          return (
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
                  <th scope="col" className="pb-1.5 text-right font-medium">
                    Slowest (p99)
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.trigger} className="border-t border-line" data-testid={`latency-${r.trigger}`}>
                    <td className="py-1.5 text-ink">
                      {r.label} <span className="text-ink-3">({r.n})</span>
                    </td>
                    <td className="py-1.5 text-right tabular-nums text-ink-2">{r.p50}</td>
                    <td className="py-1.5 text-right tabular-nums text-ink-2">{r.p90}</td>
                    <td className="py-1.5 text-right tabular-nums text-ink-2">{r.p99}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          );
        }}
      </Loaded>
    </Panel>
  );
}

const STORAGE_TONE: Record<StorageStatus['level'], { tone: Tone; label: string }> = {
  ok: { tone: 'go', label: 'Plenty of space' },
  low: { tone: 'warn', label: 'Getting full' },
  critical: { tone: 'stop', label: 'Almost full' },
};

/** Device health: free space on the disk that holds the box's data. */
export function StoragePanel() {
  const query = useQuery({
    queryKey: sk.storage,
    queryFn: ({ signal }) => api.extra(EXTRA.storage, StorageStatus, { signal }),
    refetchInterval: 60_000,
  });
  return (
    <Panel title="Storage" testId="storage">
      <Loaded query={query} label="Checking storage">
        {(s) => {
          const pct = percent(s.used_bytes, s.total_bytes) ?? 0;
          const tone = STORAGE_TONE[s.level];
          return (
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between text-[13.5px]">
                <span className="text-ink-2">
                  {formatGiB(s.free_bytes)} free of {formatGiB(s.total_bytes)}
                </span>
                <Badge tone={tone.tone}>{tone.label}</Badge>
              </div>
              {/* biome-ignore lint/a11y/useSemanticElements: native <meter> cannot be styled consistently across browsers */}
              <div
                className="h-2 overflow-hidden rounded-full bg-accent-soft"
                role="meter"
                aria-label="Disk used"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={pct}
              >
                <div
                  className={cx('h-full rounded-full', s.level === 'ok' ? 'bg-accent' : 'bg-stop')}
                  style={{ width: `${pct}%` }}
                />
              </div>
              {s.level !== 'ok' ? (
                <p className="text-[13px] text-ink-3" role="status">
                  Dream, backups and model downloads need room. Remove unused models (ot models) or old exports to free
                  space.
                </p>
              ) : null}
            </div>
          );
        }}
      </Loaded>
    </Panel>
  );
}
