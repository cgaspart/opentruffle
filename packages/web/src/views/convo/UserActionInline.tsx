import type { InstallSession, Node } from '@opentruffle/shared';
import { ArrowSquareOut, Check, Key, PuzzlePiece, WarningCircle, X } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { Button, buttonClass } from '../../components/ui/Button';
import { cx } from '../../components/ui/cx';
import { Spinner } from '../../components/ui/Spinner';
import { api, isApiError } from '../../lib/api';
import { InstallFlow, useInstallStarter } from '../settings/apps/InstallFlow';
import { pollInterval } from '../settings/apps/install-model';
import { sk } from '../settings/data';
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
    // While a sign-in happens in another tab the session moves on by itself.
    refetchInterval: (q) => pollInterval(q.state.data ?? undefined),
  });
}

/**
 * Inline setup / sign-in prompt in Convo (§1.2 C5). While `pending_user_response` is set it
 * offers the one thing that unblocks the app: open the sign-in page, continue the setup dialog,
 * reconnect the account, or start the install again when its session expired. Once apps reports
 * the outcome (any path: here, Settings, the Home sign-in card) it collapses to a status line.
 */
export function UserActionInline({ node, prompt }: { node: Node; prompt: UserAction }) {
  const state = promptState(node, prompt);
  const pending = state === 'pending';
  const session = usePromptSession(prompt.install_session_id, pending);
  const starter = useInstallStarter();
  const [resumed, setResumed] = useState<InstallSession | null>(null);
  const sessionData = prompt.install_session_id ? (session.isError ? null : session.data) : null;
  const action = promptAction(prompt, sessionData);
  const Icon = prompt.type === 'oauth' ? Key : PuzzlePiece;
  const shown = resumed ?? starter.session?.session ?? null;

  const run = (a: PromptAction) => {
    switch (a.kind) {
      case 'resume':
        setResumed(a.session);
        return;
      case 'restart':
        starter.start.mutate({ type: 'install', source: a.source, title: prompt.app_name });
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
          <div className="flex flex-wrap items-center gap-2">
            {action.kind === 'oauth_link' ? (
              <a
                href={action.url}
                target="_blank"
                rel="noopener"
                className={buttonClass('primary')}
                data-testid="user-action-primary"
              >
                <ArrowSquareOut size={16} /> {actionLabel(action, prompt)}
              </a>
            ) : action.kind === 'settings' ? (
              <Link to="/settings/$section" params={{ section: 'apps' }} className={buttonClass('primary')}>
                {actionLabel(action, prompt)}
              </Link>
            ) : (
              <Button
                variant="primary"
                data-testid="user-action-primary"
                disabled={action.kind === 'loading'}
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
        </div>
      ) : (
        <SettledLine state={state} prompt={prompt} />
      )}

      {shown ? (
        <InstallFlow
          session={shown}
          title={prompt.app_name}
          onClose={() => {
            setResumed(null);
            starter.close();
          }}
        />
      ) : null}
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
