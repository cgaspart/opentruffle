import type { App } from '@opentruffle/shared';
import { WarningCircle } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Button } from '../../../components/ui/Button';
import { TextField } from '../../../components/ui/Field';
import { Dialog } from '../../../components/ui/Overlay';
import { api } from '../../../lib/api';
import { errorMessage, toast } from '../../../lib/toast';
import { useAirgap } from '../data';
import { Badge, ConfirmDialog, SCROLL_DIALOG } from '../ui';
import type { useInstallStarter } from './InstallFlow';
import { airgapSourceVerdict, guessSourceKind, SOURCE_KIND_LABEL, type SourceKind } from './install-model';
import {
  type AppUpdateBody,
  type AppUpdateInfo,
  type AppUpdateResult,
  blockersOf,
  describeChange,
  fetchUpdateInfo,
  postAppUpdate,
  updateVerdict,
} from './update-app';

/** The request for the source in the field: the recorded one keeps its recorded kind. */
export function updateRequest(appId: string, source: string, info: AppUpdateInfo | undefined): AppUpdateBody {
  const s = source.trim();
  if (!s) return { app_id: appId };
  const kind: SourceKind = s === info?.source && info.kind ? info.kind : guessSourceKind(s);
  return { app_id: appId, source: s, kind };
}

/**
 * "Update" on an installed app (§1.6 D9): preview the new version (`dry_run`), then redeploy it
 * in place, keeping its accounts. When it cannot be applied in place, offer a reinstall
 * (uninstall keeping what it learned, then a fresh install that asks every step again).
 */
export function UpdateDialog({
  app,
  onClose,
  starter,
}: {
  app: App | null;
  onClose: () => void;
  starter: ReturnType<typeof useInstallStarter>;
}) {
  const qc = useQueryClient();
  const airgap = useAirgap();
  const [source, setSource] = useState('');
  /** The person typed a source: the recorded one arriving later must not replace it. */
  const [edited, setEdited] = useState(false);
  const [preview, setPreview] = useState<AppUpdateResult | null>(null);
  const [confirmReinstall, setConfirmReinstall] = useState(false);
  const info = useQuery({
    queryKey: ['apps', 'update-info', app?.id ?? ''],
    queryFn: ({ signal }) => fetchUpdateInfo(app!.id, { signal }),
    enabled: app !== null,
    staleTime: 0,
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new target resets the form
  useEffect(() => {
    setPreview(null);
    setEdited(false);
    setSource('');
    setConfirmReinstall(false);
  }, [app?.id]);
  useEffect(() => {
    if (!edited) setSource(info.data?.source ?? '');
  }, [edited, info.data?.source]);

  const body = app ? updateRequest(app.id, source, info.data) : null;
  const verdict = airgap && body?.kind ? airgapSourceVerdict(body.kind) : 'ok';
  const needsSource = !body?.source && !info.data?.source;

  const check = useMutation({
    mutationFn: (b: AppUpdateBody) => postAppUpdate({ ...b, dry_run: true }),
    onSuccess: setPreview,
    onError: () => setPreview(null),
  });
  const apply = useMutation({
    mutationFn: (b: AppUpdateBody) => postAppUpdate(b),
    onSuccess: (r) => {
      toast.success(`${app?.name ?? r.app_id} updated to v${r.to_version}`, {
        body: r.tools !== undefined ? `${r.tools} tools ready.` : undefined,
      });
      void qc.invalidateQueries({ queryKey: ['apps'] });
      onClose();
    },
    onError: (e) => {
      const blockers = blockersOf(e);
      if (blockers.length && preview) setPreview({ ...preview, blockers });
      else toast.error('Not updated', { body: errorMessage(e) });
    },
  });
  const reinstall = useMutation({
    mutationFn: async (a: App) => {
      await api.call('DELETE /apps/:id', { params: { id: a.id }, query: { purge_data: false } });
    },
    onSuccess: (_r, a) => {
      setConfirmReinstall(false);
      void qc.invalidateQueries({ queryKey: ['apps'] });
      const s = body?.source ?? info.data?.source;
      const kind = body?.kind ?? info.data?.kind ?? undefined;
      onClose();
      if (s) starter.start.mutate({ type: 'install', source: s, ...(kind ? { kind } : {}), title: a.name });
    },
    onError: (e) => toast.error('Not reinstalled', { body: errorMessage(e) }),
  });

  const canCheck = (!!info.data?.updatable || edited) && verdict !== 'blocked' && !needsSource;
  const blockedOrMissing = verdict === 'blocked' || needsSource;

  const sourceError =
    verdict === 'blocked' && body?.kind
      ? `${SOURCE_KIND_LABEL[body.kind]}: needs the internet, which air-gap blocks.`
      : check.isError
        ? errorMessage(check.error)
        : null;
  const v = preview ? updateVerdict(preview) : null;
  const blocked = (preview?.blockers.length ?? 0) > 0;

  return (
    <Dialog
      open={app !== null}
      onClose={onClose}
      title={app ? `Update ${app.name}` : ''}
      className={`max-w-lg ${SCROLL_DIALOG}`}
    >
      <form
        className="flex flex-col gap-4"
        data-testid="update-app"
        onSubmit={(e) => {
          e.preventDefault();
          if (!body || verdict === 'blocked' || needsSource) return;
          if (!preview) check.mutate(body);
          else if (!blocked) apply.mutate(body);
        }}
      >
        <p className="text-[14px] text-ink-2">
          Installs a new version of {app?.name} (now v{app?.version}) and keeps its accounts, sign-ins, permissions and
          what it learned.
        </p>
        {info.isError ? (
          <p className="text-[13.5px] text-stop" role="alert">
            {errorMessage(info.error)}
          </p>
        ) : null}
        <TextField
          label="New version from"
          value={source}
          onChange={(e) => {
            setSource(e.target.value);
            setEdited(true);
            setPreview(null);
            check.reset();
          }}
          placeholder={info.data?.source ?? '/srv/apps/my-app'}
          error={sourceError}
          hint={
            info.data?.reason && !info.data.source
              ? info.data.reason
              : 'Where it was installed from, or another folder on the box, git repository or container image.'
          }
          autoComplete="off"
          spellCheck={false}
          data-autofocus
        />
        {preview && v ? (
          <section className="rounded-[18px] border border-line px-3.5 py-3" data-testid="update-preview">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={v.tone}>{v.title}</Badge>
            </div>
            <p className="mt-2 text-[13.5px] text-ink-2">{v.body}</p>
            {preview.changes.length ? (
              <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[13px]">
                {preview.changes.map((c) => {
                  const d = describeChange(c);
                  return (
                    <div key={c.field} className="contents">
                      <dt className="text-ink-3">{d.label}</dt>
                      <dd className="min-w-0 break-words text-ink">{d.text}</dd>
                    </div>
                  );
                })}
              </dl>
            ) : null}
            {preview.blockers.length ? (
              <ul className="mt-2 flex flex-col gap-1 text-[13px] text-ink-2" data-testid="update-blockers">
                {preview.blockers.map((b) => (
                  <li key={b} className="flex items-start gap-1.5">
                    <WarningCircle size={15} className="mt-0.5 shrink-0 text-[var(--amber)]" />
                    <span>{b}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </section>
        ) : null}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          {!preview ? (
            <Button type="submit" variant="primary" loading={check.isPending} disabled={!canCheck}>
              Check
            </Button>
          ) : blocked ? (
            <Button
              variant="stop"
              disabled={blockedOrMissing || reinstall.isPending}
              loading={reinstall.isPending}
              onClick={() => setConfirmReinstall(true)}
            >
              Reinstall
            </Button>
          ) : (
            <Button type="submit" variant="primary" disabled={blockedOrMissing} loading={apply.isPending}>
              Update
            </Button>
          )}
        </div>
      </form>
      <ConfirmDialog
        open={confirmReinstall && app !== null}
        onClose={() => setConfirmReinstall(false)}
        title={app ? `Reinstall ${app.name}?` : 'Reinstall app?'}
        body="Reinstalling removes the installed app and all saved accounts and credentials, then starts setup from scratch. What it learned stays on the box."
        confirmLabel="Reinstall"
        busy={reinstall.isPending}
        onConfirm={() => app && !blockedOrMissing && reinstall.mutate(app)}
      />
    </Dialog>
  );
}
