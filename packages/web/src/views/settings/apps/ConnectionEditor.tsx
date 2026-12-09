import type { Connection, ConnectionUpdate, GlobalPermission, PermissionLevel } from '@opentruffle/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import { Button } from '../../../components/ui/Button';
import { TextField } from '../../../components/ui/Field';
import { Dialog } from '../../../components/ui/Overlay';
import { api } from '../../../lib/api';
import { errorMessage, toast } from '../../../lib/toast';
import { sk } from '../data';
import { Row, SCROLL_DIALOG, Select, Switch } from '../ui';
import { effectivePermission, GLOBAL_PERMISSIONS, PERMISSION_LABEL } from './permissions';

const LEVELS: readonly PermissionLevel[] = ['default', 'read_only', 'read_write', 'auto_review'];

export function permissionOptions(global: GlobalPermission): { value: PermissionLevel; label: string }[] {
  return LEVELS.map((value) => ({
    value,
    label: value === 'default' ? `Use default (${PERMISSION_LABEL[global]})` : PERMISSION_LABEL[value],
  }));
}

/** Only the fields that changed, so a PATCH never clobbers something edited elsewhere. */
export function connectionDiff(
  c: Connection,
  next: { label: string; permission: PermissionLevel; review_notes: string; allow_proactive_writes: boolean },
): ConnectionUpdate {
  const out: ConnectionUpdate = {};
  const label = next.label.trim();
  if (label && label !== c.label) out.label = label;
  if (next.permission !== c.permission) out.permission = next.permission;
  const notes = next.review_notes.trim() || null;
  if (notes !== c.review_notes) out.review_notes = notes;
  if (next.allow_proactive_writes !== c.allow_proactive_writes)
    out.allow_proactive_writes = next.allow_proactive_writes;
  return out;
}

/** Patch one connection and keep the per-app connection lists in step. */
export function useUpdateConnection() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { connection: Connection; patch: ConnectionUpdate }) =>
      api.call('PATCH /connections/:id', { params: { id: v.connection.id }, body: v.patch }),
    onMutate: ({ connection, patch }) => {
      // Synchronously, so controlled inputs never flip back for a frame.
      const key = sk.connections(connection.app_id);
      const prev = qc.getQueryData<Connection[]>(key);
      qc.setQueryData<Connection[]>(key, (list) => list?.map((c) => (c.id === connection.id ? { ...c, ...patch } : c)));
      void qc.cancelQueries({ queryKey: key }, { revert: false });
      return { prev, key };
    },
    onError: (e, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(ctx.key, ctx.prev);
      toast.error('Connection not updated', { body: errorMessage(e) });
    },
    onSuccess: (next) =>
      qc.setQueryData<Connection[]>(sk.connections(next.app_id), (list) =>
        list?.map((c) => (c.id === next.id ? next : c)),
      ),
  });
}

/** Rename an account, choose how much it may do, and write notes for the auto reviewer. */
export function ConnectionEditor({
  connection,
  appName,
  global,
  onClose,
}: {
  connection: Connection | null;
  appName: string;
  global: GlobalPermission;
  onClose: () => void;
}) {
  const update = useUpdateConnection();
  const permId = useId();
  const notesId = useId();
  const [label, setLabel] = useState('');
  const [permission, setPermission] = useState<PermissionLevel>('default');
  const [notes, setNotes] = useState('');
  const [proactive, setProactive] = useState(false);
  useEffect(() => {
    if (!connection) return;
    setLabel(connection.label);
    setPermission(connection.permission);
    setNotes(connection.review_notes ?? '');
    setProactive(connection.allow_proactive_writes);
  }, [connection]);

  const effective = effectivePermission(permission, global);
  const hint = GLOBAL_PERMISSIONS.find((p) => p.value === effective)?.hint;
  const labelError = label.trim() ? null : 'Give this account a name.';

  return (
    <Dialog
      open={connection !== null}
      onClose={onClose}
      title={`${appName} · ${connection?.label ?? ''}`}
      className={`max-w-lg ${SCROLL_DIALOG}`}
    >
      {connection ? (
        <form
          className="flex flex-col gap-4"
          data-testid="connection-editor"
          onSubmit={(e) => {
            e.preventDefault();
            if (labelError) return;
            const patch = connectionDiff(connection, {
              label,
              permission,
              review_notes: notes,
              allow_proactive_writes: proactive,
            });
            if (Object.keys(patch).length === 0) return onClose();
            update.mutate(
              { connection, patch },
              {
                onSuccess: () => {
                  toast.success('Connection saved');
                  onClose();
                },
              },
            );
          }}
        >
          <TextField
            label="Name"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            error={labelError}
            hint={connection.account_hint ?? undefined}
            data-autofocus
          />
          <div className="flex flex-col gap-1.5">
            <label htmlFor={permId} className="text-[13px] font-medium text-ink-2">
              What it may do
            </label>
            <Select
              id={permId}
              value={permission}
              options={permissionOptions(global)}
              onChange={(e) => setPermission(e.target.value as PermissionLevel)}
            />
            {hint ? <p className="text-[13px] text-ink-3">{hint}</p> : null}
          </div>
          {effective === 'auto_review' ? (
            <div className="flex flex-col gap-1.5">
              <label htmlFor={notesId} className="text-[13px] font-medium text-ink-2">
                Notes for the reviewer
              </label>
              <textarea
                id={notesId}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                rows={4}
                placeholder="Replies to my team are fine. Never email anyone outside the company without asking."
                className="resize-y rounded-2xl border border-line bg-glass-strong px-4 py-3 text-[16px] text-ink outline-none placeholder:text-ink-3 focus:border-accent sm:text-[15px] focus:shadow-[0_0_0_4px_var(--accent-soft)]"
              />
            </div>
          ) : null}
          {effective !== 'read_only' ? (
            <Row
              label="Act on its own initiative"
              hint="Allow changes from background work, not only when you ask. Off means it always asks first."
            >
              <Switch checked={proactive} onChange={setProactive} label="Act on its own initiative" />
            </Row>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={update.isPending} disabled={!!labelError}>
              Save
            </Button>
          </div>
        </form>
      ) : null}
    </Dialog>
  );
}
