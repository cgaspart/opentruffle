import type { InstallRequest, InstallSession } from '@opentruffle/shared';
import { ArrowSquareOut, CheckCircle, Copy, WarningCircle } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { Button } from '../../../components/ui/Button';
import { TextField } from '../../../components/ui/Field';
import { Dialog } from '../../../components/ui/Overlay';
import { Spinner } from '../../../components/ui/Spinner';
import { api } from '../../../lib/api';
import { isHttpUrl, renderMarkdown } from '../../../lib/markdown';
import { errorMessage, toast } from '../../../lib/toast';
import { sk } from '../data';
import { COPY_LABEL, type CopyState, ErrorNote, SCROLL_DIALOG, useCopy } from '../ui';
import { fileToAnswer, type InstallView, installView, pollInterval, progressLabel, safeVncUrl } from './install-model';

export function DeviceCodeStep({
  view,
  sessionError,
  queryError,
  copyState,
  onCopy,
  restarting,
  onAnswer,
}: {
  view: Extract<InstallView, { kind: 'device_code' }>;
  sessionError: string | null;
  queryError: boolean;
  copyState: CopyState;
  onCopy: (code: string) => void;
  restarting: boolean;
  onAnswer: (answers: Record<string, unknown>) => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      {isHttpUrl(view.uri) ? (
        <p className="text-[15px] text-ink-2">
          Open{' '}
          <a href={view.uri.trim()} target="_blank" rel="noopener noreferrer" className="text-accent underline">
            {view.uri.trim()}
          </a>{' '}
          on any device and enter this code:
        </p>
      ) : (
        <p role="alert" className="text-[13.5px] text-stop">
          The verification link returned by this app is not a valid web address.
        </p>
      )}
      <div className="flex items-center gap-3">
        <code
          data-testid="device-code"
          className={`rounded-2xl bg-accent-soft px-4 py-3 font-mono text-[24px] tracking-[0.15em] ${
            view.expired ? 'text-ink-3 line-through' : 'text-ink'
          }`}
        >
          {view.code}
        </code>
        <Button size="sm" icon={<Copy size={14} />} disabled={view.expired} onClick={() => onCopy(view.code)}>
          {COPY_LABEL[copyState]}
        </Button>
      </div>
      {view.expired ? (
        <div className="flex flex-wrap items-center justify-between gap-3" data-testid="device-code-expired">
          {!sessionError ? (
            <p role="alert" className="text-[13.5px] text-stop">
              This code has expired. Request a new code to continue.
            </p>
          ) : null}
          <Button variant="primary" loading={restarting} onClick={() => onAnswer({ restart: true })}>
            Get a new code
          </Button>
        </div>
      ) : !queryError ? (
        <p className="flex items-center gap-2 text-[13px] text-ink-3" role="status">
          <Spinner size={13} /> Waiting for the code to be approved…
        </p>
      ) : null}
    </div>
  );
}

/**
 * Drives one install session to the end: forms, OAuth in a new tab, device codes, the noVNC
 * browser sign-in, file uploads, progress and the welcome note (§1.5 A7).
 */
export function InstallFlow({
  session: initial,
  title,
  cancelOnClose = true,
  onClose,
}: {
  session: InstallSession | null;
  title?: string;
  /** Cancel an in-progress install session when closing the dialog (default true). */
  cancelOnClose?: boolean;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const id = initial?.id ?? null;
  const query = useQuery({
    queryKey: sk.installSession(id ?? ''),
    queryFn: ({ signal }) => api.call('GET /apps/install/:session', { params: { session: id! }, signal }),
    enabled: id !== null,
    initialData: initial ?? undefined,
    refetchInterval: (q) => (q.state.error ? false : pollInterval(q.state.data)),
  });
  const s = query.data ?? initial;
  const [, bumpExpiry] = useState(0);
  const view = s ? installView(s) : null;
  const deviceExpiresAt = view?.kind === 'device_code' && !view.expired ? view.expiresAt : null;
  useEffect(() => {
    if (deviceExpiresAt === null) return;
    const wait = Math.min(2_147_483_647, Math.max(0, deviceExpiresAt - Date.now()));
    const t = setTimeout(() => bumpExpiry((n) => n + 1), wait);
    return () => clearTimeout(t);
  }, [deviceExpiresAt]);
  const [values, setValues] = useState<Record<string, string>>({});
  const [files, setFiles] = useState<File[]>([]);
  const [copyState, copy] = useCopy();
  // biome-ignore lint/correctness/useExhaustiveDependencies: each new step (of each session) starts with empty answers
  useEffect(() => {
    setValues({});
    setFiles([]);
  }, [id, s?.step_index]);

  const finished = view?.kind === 'done';
  useEffect(() => {
    if (finished) {
      void qc.invalidateQueries({ queryKey: ['apps'] });
      void qc.invalidateQueries({ queryKey: sk.globalPermission });
    }
  }, [finished, qc]);

  const answer = useMutation({
    mutationFn: (answers: Record<string, unknown>) =>
      api.call('POST /apps/install/:session/step', { params: { session: id! }, body: { answers } }),
    onSuccess: (next) => qc.setQueryData(sk.installSession(next.id), next),
    onError: (e) => toast.error('That step did not go through', { body: errorMessage(e) }),
  });
  const cancel = useMutation({
    mutationFn: () => api.call('DELETE /apps/install/:session', { params: { session: id! } }),
  });

  const close = () => {
    if (cancelOnClose && s && (s.status === 'awaiting_user' || s.status === 'running')) cancel.mutate();
    onClose();
  };

  const name = title ?? s?.manifest?.name ?? s?.app_id ?? 'app';
  const welcomeHtml = useMemo(
    () => (view?.kind === 'done' && view.welcome ? renderMarkdown(view.welcome) : null),
    [view],
  );

  return (
    <Dialog open={initial !== null} onClose={close} title={`Connect ${name}`} className={`max-w-lg ${SCROLL_DIALOG}`}>
      <div className="flex flex-col gap-4" data-testid="install-flow">
        {s && progressLabel(s) && view?.kind !== 'done' ? (
          <p className="-mt-2 text-[12.5px] text-ink-3">{progressLabel(s)}</p>
        ) : null}
        {s?.error && s.status === 'awaiting_user' ? (
          <p role="alert" className="text-[13.5px] text-stop">
            {s.error}
          </p>
        ) : null}
        {query.isError ? <ErrorNote error={query.error} onRetry={() => void query.refetch()} /> : null}
        {query.isError && (!view || view.kind === 'working') ? null : !view || view.kind === 'working' ? (
          <div className="flex flex-col gap-2" role="status">
            <p className="flex items-center gap-2 text-[15px] text-ink-2">
              <Spinner size={16} /> {view?.kind === 'working' ? view.message : 'Starting…'}
            </p>
            {view?.kind === 'working' && view.log.length ? (
              <pre className="max-h-40 overflow-auto rounded-xl bg-accent-soft p-3 font-mono text-[12px] text-ink-2">
                {view.log.join('\n')}
              </pre>
            ) : null}
          </div>
        ) : view.kind === 'form' ? (
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              answer.mutate(values);
            }}
          >
            {view.fields.map((f, i) => (
              <TextField
                key={f.id}
                label={f.optional ? `${f.label} (optional)` : f.label}
                type={f.secret ? 'password' : 'text'}
                autoComplete="off"
                placeholder={f.placeholder}
                hint={f.help}
                value={values[f.id] ?? ''}
                onChange={(e) => setValues((v) => ({ ...v, [f.id]: e.target.value }))}
                required={!f.optional}
                data-autofocus={i === 0 ? true : undefined}
              />
            ))}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={close}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" loading={answer.isPending}>
                Continue
              </Button>
            </div>
          </form>
        ) : view.kind === 'oauth' ? (
          <div className="flex flex-col gap-3">
            <p className="text-[15px] text-ink-2">
              Sign in to {name} in the window that opens. When you are done, come back here; this screen moves on by
              itself.
            </p>
            {isHttpUrl(view.url) ? (
              <div className="flex flex-wrap gap-2">
                <a
                  href={view.url.trim()}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex h-10 items-center gap-2 rounded-full bg-accent px-4 text-[14.5px] font-medium text-accent-ink"
                >
                  <ArrowSquareOut size={16} /> Sign in to {name}
                </a>
              </div>
            ) : (
              <p role="alert" className="text-[13.5px] text-stop">
                The sign-in link returned by this app is not a valid web address.
              </p>
            )}
            {!query.isError ? (
              <p className="flex items-center gap-2 text-[13px] text-ink-3" role="status">
                <Spinner size={13} /> Waiting for you to finish signing in…
              </p>
            ) : null}
          </div>
        ) : view.kind === 'device_code' ? (
          <DeviceCodeStep
            view={view}
            sessionError={s?.error ?? null}
            queryError={query.isError}
            copyState={copyState}
            onCopy={copy}
            restarting={answer.isPending}
            onAnswer={answer.mutate}
          />
        ) : view.kind === 'browser_login' ? (
          (() => {
            const safeVnc = safeVncUrl(view.url);
            return (
              <div className="flex flex-col gap-3">
                <p className="text-[15px] text-ink-2">
                  Sign in to the site in the box’s own browser. Your session stays on the box. Press Done when you are
                  signed in.
                </p>
                {!safeVnc ? (
                  <p role="alert" className="text-[13.5px] text-stop">
                    The browser sign-in address did not match this box.
                  </p>
                ) : null}
                <div className="flex flex-wrap justify-end gap-2">
                  {safeVnc ? (
                    <a
                      href={safeVnc}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex h-10 items-center gap-2 rounded-full border border-line px-4 text-[14.5px] text-ink"
                    >
                      <ArrowSquareOut size={16} /> Open the browser
                    </a>
                  ) : null}
                  <Button variant="primary" loading={answer.isPending} onClick={() => answer.mutate({ done: true })}>
                    Done
                  </Button>
                </div>
              </div>
            );
          })()
        ) : view.kind === 'files' ? (
          <form
            className="flex flex-col gap-3"
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                const encoded = await Promise.all(files.map(fileToAnswer));
                answer.mutate({ [view.id]: encoded });
              } catch (err) {
                toast.error('Could not read the file', { body: errorMessage(err) });
              }
            }}
          >
            <label className="flex flex-col gap-1.5 text-[13px] font-medium text-ink-2">
              {view.label}
              <input
                type="file"
                multiple
                accept={view.accept?.join(',')}
                onChange={(e) => setFiles([...(e.target.files ?? [])])}
                className="text-[14px] text-ink"
              />
            </label>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={close}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={files.length === 0} loading={answer.isPending}>
                Upload
              </Button>
            </div>
          </form>
        ) : view.kind === 'done' ? (
          <div className="flex flex-col gap-3">
            <p className="flex items-center gap-2 text-[16px] font-medium text-ink">
              <CheckCircle size={22} weight="fill" className="text-go" /> {name} is connected.
            </p>
            {welcomeHtml ? (
              // biome-ignore lint/security/noDangerouslySetInnerHtml: renderMarkdown sanitizes with DOMPurify
              <div className="prose-ot text-[16px]" dangerouslySetInnerHTML={{ __html: welcomeHtml }} />
            ) : (
              <p className="text-[14.5px] text-ink-2">It starts learning from it in the background.</p>
            )}
            <div className="flex justify-end">
              <Button variant="primary" onClick={onClose} data-autofocus>
                Done
              </Button>
            </div>
          </div>
        ) : view.kind === 'error' ? (
          <div className="flex flex-col gap-3">
            <p role="alert" className="flex items-start gap-2 text-[15px] text-stop">
              <WarningCircle size={20} weight="fill" className="mt-0.5 shrink-0" /> {view.message}
            </p>
            <div className="flex justify-end">
              <Button onClick={onClose}>Close</Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <p className="text-[15px] text-ink-2">The setup was cancelled.</p>
            <div className="flex justify-end">
              <Button onClick={onClose}>Close</Button>
            </div>
          </div>
        )}
      </div>
    </Dialog>
  );
}

/** Start an install (or a new connection / reconnect) and hand back the session to show. */
export function useInstallStarter() {
  const [session, setSession] = useState<{ session: InstallSession; title?: string } | null>(null);
  const start = useMutation({
    mutationFn: async (
      req:
        | {
            type: 'install';
            source: string;
            kind?: InstallRequest['kind'];
            label?: string;
            title?: string;
          }
        | { type: 'connection'; appId: string; label?: string; title?: string }
        | { type: 'reconnect'; connectionId: string; title?: string },
    ) => {
      let s: InstallSession;
      if (req.type === 'install') {
        s = await api.call('POST /apps/install', {
          body: {
            source: req.source,
            ...(req.kind ? { kind: req.kind } : {}),
            ...(req.label ? { label: req.label } : {}),
          },
        });
      } else if (req.type === 'connection') {
        s = await api.call('POST /apps/:id/connections', {
          params: { id: req.appId },
          body: req.label ? { label: req.label } : {},
        });
      } else {
        s = await api.call('POST /connections/:id/reconnect', { params: { id: req.connectionId } });
      }
      return { session: s, ...(req.title ? { title: req.title } : {}) };
    },
    onSuccess: (r) => setSession(r),
    onError: (e) => toast.error('Could not start', { body: errorMessage(e) }),
  });
  return { session, start, close: () => setSession(null) };
}
