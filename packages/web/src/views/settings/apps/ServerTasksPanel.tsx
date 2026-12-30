import type { ServerTasksPolicy } from '@opentruffle/shared';
import { FolderPlus, StopCircle, Trash } from '@phosphor-icons/react';
import { useEffect, useId, useState } from 'react';
import { Button } from '../../../components/ui/Button';
import { cx } from '../../../components/ui/cx';
import {
  useRevokeServerTaskRule,
  useServerTasksPolicy,
  useStopAllServerTasks,
  useUpdateServerTasksPolicy,
} from '../../../lib/server-tasks';
import { errorMessage, toast } from '../../../lib/toast';
import { inputClass, Loaded, Panel, Row, Select, Switch } from '../ui';

const SYSTEM_CHANGE_OPTIONS = [
  { value: 'ask_once', label: 'Ask once per task' },
  { value: 'disabled', label: 'Disabled' },
] as const;

/**
 * Settings → Permissions → Server tasks (docs/server-tasks.md).
 * Initially off. Controls automatic managed model downloads + storage budget,
 * authorized project folders, system-change approvals, remembered rules and
 * the global emergency stop.
 */
export function ServerTasksPanel() {
  const query = useServerTasksPolicy();
  const update = useUpdateServerTasksPolicy();
  const revokeRule = useRevokeServerTaskRule();
  const stopAll = useStopAllServerTasks();
  const budgetId = useId();
  const folderId = useId();
  const sysId = useId();

  const policy = query.data?.policy;
  const rules = query.data?.rules ?? [];

  const [budgetRaw, setBudgetRaw] = useState(String(policy?.model_storage_budget_gb ?? 50));
  const [newFolder, setNewFolder] = useState('');

  useEffect(() => {
    if (policy) setBudgetRaw(String(policy.model_storage_budget_gb));
  }, [policy?.model_storage_budget_gb, policy]);

  const parsedBudget = Number(budgetRaw.trim());
  const budgetValid = Number.isFinite(parsedBudget) && parsedBudget >= 1 && parsedBudget <= 10_000;
  const budgetDirty = Boolean(policy && budgetValid && parsedBudget !== policy.model_storage_budget_gb);

  const save = (patch: Partial<ServerTasksPolicy>, message?: string) =>
    update.mutate(patch, {
      onSuccess: () => {
        if (message) toast.success(message);
      },
      onError: (e) => toast.error('Could not update server task policy', { body: errorMessage(e) }),
    });

  return (
    <Panel
      id="server-tasks"
      title="Server tasks"
      description="Let background sub-agents download models, configure Tailscale, edit authorized project folders and install software with one approval per outcome."
      testId="server-tasks-policy"
    >
      <Loaded query={query} label="Loading server task permissions">
        {({ policy: p }) => (
          <div>
            <Row
              label="Enable server tasks"
              hint="Off by default. Turning this off stops active tasks and revokes pending grants."
            >
              <Switch
                checked={p.enabled}
                label="Enable server tasks"
                disabled={update.isPending}
                onChange={(enabled) =>
                  save({ enabled }, enabled ? 'Server tasks enabled' : 'Server tasks disabled and active tasks stopped')
                }
              />
            </Row>

            <Row
              label="Automatic model downloads"
              hint="Download compatible releases from trusted publishers within your storage budget without extra prompts. Never restarts the live model."
            >
              <Switch
                checked={p.auto_model_downloads}
                label="Automatic model downloads"
                disabled={update.isPending || !p.enabled}
                onChange={(auto_model_downloads) => save({ auto_model_downloads })}
              />
            </Row>

            <Row
              htmlFor={budgetId}
              label="Custom model storage budget (GB)"
              hint="Downloads that would exceed this budget pause and ask you first."
            >
              <form
                className="flex items-center gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!budgetDirty) return;
                  save({ model_storage_budget_gb: parsedBudget }, `Model budget set to ${parsedBudget} GB`);
                }}
              >
                <input
                  id={budgetId}
                  inputMode="numeric"
                  value={budgetRaw}
                  disabled={!p.enabled}
                  onChange={(e) => setBudgetRaw(e.target.value)}
                  className={inputClass(cx('w-28 tabular-nums', !budgetValid && 'border-stop'))}
                />
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  disabled={!budgetDirty || !p.enabled}
                  loading={update.isPending}
                >
                  Save
                </Button>
              </form>
            </Row>

            <Row
              htmlFor={sysId}
              label="System and network changes"
              hint="Tailscale, packages and services. Ask once per task covers dependencies and verification."
            >
              <Select
                id={sysId}
                value={p.system_changes}
                disabled={!p.enabled || update.isPending}
                options={SYSTEM_CHANGE_OPTIONS}
                onChange={(e) => save({ system_changes: e.target.value as ServerTasksPolicy['system_changes'] })}
                className="w-52"
              />
            </Row>

            <Row
              label="Advanced unsandboxed commands"
              hint="Allow requesting an explicit exact host command when needed. Always asks; never creates a reusable root shell."
            >
              <Switch
                checked={p.allow_advanced_commands}
                label="Allow explicit advanced commands"
                disabled={update.isPending || !p.enabled}
                onChange={(allow_advanced_commands) => save({ allow_advanced_commands })}
              />
            </Row>

            <Row
              htmlFor={folderId}
              label="Authorized project folders"
              hint="Sub-agents may edit files (with automatic backup + Undo) and run isolated checks inside these absolute paths without extra prompts."
              stack
            >
              <form
                className="flex w-full flex-wrap gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  const trimmed = newFolder.trim();
                  if (!trimmed.startsWith('/')) {
                    toast.error('Enter an absolute path starting with /');
                    return;
                  }
                  const next = [...new Set([...p.project_folders, trimmed])];
                  save({ project_folders: next }, `Added ${trimmed}`);
                  setNewFolder('');
                }}
              >
                <input
                  id={folderId}
                  value={newFolder}
                  disabled={!p.enabled}
                  onChange={(e) => setNewFolder(e.target.value)}
                  placeholder="/home/user/projects/my-app"
                  className={inputClass('min-w-[240px] flex-1 font-mono text-[13.5px]')}
                />
                <Button
                  type="submit"
                  variant="ghost"
                  disabled={!p.enabled || !newFolder.trim()}
                  loading={update.isPending}
                  icon={<FolderPlus size={15} />}
                >
                  Add folder
                </Button>
              </form>
              {p.project_folders.length > 0 ? (
                <ul className="mt-2 w-full space-y-1.5" data-testid="server-task-folders">
                  {p.project_folders.map((folder) => (
                    <li
                      key={folder}
                      className="flex items-center justify-between gap-2 rounded-[12px] border border-line bg-glass px-3 py-1.5 text-[13px]"
                    >
                      <code className="truncate font-mono text-ink">{folder}</code>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={update.isPending}
                        onClick={() =>
                          save({ project_folders: p.project_folders.filter((f) => f !== folder) }, `Removed ${folder}`)
                        }
                        icon={<Trash size={14} />}
                      >
                        Remove
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : null}
            </Row>

            {rules.length > 0 ? (
              <Row
                label="Remembered permissions"
                hint="Repeatable task approvals you chose to remember. Revoke any rule at any time."
                stack
              >
                <ul className="w-full space-y-1.5" data-testid="server-task-rules">
                  {rules.map((r) => (
                    <li
                      key={r.id}
                      className="flex items-center justify-between gap-2 rounded-[12px] border border-line bg-glass px-3 py-2 text-[13px]"
                    >
                      <div className="min-w-0">
                        <span className="block truncate font-medium text-ink">{r.label}</span>
                        <span className="block font-mono text-[11.5px] text-ink-3">{r.rule_key}</span>
                      </div>
                      <Button
                        variant="ghost"
                        size="sm"
                        loading={revokeRule.isPending}
                        onClick={() =>
                          revokeRule.mutate(r.id, {
                            onSuccess: () => toast.success('Permission revoked'),
                            onError: (e) => toast.error('Could not revoke rule', { body: errorMessage(e) }),
                          })
                        }
                      >
                        Revoke
                      </Button>
                    </li>
                  ))}
                </ul>
              </Row>
            ) : null}

            <Row
              label="Emergency stop"
              hint="Immediately stop every active background task and revoke all pending grants."
            >
              <Button
                variant="stop"
                loading={stopAll.isPending}
                onClick={() =>
                  stopAll.mutate(undefined, {
                    onSuccess: (r) =>
                      toast.success(
                        r.stopped === 0
                          ? 'No active server tasks were running'
                          : `Stopped ${r.stopped} active server task(s)`,
                      ),
                    onError: (e) => toast.error('Emergency stop failed', { body: errorMessage(e) }),
                  })
                }
                icon={<StopCircle size={15} />}
                data-testid="server-tasks-stop-all"
              >
                Stop all tasks
              </Button>
            </Row>
          </div>
        )}
      </Loaded>
    </Panel>
  );
}
