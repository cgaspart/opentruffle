import type { ProfileEntry } from '@opentruffle/shared';
import { PencilSimple, Plus, Trash } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Button } from '../../../components/ui/Button';
import { TextField } from '../../../components/ui/Field';
import { Dialog } from '../../../components/ui/Overlay';
import { api, isApiError } from '../../../lib/api';
import { formatRelative } from '../../../lib/time';
import { errorMessage, toast } from '../../../lib/toast';
import { sk } from '../data';
import { Badge, ConfirmDialog, EmptyState, Loaded, SCROLL_DIALOG, useDialogState } from '../ui';
import { formatDate } from './history';

function ProfileEditor({ entry, open, onClose }: { entry: ProfileEntry | null; open: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setKey(entry?.key ?? '');
    setValue(entry?.value ?? '');
    setError(null);
  }, [open, entry]);
  const save = useMutation({
    mutationFn: () =>
      entry
        ? api.call('PATCH /memory/profile/:id', {
            params: { id: entry.id },
            body: { key: key.trim(), value: value.trim() },
          })
        : api.call('POST /memory/profile', { body: { key: key.trim(), value: value.trim() } }),
    onSuccess: () => {
      toast.success(entry ? 'Profile updated' : 'Added to your profile');
      void qc.invalidateQueries({ queryKey: sk.profile });
      onClose();
    },
    onError: (e) =>
      setError(isApiError(e, 409) ? 'This entry changed in the meantime. Close this and try again.' : errorMessage(e)),
  });
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={entry ? 'Edit profile entry' : 'Add to your profile'}
      className={SCROLL_DIALOG}
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (key.trim() && value.trim()) save.mutate();
        }}
      >
        <TextField
          label="What"
          value={key}
          onChange={(e) => setKey(e.target.value)}
          placeholder="Home city"
          data-autofocus
          required
        />
        <TextField
          label="Value"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="Lisbon"
          required
        />
        {entry ? <p className="-mt-2 text-[12.5px] text-ink-3">The previous value stays in its history.</p> : null}
        {error ? (
          <p role="alert" className="text-[13.5px] text-stop">
            {error}
          </p>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={save.isPending} disabled={!key.trim() || !value.trim()}>
            Save
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** The user profile (§1.4 L5): weighted heavily in every prompt. */
export function ProfileTab() {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: sk.profile,
    queryFn: ({ signal }) => api.call('GET /memory/profile', { signal }).then((r) => r.entries),
  });
  const [editing, setEditing] = useState<{ entry: ProfileEntry | null } | null>(null);
  const [removing, askRemove, closeRemove] = useDialogState<ProfileEntry>();
  const remove = useMutation({
    mutationFn: (id: string) => api.call('DELETE /memory/profile/:id', { params: { id } }),
    onSuccess: () => {
      closeRemove();
      toast.success('Removed from your profile');
      void qc.invalidateQueries({ queryKey: sk.profile });
    },
    onError: (e) => toast.error('Not removed', { body: errorMessage(e) }),
  });
  return (
    <div data-testid="profile-tab">
      <div className="mb-3 flex items-center justify-between gap-2">
        <p className="text-[14px] text-ink-3">The essentials it keeps in mind in every conversation.</p>
        <Button variant="primary" icon={<Plus size={15} />} onClick={() => setEditing({ entry: null })}>
          Add
        </Button>
      </div>
      <Loaded query={query}>
        {(entries) =>
          entries.length === 0 ? (
            <EmptyState title="Your profile is empty." body="It fills in as you talk, or add things yourself." />
          ) : (
            <ul className="glass overflow-hidden rounded-[22px]" aria-label="Profile">
              {[...entries]
                .sort((a, b) => a.key.localeCompare(b.key))
                .map((p) => (
                  <li
                    key={p.id}
                    className="flex flex-wrap items-center gap-x-3 gap-y-1 border-line px-4 py-3 [&+&]:border-t"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-[13px] text-ink-3">{p.key}</p>
                      <p className="text-[15.5px] text-ink">{p.value}</p>
                      <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[12px] text-ink-3">
                        {p.trust === 'user' ? <Badge tone="accent">You said</Badge> : null}
                        {p.trust === 'external' ? <Badge tone="warn">From an app</Badge> : null}
                        <span>
                          {p.valid_from ? `Since ${formatDate(p.valid_from)} · ` : ''}updated{' '}
                          {formatRelative(p.updated_at)}
                        </span>
                      </p>
                    </div>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<PencilSimple size={14} />}
                      onClick={() => setEditing({ entry: p })}
                    >
                      Edit
                    </Button>
                    <Button size="sm" variant="ghost" icon={<Trash size={14} />} onClick={() => askRemove(p)}>
                      Remove
                    </Button>
                  </li>
                ))}
            </ul>
          )
        }
      </Loaded>
      <ProfileEditor open={editing !== null} entry={editing?.entry ?? null} onClose={() => setEditing(null)} />
      <ConfirmDialog
        open={removing !== null}
        onClose={closeRemove}
        title={`Remove “${removing?.key ?? ''}”?`}
        body="It is removed with its history."
        confirmLabel="Remove"
        busy={remove.isPending}
        onConfirm={() => removing && remove.mutate(removing.id)}
      />
    </div>
  );
}
