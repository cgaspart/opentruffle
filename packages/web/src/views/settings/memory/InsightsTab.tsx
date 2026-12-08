import type { Insight, InsightScope } from '@opentruffle/shared';
import { PencilSimple, Trash } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import { Button } from '../../../components/ui/Button';
import { TextArea } from '../../../components/ui/Field';
import { Dialog } from '../../../components/ui/Overlay';
import { api } from '../../../lib/api';
import { formatRelative } from '../../../lib/time';
import { errorMessage, toast } from '../../../lib/toast';
import { sk } from '../data';
import { Badge, ConfirmDialog, EmptyState, Loaded, SCROLL_DIALOG, Segmented, Switch, useDialogState } from '../ui';

const SCOPE_LABEL: Record<InsightScope, string> = {
  global: 'Everywhere',
  thread: 'One conversation',
  situational: 'Situational',
};

function InsightEditor({ insight, onClose }: { insight: Insight | null; onClose: () => void }) {
  const qc = useQueryClient();
  const [text, setText] = useState('');
  useEffect(() => setText(insight?.text ?? ''), [insight]);
  const save = useMutation({
    mutationFn: (i: Insight) =>
      api.call('PATCH /memory/insights/:id', { params: { id: i.id }, body: { text: text.trim() } }),
    onSuccess: () => {
      toast.success('Insight updated', { body: 'It takes effect from the next reply.' });
      void qc.invalidateQueries({ queryKey: sk.insightsAll });
      onClose();
    },
    onError: (e) => toast.error('Insight not saved', { body: errorMessage(e) }),
  });
  return (
    <Dialog open={insight !== null} onClose={onClose} title="Edit insight" className={SCROLL_DIALOG}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (insight && text.trim()) save.mutate(insight);
        }}
      >
        <TextArea label="Insight" value={text} onChange={(e) => setText(e.target.value)} data-autofocus required />
        <p className="-mt-2 text-[12.5px] text-ink-3">Your edit is recorded as a change, and Dream learns from it.</p>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={save.isPending} disabled={!text.trim()}>
            Save
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** Behavioural insights (§1.4 L5–L6): how it has learned to work with you. */
export function InsightsTab() {
  const qc = useQueryClient();
  const [retired, setRetired] = useState(false);
  const [scope, setScope] = useState<InsightScope | 'all'>('all');
  const retiredId = useId();
  const query = useQuery({
    queryKey: sk.insights(retired),
    queryFn: ({ signal }) =>
      api
        .call('GET /memory/insights', { query: retired ? { include_retired: true } : {}, signal })
        .then((r) => r.insights),
  });
  const [editing, setEditing] = useState<Insight | null>(null);
  const [retiring, askRetire, closeRetire] = useDialogState<Insight>();
  const retire = useMutation({
    mutationFn: (id: string) => api.call('DELETE /memory/insights/:id', { params: { id } }),
    onSuccess: () => {
      closeRetire();
      toast.success('Insight retired');
      void qc.invalidateQueries({ queryKey: sk.insightsAll });
    },
    onError: (e) => toast.error('Not retired', { body: errorMessage(e) }),
  });
  return (
    <div data-testid="insights-tab">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <Segmented
          label="Scope"
          value={scope}
          onChange={setScope}
          options={[
            { value: 'all', label: 'All' },
            { value: 'global', label: 'Everywhere' },
            { value: 'thread', label: 'Conversation' },
            { value: 'situational', label: 'Situational' },
          ]}
        />
        <label htmlFor={retiredId} className="flex items-center gap-2 text-[14px] text-ink-2">
          <Switch id={retiredId} checked={retired} onChange={setRetired} label="Show retired" />
          Show retired
        </label>
      </div>
      <Loaded query={query}>
        {(all) => {
          const list = all
            .filter((i) => scope === 'all' || i.scope === scope)
            .sort(
              (a, b) => Number(a.retired_at !== null) - Number(b.retired_at !== null) || b.updated_at - a.updated_at,
            );
          return list.length === 0 ? (
            <EmptyState
              title="No insights yet."
              body="They appear as it notices what works for you: corrections, feedback and tool errors."
            />
          ) : (
            <ul className="flex flex-col gap-2.5" aria-label="Insights">
              {list.map((i) => (
                <li key={i.id} className="glass rounded-[20px] px-4 py-3" data-testid="insight-item">
                  <p className={i.retired_at ? 'text-[15px] text-ink-3 line-through' : 'text-[15px] text-ink'}>
                    {i.text}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                    <p className="flex flex-wrap items-center gap-1.5 text-[12.5px] text-ink-3">
                      <Badge>{SCOPE_LABEL[i.scope]}</Badge>
                      {i.scope_ref ? <span className="truncate">{i.scope_ref}</span> : null}
                      <span>
                        {i.retired_at
                          ? `retired ${formatRelative(i.retired_at)}`
                          : `revised ${formatRelative(i.updated_at)}`}
                      </span>
                    </p>
                    {i.retired_at === null ? (
                      <div className="flex gap-1">
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={<PencilSimple size={14} />}
                          onClick={() => setEditing(i)}
                        >
                          Edit
                        </Button>
                        <Button size="sm" variant="ghost" icon={<Trash size={14} />} onClick={() => askRetire(i)}>
                          Retire
                        </Button>
                      </div>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          );
        }}
      </Loaded>
      <InsightEditor insight={editing} onClose={() => setEditing(null)} />
      <ConfirmDialog
        open={retiring !== null}
        onClose={closeRetire}
        title="Retire this insight?"
        body="It stops shaping replies. The change is kept so Dream can learn from it."
        confirmLabel="Retire"
        busy={retire.isPending}
        onConfirm={() => retiring && retire.mutate(retiring.id)}
      />
    </div>
  );
}
