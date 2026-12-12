import { THREAD_IDS } from '@opentruffle/shared';
import { Detective, X } from '@phosphor-icons/react';
import { useNavigate } from '@tanstack/react-router';
import { IconButton } from '../../components/ui/Button';
import { useEndPrivateChat } from '../../lib/convo';
import { errorMessage, toast } from '../../lib/toast';

/** Opens the private chat from the message box. Phones have no room for it: theirs is in the + menu. */
export function PrivateChatButton() {
  const navigate = useNavigate();
  return (
    <IconButton
      label="Private chat"
      className="max-sm:hidden"
      onClick={() => void navigate({ to: '/convo/$threadId', params: { threadId: String(THREAD_IDS.private) } })}
    >
      <Detective size={19} />
    </IconButton>
  );
}

/** Above the message box of the private chat: says what it is, and ends it. */
export function PrivateChatPill() {
  const navigate = useNavigate();
  const end = useEndPrivateChat();
  return (
    <div
      className="glass flex items-center gap-2 rounded-[18px] py-1.5 pr-1.5 pl-3.5 text-[13.5px]"
      data-testid="private-chat"
    >
      <Detective size={15} weight="fill" className="shrink-0 text-accent" />
      <span className="min-w-0 flex-1 truncate text-ink">Private: nothing is kept</span>
      <IconButton
        label="End private chat"
        size="sm"
        disabled={end.isPending}
        onClick={() =>
          end.mutate(undefined, {
            onSuccess: () => void navigate({ to: '/convo' }),
            onError: (e) => toast.error('Could not end the private chat', { body: errorMessage(e) }),
          })
        }
      >
        <X size={14} />
      </IconButton>
    </div>
  );
}
