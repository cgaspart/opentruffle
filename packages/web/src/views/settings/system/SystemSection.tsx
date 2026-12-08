import type { AuthStatus, BackupResult, UpdateInfo } from '@opentruffle/shared';
import { Archive, ArrowClockwise, ArrowsClockwise, Warning, X } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '../../../components/ui/Button';
import { TextField } from '../../../components/ui/Field';
import { Dialog } from '../../../components/ui/Overlay';
import { api } from '../../../lib/api';
import { clearAllDrafts } from '../../../lib/drafts';
import { forgetEventCursor } from '../../../lib/events';
import {
  type LongJobList,
  longJobDetail,
  longJobEngineText,
  longJobOpen,
  longJobStatusText,
  longJobsApi,
} from '../../../lib/long-jobs';
import { renderMarkdown } from '../../../lib/markdown';
import { useMeetingStore } from '../../../lib/meeting';
import { qk } from '../../../lib/query';
import { useRunStore, useStreamStore } from '../../../lib/stores';
import { errorMessage, toast } from '../../../lib/toast';
import { useConvoUi } from '../../convo/store';
import { sk } from '../data';
import { formatWhen } from '../schedules/spec';
import { Loaded, Panel, Row, SCROLL_DIALOG, SectionHeader, Select } from '../ui';
import { formatBytesShort } from './format';

export const LOG_UNITS: readonly { value: string; label: string }[] = [
  { value: 'opentruffle-core', label: 'Core service' },
  { value: 'ot-llm-core', label: 'Core model' },
  { value: 'ot-llm-embed', label: 'Embeddings' },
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

function UpdatesPanel() {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: sk.updates,
    queryFn: ({ signal }) => api.call('GET /system/updates', { signal }),
  });
  const apply = useMutation({
    mutationFn: () => api.call('POST /system/updates/apply'),
    onSuccess: (u) => {
      qc.setQueryData(sk.updates, u);
      toast.success('Updating', {
        body: 'The box restarts when the update is installed. This page reconnects by itself.',
      });
    },
    onError: (e) => toast.error('Update not started', { body: errorMessage(e) }),
  });
  return (
    <Panel
      title="Updates"
      actions={
        <Button
          size="sm"
          variant="ghost"
          icon={<ArrowClockwise size={14} />}
          loading={query.isFetching}
          onClick={() => void query.refetch()}
        >
          Check now
        </Button>
      }
      testId="updates"
    >
      <Loaded query={query} label="Checking">
        {(u: UpdateInfo) => (
          <div className="flex flex-col gap-3">
            <Row
              label={u.available && u.latest ? `Version ${u.latest} is available` : `Up to date · ${u.current}`}
              hint={
                u.checked_at
                  ? `Checked ${formatWhen(u.checked_at)}${u.enabled ? '' : ' · automatic checks are off (Privacy)'}`
                  : u.enabled
                    ? 'Not checked yet.'
                    : 'Automatic checks are off. Turn them on under Privacy.'
              }
            >
              {u.available ? (
                <Button
                  variant="primary"
                  icon={<ArrowsClockwise size={16} />}
                  loading={apply.isPending}
                  onClick={() => apply.mutate()}
                >
                  {u.downloaded ? 'Install and restart' : 'Download and install'}
                </Button>
              ) : null}
            </Row>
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
          </div>
        )}
      </Loaded>
    </Panel>
  );
}

/** Long-context jobs (§1.4 L4): what the 1M-token mode can do, and the recent jobs. */
function LongJobsPanel() {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: sk.longJobs,
    queryFn: ({ signal }) => longJobsApi.list({ limit: 10, signal }),
    // Follow a job while it is queued or running.
    refetchInterval: (q) => (q.state.data?.jobs.some(longJobOpen) || q.state.data?.engine.active ? 3000 : false),
  });
  const cancel = useMutation({
    mutationFn: (id: string) => longJobsApi.cancel(id),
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
                      hint={[longJobStatusText(j), formatWhen(j.created_at), longJobDetail(j)]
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
            ? `${formatBytesShort(last.bytes)} · ${formatWhen(last.created_at)} · ${last.path}`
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

function LogsPanel() {
  const unitId = useId();
  const tailId = useId();
  const [unit, setUnit] = useState(LOG_UNITS[0]!.value);
  const [tail, setTail] = useState('200');
  const pre = useRef<HTMLPreElement>(null);
  const query = useQuery({
    queryKey: [...sk.logs(unit), tail],
    queryFn: ({ signal }) => api.call('GET /system/logs', { query: { unit, tail: Number(tail) }, signal }),
    refetchInterval: 5000,
    placeholderData: (prev) => prev,
  });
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
      <Loaded query={query} label="Loading logs">
        {(r) => (
          <pre
            ref={pre}
            role="log"
            // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable by keyboard
            tabIndex={0}
            aria-label={`Log of ${r.unit}`}
            data-testid="log-lines"
            className="max-h-[50vh] overflow-auto rounded-[16px] bg-[color-mix(in_oklab,var(--ink)_92%,transparent)] p-3 font-mono text-[11.5px] leading-[1.5] whitespace-pre-wrap break-all text-canvas"
          >
            {r.lines.length ? r.lines.join('\n') : 'No log lines yet.'}
          </pre>
        )}
      </Loaded>
    </Panel>
  );
}

function FactoryResetPanel() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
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
      // Everything this device holds belongs to the erased box (mirrors lib/auth's sign-out).
      forgetEventCursor();
      clearAllDrafts();
      useMeetingStore.getState().discard();
      useStreamStore.getState().clearAll();
      useRunStore.getState().reset();
      useConvoUi.getState().reset();
      qc.clear();
      qc.setQueryData<AuthStatus>(qk.authStatus, { setup_complete: false, authenticated: false, device_id: null });
      void navigate({ to: '/onboarding', replace: true });
    },
    onError: (e) => toast.error('Reset failed', { body: errorMessage(e) }),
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
            This cannot be undone. Make a backup first if you might want anything back.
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
    </Panel>
  );
}

/** Settings → System (§6, §5.3): updates, long-context jobs, backups, logs and factory reset. */
export function SystemSection() {
  return (
    <div>
      <SectionHeader title="System" description="Keep the box current, back it up, and look under the hood." />
      <UpdatesPanel />
      <LongJobsPanel />
      <BackupPanel />
      <LogsPanel />
      <FactoryResetPanel />
    </div>
  );
}
