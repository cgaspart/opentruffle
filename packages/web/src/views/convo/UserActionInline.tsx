import type { InstallSession, Node } from '@opentruffle/shared';
import { ArrowSquareOut, Check, Key, PuzzlePiece, WarningCircle, X } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { Button, buttonClass } from '../../components/ui/Button';
import { cx } from '../../components/ui/cx';
import { Spinner } from '../../components/ui/Spinner';
import { api, isApiError } from '../../lib/api';
import { isHttpUrl } from '../../lib/markdown';
import { InstallFlow, useInstallStarter } from '../settings/apps/InstallFlow';
import { airgapSourceVerdict, guessSourceKind, pollInterval, SOURCE_KIND_LABEL } from '../settings/apps/install-model';
import { sk, useAirgap } from '../settings/data';
import { ConfirmDialog, ErrorNote } from '../settings/ui';
import {
  actionLabel,
  type PromptAction,
  type PromptState,
  promptAction,
  promptState,
  settledText,
  type UserAction,
} from './user-action';

/** The install session a prompt waits on; null once the box no longer has it. */
function usePromptSession(id: string | null | undefined, live: boolean) {
  return useQuery({
    queryKey: sk.installSession(id ?? ''),
    queryFn: async ({ signal }): Promise<InstallSession | null> => {
      try {
        return await api.call('GET /apps/install/:session', { params: { session: id! }, signal });
      } catch (e) {
        if (isApiError(e, 404)) return null;
        throw e;
      }
    },
    enabled: !!id && live,
    retry: false,
    // While a sign-in happens in another tab the session moves on by itself; stop on error.
    refetchInterval: (q) => (q.state.error ? false : pollInterval(q.state.data ?? undefined)),
  });
}

/**
 * Inline setup / sign-in prompt in Convo (§1.2 C5). While `pending_user_response` is set it
 * offers the one thing that unblocks the app: open the sign-in page, continue the setup dialog,
 * reconnect the account, or start the install again when its session expired. Once apps reports
 * the outcome (any path: here, Settings, the Home sign-in card) it collapses to a status line.
 */
export function UserActionInline({ node, prompt }: { node: Node; prompt: UserAction }) {
  const airgap = useAirgap();
  const state = promptState(node, prompt);
  const pending = state === 'pending';
  const session = usePromptSession(prompt.install_session_id, pending);
  const starter = useInstallStarter();
  const [resumed, setResumed] = useState<InstallSession | null>(null);
  const [confirmRestart, setConfirmRestart] = useState<string | null>(null);

  useEffect(() => {
    if (!pending) {
      setResumed(null);
      setConfirmRestart(null);
    }
  }, [pending]);

  const sessionError = Boolean(prompt.install_session_id && pending && session.isError);
  const sessionData = prompt.install_session_id ? session.data : null;
  const action = promptAction(prompt, sessionData);
  const Icon = prompt.type === 'oauth' ? Key : PuzzlePiece;
  const shown = resumed ?? starter.session?.session ?? null;

  const restartSource = action.kind === 'restart' ? action.source : null;
  const restartKind = restartSource ? guessSourceKind(restartSource) : null;
  const restartVerdict = airgap && restartKind ? airgapSourceVerdict(restartKind) : 'ok';

  const run = (a: PromptAction) => {
    switch (a.kind) {
      case 'resume':
        setResumed(a.session);
        return;
      case 'restart':
        if (restartVerdict === 'blocked') return;
        setConfirmRestart(a.source);
        return;
      case 'reconnect':
        starter.start.mutate({ type: 'reconnect', connectionId: a.connectionId, title: prompt.app_name });
        return;
      default:
        return;
    }
  };

  return (
    <section
      aria-label={prompt.type === 'oauth' ? 'Sign-in request' : 'Setup request'}
      data-testid="user-action"
      data-state={state}
      data-type={prompt.type}
      className={cx(
        'glass-strong w-full max-w-[560px] rounded-[24px] p-4 sm:p-5',
        pending && 'shadow-[0_0_0_1px_var(--amber),var(--shadow-float)]',
      )}
    >
      <header className="flex items-start gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent">
          <Icon size={19} weight="duotone" />
        </span>
        <div className="min-w-0">
          <h3 className="font-serif text-[19px] leading-snug text-ink">{prompt.title}</h3>
          {pending && prompt.detail ? <p className="mt-0.5 text-[13.5px] text-ink-2">{prompt.detail}</p> : null}
        </div>
      </header>

      {pending ? (
        <div className="mt-4 flex flex-col gap-2.5">
          {sessionError ? (
            <ErrorNote error={session.error} onRetry={() => void session.refetch()} />
          ) : (
            <>
              {restartSource ? (
                <p className="text-[12.5px] text-ink-3" data-testid="user-action-source">
                  Source:{' '}
                  <code className="break-all rounded bg-accent-soft px-1.5 py-0.5 font-mono text-[12px] text-ink">
                    {restartSource}
                  </code>
                </p>
              ) : null}
              {restartSource && restartKind && restartVerdict === 'blocked' ? (
                <p role="alert" className="text-[13px] text-stop">
                  {SOURCE_KIND_LABEL[restartKind]}: needs the internet, which air-gap blocks.
                </p>
              ) : null}
              <div className="flex flex-wrap items-center gap-2">
                {action.kind === 'oauth_link' ? (
                  isHttpUrl(action.url) ? (
                    <a
                      href={action.url.trim()}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={buttonClass('primary')}
                      data-testid="user-action-primary"
                    >
                      <ArrowSquareOut size={16} /> {actionLabel(action, prompt)}
                    </a>
                  ) : (
                    <p role="alert" className="text-[13.5px] text-stop">
                      The sign-in link returned by this app is not a valid web address.
                    </p>
                  )
                ) : action.kind === 'settings' ? (
                  <Link to="/settings/$section" params={{ section: 'apps' }} className={buttonClass('primary')}>
                    {actionLabel(action, prompt)}
                  </Link>
                ) : (
                  <Button
                    variant="primary"
                    data-testid="user-action-primary"
                    disabled={action.kind === 'loading' || (action.kind === 'restart' && restartVerdict === 'blocked')}
                    loading={action.kind === 'loading' || starter.start.isPending}
                    onClick={() => run(action)}
                  >
                    {actionLabel(action, prompt)}
                  </Button>
                )}
                {action.kind === 'oauth_link' ? (
                  <Button variant="ghost" onClick={() => setResumed(action.session)}>
                    Other options
                  </Button>
                ) : null}
                {action.kind !== 'settings' ? (
                  <Link
                    to="/settings/$section"
                    params={{ section: 'apps' }}
                    className="px-2 text-[13px] text-ink-3 underline-offset-4 hover:text-ink-2 hover:underline"
                  >
                    Settings → Apps
                  </Link>
                ) : null}
              </div>
              {action.kind === 'oauth_link' ? (
                <p className="flex items-center gap-2 text-[13px] text-ink-3" role="status">
                  <Spinner size={13} /> Waiting for you to finish signing in…
                </p>
              ) : null}
            </>
          )}
        </div>
      ) : (
        <SettledLine state={state} prompt={prompt} />
      )}

      {shown ? (
        <InstallFlow
          session={shown}
          title={prompt.app_name}
          cancelOnClose={resumed === null}
          onClose={() => {
            setResumed(null);
            starter.close();
          }}
        />
      ) : null}

      <ConfirmDialog
        open={confirmRestart !== null}
        onClose={() => setConfirmRestart(null)}
        title={`Install ${prompt.app_name}?`}
        body={
          <div className="flex flex-col gap-2">
            <p>Check the source before installing this app:</p>
            <code
              data-testid="user-action-confirm-source"
              className="block break-all rounded-xl bg-accent-soft px-3 py-2 font-mono text-[12.5px] text-ink"
            >
              {confirmRestart}
            </code>
            {restartVerdict === 'cached_only' ? (
              <p className="text-[13px] text-ink-3">
                While air-gap is on, only container images already on the box work.
              </p>
            ) : null}
          </div>
        }
        confirmLabel="Install"
        tone="primary"
        busy={starter.start.isPending}
        confirmDisabled={restartVerdict === 'blocked'}
        onConfirm={() => {
          if (!confirmRestart || restartVerdict === 'blocked') return;
          const source = confirmRestart;
          starter.start.mutate(
            { type: 'install', source, title: prompt.app_name },
            { onSuccess: () => setConfirmRestart(null) },
          );
        }}
      />
    </section>
  );
}

function SettledLine({ state, prompt }: { state: Exclude<PromptState, 'pending'>; prompt: UserAction }) {
  return (
    <p
      className={cx(
        'mt-3 inline-flex items-center gap-1.5 text-[13.5px] font-medium',
        state === 'done' ? 'text-go' : state === 'error' ? 'text-stop' : 'text-ink-3',
      )}
      data-testid="user-action-settled"
    >
      {state === 'done' ? (
        <Check size={14} weight="bold" />
      ) : state === 'error' ? (
        <WarningCircle size={14} weight="fill" />
      ) : state === 'cancelled' ? (
        <X size={14} weight="bold" />
      ) : null}
      {settledText(state, prompt)}
    </p>
  );
}
