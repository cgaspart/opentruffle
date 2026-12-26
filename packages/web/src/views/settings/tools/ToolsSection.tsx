import type { SkillInfo, UserTool } from '@opentruffle/shared';
import { Code, Trash } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '../../../components/ui/Button';
import { Dialog } from '../../../components/ui/Overlay';
import { Spinner } from '../../../components/ui/Spinner';
import { api } from '../../../lib/api';
import { formatRelative } from '../../../lib/time';
import { errorMessage, toast } from '../../../lib/toast';
import { UnofficialBadge } from '../apps/AppsSection';
import { isSiteSkill, SITE_SKILL_HINT } from '../apps/provenance';
import {
  Badge,
  ConfirmDialog,
  EmptyState,
  ErrorNote,
  Loaded,
  Panel,
  SCROLL_DIALOG,
  SectionHeader,
  Switch,
  useDialogState,
} from '../ui';
import { argumentSummary, skillSourceLabel, sortTools } from './model';

const TOOLS = ['sandbox', 'tools'] as const;
const SKILLS = ['sandbox', 'skills'] as const;

function CodeDialog({ name, onClose }: { name: string | null; onClose: () => void }) {
  const q = useQuery({
    queryKey: ['sandbox', 'tool', name],
    queryFn: ({ signal }) => api.call('GET /sandbox/tools/:name', { params: { name: name! }, signal }),
    enabled: name !== null,
  });
  return (
    <Dialog
      open={name !== null}
      onClose={onClose}
      title={name ? `${name} · tool.py` : ''}
      className={`max-w-2xl ${SCROLL_DIALOG}`}
    >
      {q.data ? (
        <div className="flex flex-col gap-3">
          <p className="text-[14px] text-ink-2">{q.data.tool.description}</p>
          <pre
            className="max-h-[60dvh] overflow-auto rounded-[14px] bg-accent-soft px-3 py-2 font-mono text-[12.5px] whitespace-pre text-ink"
            data-testid="tool-code"
          >
            {q.data.code || '(no code saved)'}
          </pre>
        </div>
      ) : q.isError ? (
        <ErrorNote error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        <div className="flex items-center gap-2 text-ink-3" role="status">
          <Spinner size={15} /> Loading the code…
        </div>
      )}
    </Dialog>
  );
}

function ToolRow({ t, onView, onDelete }: { t: UserTool; onView: () => void; onDelete: () => void }) {
  const qc = useQueryClient();
  const toggle = useMutation({
    mutationFn: (enabled: boolean) =>
      api.call('PATCH /sandbox/tools/:name', { params: { name: t.name }, body: { enabled } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: TOOLS }),
    onError: (e) => toast.error('Not changed', { body: errorMessage(e) }),
  });
  return (
    <li
      className="flex flex-col gap-2 border-line py-3 first:pt-0 last:pb-0 [&+&]:border-t sm:flex-row sm:items-center sm:justify-between"
      data-testid="user-tool"
      data-tool={t.name}
    >
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <code className="font-mono text-[14px] font-medium text-ink">{t.name}</code>
          <Badge>v{t.version}</Badge>
          {t.enabled ? null : <Badge tone="warn">Off</Badge>}
        </div>
        <p className="mt-0.5 text-[13.5px] text-ink-2">{t.description}</p>
        <p className="mt-0.5 text-[12.5px] text-ink-3">
          {argumentSummary(t.input_schema)} · written {formatRelative(t.created_at)}
        </p>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        <Switch
          checked={t.enabled}
          onChange={(v) => toggle.mutate(v)}
          disabled={toggle.isPending}
          label={`${t.enabled ? 'Turn off' : 'Turn on'} ${t.name}`}
        />
        <Button size="sm" icon={<Code size={14} />} onClick={onView}>
          Code
        </Button>
        <Button size="sm" variant="ghost" icon={<Trash size={14} />} onClick={onDelete} aria-label={`Delete ${t.name}`}>
          Delete
        </Button>
      </div>
    </li>
  );
}

function SkillRow({ s }: { s: SkillInfo }) {
  const site = isSiteSkill(s);
  return (
    <li className="border-line py-3 first:pt-0 last:pb-0 [&+&]:border-t" data-testid="skill" data-skill={s.name}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[14.5px] font-medium text-ink">{s.name}</span>
        <Badge tone={site ? 'accent' : 'muted'}>{skillSourceLabel(s)}</Badge>
        {site ? (
          <span title={SITE_SKILL_HINT}>
            <UnofficialBadge />
          </span>
        ) : null}
      </div>
      {s.description ? <p className="mt-0.5 text-[13.5px] text-ink-2">{s.description}</p> : null}
    </li>
  );
}

/**
 * Settings → Tools (A13, A15): the tools the assistant wrote for itself (tool_create), which it
 * runs in the sandbox, uses in other tools and can schedule as gates; and the skills it can read.
 */
export function ToolsSection() {
  const qc = useQueryClient();
  const tools = useQuery({
    queryKey: TOOLS,
    queryFn: ({ signal }) => api.call('GET /sandbox/tools', { signal }).then((r) => sortTools(r.tools)),
  });
  const skills = useQuery({
    queryKey: SKILLS,
    queryFn: ({ signal }) => api.call('GET /sandbox/skills', { signal }).then((r) => r.skills),
  });
  const [viewing, showCode, hideCode] = useDialogState<string>();
  const [deleting, showDelete, hideDelete] = useDialogState<string>();
  const remove = useMutation({
    mutationFn: (name: string) => api.call('DELETE /sandbox/tools/:name', { params: { name } }),
    onSuccess: (_r, name) => {
      toast.success(`${name} deleted`);
      void qc.invalidateQueries({ queryKey: TOOLS });
      hideDelete();
    },
    onError: (e) => toast.error('Not deleted', { body: errorMessage(e) }),
  });
  return (
    <div>
      <SectionHeader
        title="Tools"
        description="Tools the assistant wrote for itself run in an isolated sandbox. Whatever they do in your apps goes through the same permissions as everything else."
      />
      <Panel
        title="Its tools"
        description="A tool can also be a schedule's gate: put its name under Gate tool in a schedule, and the schedule runs only when the tool says so."
        testId="user-tools"
      >
        <Loaded query={tools} label="Loading tools">
          {(list) =>
            list.length === 0 ? (
              <EmptyState
                title="No tools yet"
                body="Ask for one in Convo, for example: “write a tool that checks my GitHub PRs and tells me which need review”."
              />
            ) : (
              <ul>
                {list.map((t) => (
                  <ToolRow key={t.name} t={t} onView={() => showCode(t.name)} onDelete={() => showDelete(t.name)} />
                ))}
              </ul>
            )
          }
        </Loaded>
      </Panel>
      <Panel
        title="Skills"
        description="Step-by-step instructions it reads before a task. Site skills use the Browser on sites without a public API."
        testId="skills"
      >
        <Loaded query={skills} label="Loading skills">
          {(list) =>
            list.length === 0 ? (
              <p className="text-[14px] text-ink-3">No skills are installed.</p>
            ) : (
              <ul>
                {list.map((s) => (
                  <SkillRow key={s.name} s={s} />
                ))}
              </ul>
            )
          }
        </Loaded>
      </Panel>
      <CodeDialog name={viewing} onClose={hideCode} />
      <ConfirmDialog
        open={deleting !== null}
        onClose={hideDelete}
        title={`Delete ${deleting ?? ''}?`}
        body="Its code is removed from the box. Schedules that use it as a gate will fail until it exists again."
        confirmLabel="Delete"
        busy={remove.isPending}
        onConfirm={() => deleting && remove.mutate(deleting)}
      />
    </div>
  );
}
