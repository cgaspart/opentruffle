import type { BackupResult, LongJobList, UpdateInfo, UpdateLastResult } from '@opentruffle/shared';
import { Archive, ArrowClockwise, ArrowsClockwise, DownloadSimple, Warning, X } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
import { isReauthRequired, ReauthDialog } from '../../../components/ReauthDialog';
import { Button } from '../../../components/ui/Button';
import { TextField } from '../../../components/ui/Field';
import { Dialog } from '../../../components/ui/Overlay';
import { Spinner } from '../../../components/ui/Spinner';
import { api, isApiError } from '../../../lib/api';
import { clearLocalSession, useBoxTimeZone } from '../../../lib/auth';
import { longJobDetail, longJobEngineText, longJobOpen, longJobStatusText } from '../../../lib/long-job-text';
import { renderMarkdown } from '../../../lib/markdown';
import { errorMessage, toast } from '../../../lib/toast';
import { sk, useAirgap } from '../data';
import { formatWhen } from '../schedules/spec';
import { AirgapNote, Badge, Loaded, Panel, Row, SCROLL_DIALOG, SectionHeader, Select, type Tone } from '../ui';
import { LatencyPanel, StoragePanel } from './DevicePanels';
import { formatBytesShort } from './format';

export const LOG_UNITS: readonly { value: string; label: string }[] = [
  { value: 'opentruffle-core', label: 'Core service' },
  { value: 'ot-llm-core', label: 'Core model' },
  { value: 'ot-llm-embed', label: 'Embeddings' },
  { value: 'ot-llm-rerank', label: 'Reranker' },
  { value: 'ot-gufo', label: 'Gufo' },
  { value: 'ot-searxng', label: 'Web search' },
  { value: 'ot-browser', label: 'Browser' },
];
const TAILS = [
  { value: '100', label: 'Last 100 lines' },
  { value: '200', label: 'Last 200 lines' },
  { value: '500', label: 'Last 500 lines' },
  { value: '2000', label: 'Last 2000 lines' },
];

export const RESET_WORD = 'RESET';

/** While a download runs, poll so the panel moves on by itself. */
export function updatesPollInterval(u: UpdateInfo | undefined): number | false {
  return u?.downloading ? 2000 : false;
}

/** The last update's outcome for people, or null when there was none. */
export function lastUpdateLine(
  r: UpdateLastResult | null | undefined,
  timeZone?: string,
): { tone: Tone; text: string } | null {
  if (!r) return null;
  const when = formatWhen(r.finished_at, Date.now(), undefined, timeZone);
  if (r.ok) {
    return {
      tone: r.dream_doctor === 'failed' ? 'warn' : 'go',
      text: `Updated from ${r.from} to ${r.to} ${when}.${r.dream_doctor === 'failed' ? ' The Dream check afterwards failed.' : ''}`,
    };
  }
  return {
    tone: 'stop',
    text: `The update to ${r.to} ${when} failed and the box went back to ${r.from}.${r.error ? ` ${r.error}` : ''}`,
  };
}

function UpdatesPanel() {
  const qc = useQueryClient();
  const tz = useBoxTimeZone();
  const airgap = useAirgap();
  const query = useQuery({
    queryKey: sk.updates,
    queryFn: ({ signal }) => api.call('GET /system/updates', { signal }),
    refetchInterval: (q) => (q.state.error ? false : updatesPollInterval(q.state.data)),
  });
  const check = useMutation({
    mutationFn: () => api.call('POST /system/updates/check'),
    onSuccess: (u) => {
      qc.setQueryData(sk.updates, u);
      if (!u.available) toast.success('Up to date', { body: `You have the latest release (${u.current}).` });
    },
    onError: (e) => toast.error('Could not check for updates', { body: errorMessage(e) }),
  });
  const apply = useMutation({
    mutationFn: () => api.call('POST /system/updates/apply'),
    onSuccess: (u) => {
      qc.setQueryData(sk.updates, u);
      if (u.downloading)
        toast.success('Downloading the update', {
          body: 'It installs when the download is verified, then the box restarts.',
        });
      else
        toast.success('Updating', {
          body: 'The box restarts when the update is installed. This page reconnects by itself.',
        });
    },
    onError: (e) => toast.error('Update not started', { body: errorMessage(e) }),
  });
  const download = useMutation({
    mutationFn: () => api.call('POST /system/updates/download'),
    onSuccess: (u) => qc.setQueryData(sk.updates, u),
    onError: (e) => toast.error('Download not started', { body: errorMessage(e) }),
  });
  const busy = download.isPending || apply.isPending;
  return (
    <Panel
      id="updates"
      title="Updates"
      actions={
        <Button
          size="sm"
          variant="ghost"
          icon={<ArrowClockwise size={14} />}
          disabled={airgap}
          loading={check.isPending}
          onClick={() => check.mutate()}
        >
          Check now
        </Button>
      }
      testId="updates"
    >
      {airgap ? (
        <div className="mb-3">
          <AirgapNote>Update checks and downloads are off while air-gap is on.</AirgapNote>
        </div>
      ) : null}
      <Loaded query={query} label="Checking">
        {(u: UpdateInfo) => {
          const last = lastUpdateLine(u.last_result, tz);
          const canDownload = u.can_download !== false;
          return (
            <div className="flex flex-col gap-3">
              <Row
                label={u.available && u.latest ? `Version ${u.latest} is available` : `Up to date · ${u.current}`}
                hint={
                  u.checked_at
                    ? `Checked ${formatWhen(u.checked_at, Date.now(), undefined, tz)}${u.enabled ? '' : ' · automatic checks are off (Privacy)'}`
                    : u.enabled
                      ? 'Not checked yet.'
                      : 'Automatic checks are off. Turn them on under Privacy, or check now.'
                }
              >
                {u.available && u.downloading ? (
                  <p
                    className="flex items-center gap-2 text-[14px] text-ink-2"
                    role="status"
                    data-testid="update-downloading"
                  >
                    <Spinner size={14} />
                    {u.apply_after_download ? 'Downloading, then installing…' : 'Downloading…'}
                  </p>
                ) : u.available && (u.downloaded || canDownload) ? (
                  <div className="flex flex-wrap justify-end gap-2">
                    {!u.downloaded ? (
                      <Button
                        variant="ghost"
                        icon={<DownloadSimple size={16} />}
                        disabled={airgap || busy}
                        loading={download.isPending}
                        onClick={() => download.mutate()}
                      >
                        Download
                      </Button>
                    ) : null}
                    <Button
                      variant="primary"
                      icon={<ArrowsClockwise size={16} />}
                      disabled={(airgap && !u.downloaded) || busy}
                      loading={apply.isPending}
                      onClick={() => apply.mutate()}
                    >
                      {u.downloaded ? 'Install and restart' : 'Download and install'}
                    </Button>
                  </div>
                ) : null}
              </Row>
              {u.available && !u.downloaded && !canDownload ? (
                <p className="text-[13.5px] text-ink-3" data-testid="update-manual">
                  This box does not download releases by itself. Update it from a terminal on the box:{' '}
                  <code className="font-mono text-[12.5px]">
                    sudo /opt/opentruffle/current/deploy/install.sh update
                  </code>
                </p>
              ) : null}
              {u.download_error && !u.downloading ? (
                <p className="text-[13.5px] text-stop" role="alert" data-testid="update-error">
                  {u.download_error}
                </p>
              ) : null}
              {u.available && u.notes ? (
                <details className="text-[14px]">
                  <summary className="cursor-pointer text-ink-2">What’s new</summary>
                  <div
                    className="prose-ot mt-2 text-[14.5px]"
                    // biome-ignore lint/security/noDangerouslySetInnerHtml: renderMarkdown sanitizes with DOMPurify
                    dangerouslySetInnerHTML={{ __html: renderMarkdown(u.notes) }}
                  />
                </details>
              ) : null}
              {last ? (
                <div className="flex items-start gap-2 text-[13.5px]" data-testid="update-last-result">
                  <Badge tone={last.tone}>{u.last_result?.ok ? 'Last update' : 'Rolled back'}</Badge>
                  <span className="text-ink-2">{last.text}</span>
                </div>
              ) : null}
            </div>
          );
        }}
      </Loaded>
    </Panel>
  );
}

/** Long-context jobs (§1.4 L4): what the 1M-token mode can do, and the recent jobs. */
function LongJobsPanel() {
  const qc = useQueryClient();
  const tz = useBoxTimeZone();
  const query = useQuery({
    queryKey: sk.longJobs,
    queryFn: ({ signal }) => api.call('GET /long-jobs', { query: { limit: 10 }, signal }),
    // Follow a job while it is queued or running; stop on error.
    refetchInterval: (q) =>
      q.state.error ? false : q.state.data?.jobs.some(longJobOpen) || q.state.data?.engine.active ? 3000 : false,
  });
  const cancel = useMutation({
    mutationFn: (id: string) => api.call('POST /long-jobs/:id/cancel', { params: { id } }).then((r) => r.job),
    onSuccess: () => void qc.invalidateQueries({ queryKey: sk.longJobs }),
    onError: (e) => toast.error('Could not cancel the job', { body: errorMessage(e) }),
  });
  return (
    <Panel
      title="Long-context jobs"
      description="Ask in any conversation to read a whole book, a contract bundle or months of a chat in one pass. The answer is posted back into that conversation."
      testId="long-jobs"
    >
      <Loaded query={query} label="Loading">
        {(d: LongJobList) => (
          <div className="flex flex-col gap-3">
            <p className="text-[14px] text-ink-2" data-testid="long-jobs-engine">
              {longJobEngineText(d.engine)}
            </p>
            {d.jobs.length === 0 ? (
              <p className="text-[14px] text-ink-3">No long jobs yet.</p>
            ) : (
              <ul className="flex flex-col gap-2">
                {d.jobs.map((j) => (
                  <li key={j.id}>
                    <Row
                      label={j.title}
                      hint={[
                        longJobStatusText(j),
                        formatWhen(j.created_at, Date.now(), undefined, tz),
                        longJobDetail(j),
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    >
                      {longJobOpen(j) ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={<X size={14} />}
                          loading={cancel.isPending && cancel.variables === j.id}
                          onClick={() => cancel.mutate(j.id)}
                        >
                          Cancel
                        </Button>
                      ) : null}
                    </Row>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </Loaded>
    </Panel>
  );
}

function BackupPanel() {
  const tz = useBoxTimeZone();
  const [last, setLast] = useState<BackupResult | null>(null);
  const run = useMutation({
    mutationFn: () => api.call('POST /system/backup'),
    onSuccess: (b) => {
      setLast(b);
      toast.success('Backup saved', { body: b.path });
    },
    onError: (e) => toast.error('Backup failed', { body: errorMessage(e) }),
  });
  return (
    <Panel
      title="Backup"
      description="A consistent snapshot of the database, vault and settings, kept on the box."
      testId="backup"
    >
      <Row
        label="Back up now"
        hint={
          last
            ? `${formatBytesShort(last.bytes)} · ${formatWhen(last.created_at, Date.now(), undefined, tz)} · ${last.path}`
            : 'Nightly backups also run on their own.'
        }
      >
        <Button icon={<Archive size={16} />} loading={run.isPending} onClick={() => run.mutate()}>
          Back up
        </Button>
      </Row>
    </Panel>
  );
}

/**
 * The box answers 501 when it has no journal to read (no systemd, as on a development machine).
 * That is not a failure to retry: it will be the same answer every time.
 */
const noJournal = (e: unknown): boolean => isApiError(e, 501);

function LogsPanel() {
  const unitId = useId();
  const tailId = useId();
  const [unit, setUnit] = useState(LOG_UNITS[0]!.value);
  const [tail, setTail] = useState('200');
  const pre = useRef<HTMLPreElement>(null);
  const query = useQuery({
    queryKey: [...sk.logs(unit), tail],
    queryFn: ({ signal }) => api.call('GET /system/logs', { query: { unit, tail: Number(tail) }, signal }),
    // Asked once where there is no journal (it used to be asked again every five seconds, with
    // two retries each time, under an error that could not be fixed from here).
    retry: (count, e) => !noJournal(e) && count < 2,
    refetchInterval: (q) => (noJournal(q.state.error) ? false : 5000),
    placeholderData: (prev) => prev,
  });
  const unavailable = noJournal(query.error);
  const lines = query.data?.lines;
  // Stick to the bottom unless the person scrolled up to read.
  useEffect(() => {
    const el = pre.current;
    if (!el || !lines) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    if (nearBottom || el.dataset.init !== '1') {
      el.scrollTop = el.scrollHeight;
      el.dataset.init = '1';
    }
  }, [lines]);
  return (
    <Panel title="Logs" testId="logs">
      <div className="mb-3 flex flex-wrap gap-2">
        <label htmlFor={unitId} className="sr-only">
          Service
        </label>
        <Select
          id={unitId}
          value={unit}
          options={LOG_UNITS}
          onChange={(e) => {
            setUnit(e.target.value);
            if (pre.current) pre.current.dataset.init = '0';
          }}
        />
        <label htmlFor={tailId} className="sr-only">
          Lines
        </label>
        <Select id={tailId} value={tail} options={TAILS} onChange={(e) => setTail(e.target.value)} />
      </div>
      {unavailable ? (
        <p className="text-[14px] text-ink-3" data-testid="logs-unavailable">
          This service keeps no log that can be read here: the box has no system journal for it.
        </p>
      ) : (
        <Loaded query={query} label="Loading logs">
          {(r) => (
            <pre
              ref={pre}
              role="log"
              // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable by keyboard
              tabIndex={0}
              aria-label={`Log of ${r.unit}`}
              data-testid="log-lines"
              className="max-h-[50dvh] overflow-auto rounded-[16px] bg-[color-mix(in_oklab,var(--ink)_92%,transparent)] p-3 font-mono text-[11.5px] leading-[1.5] whitespace-pre-wrap break-all text-canvas"
            >
              {r.lines.length ? r.lines.join('\n') : 'No log lines yet.'}
            </pre>
          )}
        </Loaded>
      )}
    </Panel>
  );
}

function FactoryResetPanel() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [reauthOpen, setReauthOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [keepModels, setKeepModels] = useState(true);
  useEffect(() => {
    if (open) {
      setTyped('');
      setKeepModels(true);
    }
  }, [open]);
  const reset = useMutation({
    mutationFn: () =>
      api.call('POST /system/factory-reset', { body: { keep_models: keepModels, confirm: RESET_WORD } }),
    onSuccess: () => {
      setOpen(false);
      // Everything this device holds belongs to the erased box.
      clearLocalSession(qc, { setupComplete: false });
      void navigate({ to: '/onboarding', replace: true });
    },
    onError: (e) => {
      if (isReauthRequired(e)) {
        setOpen(false);
        setReauthOpen(true);
        return;
      }
      toast.error('Reset failed', { body: errorMessage(e) });
    },
  });
  return (
    <Panel title="Factory reset" testId="factory-reset">
      <Row
        label="Erase everything"
        hint="Conversations, memories, apps, accounts and settings. The box starts over at setup."
      >
        <Button variant="stop" icon={<Warning size={16} />} onClick={() => setOpen(true)}>
          Factory reset
        </Button>
      </Row>
      <Dialog open={open} onClose={() => setOpen(false)} title="Erase this box?" className={SCROLL_DIALOG}>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (typed === RESET_WORD) reset.mutate();
          }}
        >
          <p className="text-[15px] text-ink-2">
            Every conversation, memory, app, connected account and setting on this box is erased, and the box starts
            over at setup. This cannot be undone. Make a backup first if you might want anything back.
          </p>
          <label className="flex items-start gap-3 text-[14.5px] text-ink">
            <input
              type="checkbox"
              checked={keepModels}
              onChange={(e) => setKeepModels(e.target.checked)}
              className="mt-1 size-4 accent-[var(--accent)]"
            />
            <span>
              Keep downloaded models
              <span className="block text-[13px] text-ink-3">Saves a long download when setting up again.</span>
            </span>
          </label>
          <TextField
            label={`Type ${RESET_WORD} to confirm`}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            data-autofocus
          />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="stop" disabled={typed !== RESET_WORD} loading={reset.isPending}>
              Erase everything
            </Button>
          </div>
        </form>
      </Dialog>
      <ReauthDialog
        open={reauthOpen}
        onClose={() => setReauthOpen(false)}
        description="Confirm your passphrase or a passkey to erase this box."
        onConfirmed={() => {
          reset.mutate();
          return undefined;
        }}
      />
    </Panel>
  );
}

/** Settings → System (§6, §5.3, §1.7): updates, long-context jobs, device health, task speed, backups, logs and factory reset. */
export function SystemSection() {
  return (
    <div>
      <SectionHeader title="System" description="Keep the box current, back it up, and look under the hood." />
      <UpdatesPanel />
      <LongJobsPanel />
      <StoragePanel />
      <LatencyPanel />
      <BackupPanel />
      <LogsPanel />
      <FactoryResetPanel />
    </div>
  );
}
