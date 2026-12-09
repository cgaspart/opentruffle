import type { Connection, InstallSession } from '@opentruffle/shared';
import { Plus, Rss, Trash } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { type FormEvent, useId, useState } from 'react';
import { Button } from '../../../components/ui/Button';
import { api } from '../../../lib/api';
import { errorMessage, toast } from '../../../lib/toast';
import { InstallFlow } from '../apps/InstallFlow';
import { STATUS_LABEL, sortConnections, statusTone } from '../apps/permissions';
import { sk, useAirgap } from '../data';
import { AirgapNote, Badge, ConfirmDialog, ErrorNote, inputClass, Loaded, useDialogState } from '../ui';
import { addFeed, FEEDS_APP_ID, type FeedInstallApi, normalizeFeedInput } from './feeds';

const installApi: FeedInstallApi = {
  startInstall: (label) => api.call('POST /apps/install', { body: { source: FEEDS_APP_ID, kind: 'catalog', label } }),
  addConnection: (label) => api.call('POST /apps/:id/connections', { params: { id: FEEDS_APP_ID }, body: { label } }),
  get: (id) => api.call('GET /apps/install/:session', { params: { session: id } }),
  answer: (id, answers) => api.call('POST /apps/install/:session/step', { params: { session: id }, body: { answers } }),
  cancel: async (id) => {
    await api.call('DELETE /apps/install/:session', { params: { session: id } });
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/**
 * The Feeds row of Settings → Schedules → Morning briefing (H11): the RSS/Atom feeds the briefing
 * reads its news from, with add and remove. Each feed is a connection of the built-in feeds app,
 * which also polls them hourly so interesting posts can reach Home between briefings.
 */
export function BriefingFeeds({ disabled }: { disabled?: boolean }) {
  const qc = useQueryClient();
  const airgap = useAirgap();
  const inputId = useId();
  const errorId = useId();
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [handoff, setHandoff] = useState<InstallSession | null>(null);
  const [removing, askRemove, hideRemove] = useDialogState<Connection>();

  const apps = useQuery({
    queryKey: sk.apps,
    queryFn: ({ signal }) => api.call('GET /apps', { signal }).then((r) => r.apps),
  });
  const installed = apps.data?.some((a) => a.id === FEEDS_APP_ID) ?? false;
  const connections = useQuery({
    queryKey: sk.connections(FEEDS_APP_ID),
    queryFn: ({ signal }) =>
      api.call('GET /apps/:id/connections', { params: { id: FEEDS_APP_ID }, signal }).then((r) => r.connections),
    enabled: installed,
  });
  const list = installed && connections.data ? sortConnections(connections.data) : [];

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['apps'] });
  };

  const add = useMutation({
    mutationFn: (url: string) => addFeed(installApi, { url, installed, takenLabels: list.map((c) => c.label) }),
    onSuccess: (r) => {
      refresh();
      if (r.kind === 'continue') {
        setHandoff(r.session);
        return;
      }
      setValue('');
      toast.success('Feed added', { body: 'New posts show up in tomorrow’s briefing.' });
    },
    onError: (e) => setError(errorMessage(e)),
  });

  const remove = useMutation({
    mutationFn: (c: Connection) => api.call('DELETE /connections/:id', { params: { id: c.id } }),
    onSuccess: (_r, c) => {
      qc.setQueryData<Connection[]>(sk.connections(FEEDS_APP_ID), (l) => l?.filter((x) => x.id !== c.id));
      refresh();
      toast.success(`${c.label} removed`);
      hideRemove();
    },
    onError: (e) => toast.error('Feed not removed', { body: errorMessage(e) }),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const r = normalizeFeedInput(value);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    // Until the app list is known, "not installed" is a guess, and acting on it would start an
    // install of an app that may already be there.
    if (apps.data === undefined) {
      setError('The list of feeds has not loaded yet. Try again in a moment.');
      return;
    }
    setError(null);
    add.mutate(r.url);
  };

  const blocked = airgap || disabled;
  return (
    <div className="flex w-full flex-col gap-3" data-testid="briefing-feeds">
      {airgap ? (
        <AirgapNote>Feeds need the internet, so the briefing skips them while air-gap is on.</AirgapNote>
      ) : null}
      {installed ? (
        <Loaded query={connections} label="Loading feeds">
          {() =>
            list.length ? (
              <ul aria-label="Feeds" className="flex flex-col gap-1.5">
                {list.map((c) => (
                  <li
                    key={c.id}
                    className="flex items-center gap-2 rounded-2xl bg-glass-strong px-3 py-2"
                    data-testid="briefing-feed"
                  >
                    <Rss size={16} className="shrink-0 text-accent" weight="duotone" />
                    <span className="min-w-0 flex-1 truncate text-[14px] text-ink" title={c.label}>
                      {c.label}
                    </span>
                    {c.status !== 'ok' ? <Badge tone={statusTone(c.status)}>{STATUS_LABEL[c.status]}</Badge> : null}
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<Trash size={14} />}
                      onClick={() => askRemove(c)}
                      aria-label={`Remove ${c.label}`}
                    >
                      Remove
                    </Button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-[13.5px] text-ink-3">No feeds yet.</p>
            )
          }
        </Loaded>
      ) : apps.isError ? (
        // Unknown, not empty: say that the list could not be read.
        <ErrorNote error={apps.error} onRetry={() => void apps.refetch()} />
      ) : apps.data === undefined ? null : (
        <p className="text-[13.5px] text-ink-3">No feeds yet. Without any, the briefing searches the web for news.</p>
      )}
      <form onSubmit={submit} className="flex flex-wrap items-start gap-2" noValidate>
        <label htmlFor={inputId} className="sr-only">
          Feed or website address
        </label>
        <input
          id={inputId}
          type="url"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          value={value}
          disabled={blocked || add.isPending}
          onChange={(e) => {
            setValue(e.target.value);
            if (error) setError(null);
          }}
          placeholder="https://example.com/feed.xml"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          className={inputClass('min-w-0 flex-1 basis-56')}
        />
        <Button
          type="submit"
          icon={<Plus size={15} />}
          loading={add.isPending}
          disabled={blocked || !value.trim()}
          aria-label="Add feed"
        >
          Add feed
        </Button>
      </form>
      {error ? (
        <p id={errorId} role="alert" className="text-[13px] text-stop">
          {error}
        </p>
      ) : (
        <p className="text-[12.5px] text-ink-3">
          A feed address or a website that advertises one. Feeds are also listed under{' '}
          <Link to="/settings/$section" params={{ section: 'apps' }} className="underline underline-offset-2">
            Apps
          </Link>
          .
        </p>
      )}
      <InstallFlow
        session={handoff}
        title="RSS & Atom feeds"
        onClose={() => {
          setHandoff(null);
          refresh();
        }}
      />
      <ConfirmDialog
        open={removing !== null}
        onClose={hideRemove}
        title={`Remove ${removing?.label ?? 'this feed'}?`}
        body="The briefing stops reading it. Posts already seen stay in your history."
        confirmLabel="Remove"
        busy={remove.isPending}
        onConfirm={() => removing && remove.mutate(removing)}
      />
    </div>
  );
}
