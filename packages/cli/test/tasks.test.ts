import type { ServerTask, ServerTasksPolicy } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { EXIT } from '../src/exit.js';
import { type FakeCore, ot, startFakeCore, type TestEnv, testEnv } from './helpers.js';

let core: FakeCore | undefined;
let t: TestEnv | undefined;

afterEach(async () => {
  await core?.close();
  t?.cleanup();
  core = undefined;
  t = undefined;
});

const baseTask = (p: Partial<ServerTask> & Pick<ServerTask, 'id'>): ServerTask => ({
  parent_task_id: null,
  thread_id: 0,
  run_id: null,
  card_node_id: 10,
  kind: 'tailscale_setup',
  title: 'Set up Tailscale',
  goal: 'Set up Tailscale',
  source_message: 'Set up Tailscale',
  source_node_id: 9,
  sender_origin: { kind: 'owner_session', actor_id: 'device:d1' },
  status: 'awaiting_approval',
  progress_label: 'Waiting for approval',
  bytes_done: null,
  bytes_total: null,
  plan: {
    revision: 1,
    summary: 'Install and connect Tailscale',
    operations: [
      {
        op_id: 'ts-1',
        kind: 'tailscale_connect',
        summary: 'Connect Tailscale',
        target: 'tailscale:connect',
        details: {},
        estimated_bytes: null,
        network_exposure: 'tailnet',
        privileged: false,
        reversible: true,
        requires_approval: true,
        already_satisfied: false,
      },
    ],
    estimated_bytes: null,
    services_affected: ['tailscaled'],
    paths_affected: [],
    network_exposure: 'tailnet',
    requires_approval: true,
    approval_reason: 'Confirm once',
    scope_change_summary: null,
    options: [],
    remember_key: null,
    remember_label: null,
  },
  plan_revision: 1,
  grant_id: null,
  login_url: null,
  login_label: null,
  verification: null,
  summary: null,
  recovery_actions: [],
  error: null,
  needs_enable: false,
  can_undo: false,
  created_at: 1_700_000_000_000,
  started_at: 1_700_000_000_100,
  ended_at: null,
  updated_at: 1_700_000_000_200,
  ...p,
});

describe('ot tasks', () => {
  it('lists, shows, starts, approves, stops and manages policy', async () => {
    const policy: ServerTasksPolicy = {
      enabled: false,
      auto_model_downloads: true,
      model_storage_budget_gb: 50,
      trusted_model_orgs: ['mistralai'],
      project_folders: [],
      system_changes: 'ask_once',
      allow_advanced_commands: false,
      max_parallel_tasks: 3,
      policy_version: 1,
    };
    const task = baseTask({ id: 'tsk_1' });

    core = await startFakeCore({
      handlers: {
        'GET /server-tasks': () => ({ json: { tasks: [task] } }),
        'GET /server-tasks/:id': () => ({
          json: { task, steps: [], children: [], file_changes: [], grant: null },
        }),
        'POST /server-tasks': (r) => ({
          status: 202,
          json: {
            task: baseTask({
              id: 'tsk_2',
              goal: String((r.body as { goal: string }).goal),
              title: 'Download Mistral',
              kind: 'model_download',
              status: 'queued',
            }),
          },
        }),
        'POST /server-tasks/:id/approve': () => {
          task.status = 'running';
          return {
            json: {
              task,
              grant: {
                id: 'gr_1',
                task_id: task.id,
                parent_grant_id: null,
                owner_actor: 'key:1',
                plan_revision: 1,
                policy_version: 1,
                approved_ops: [],
                allowed_paths: [],
                allowed_packages: [],
                allowed_services: [],
                max_bytes: null,
                selected_options: [],
                auto_granted: false,
                expires_at: 2_000_000_000_000,
                revoked_at: null,
                revoke_reason: null,
                created_at: 1_700_000_000_200,
              },
            },
          };
        },
        'POST /server-tasks/:id/cancel': () => {
          task.status = 'cancelled';
          return { json: { task } };
        },
        'POST /server-tasks/stop-all': () => ({ json: { stopped: 1 } }),
        'GET /server-tasks/policy': () => ({ json: { policy, rules: [] } }),
        'PUT /server-tasks/policy': (r) => {
          Object.assign(policy, r.body);
          policy.policy_version += 1;
          return { json: { policy, rules: [] } };
        },
      },
    });
    t = testEnv({ env: { OT_URL: core.url, OT_API_KEY: 'test-key' } });

    const ls = await ot(t, 'tasks', 'list');
    expect(ls.code).toBe(EXIT.ok);
    expect(ls.out).toContain('tsk_1');
    expect(ls.out).toContain('Set up Tailscale');

    const show = await ot(t, 'tasks', 'show', 'tsk_1');
    expect(show.code).toBe(EXIT.ok);
    expect(show.out).toContain('Connect Tailscale');

    const started = await ot(t, 'tasks', 'start', 'Download latest Mistral', '--kind', 'model_download', '--json');
    expect(started.code).toBe(EXIT.ok);
    expect(JSON.parse(started.out).task.id).toBe('tsk_2');

    const approved = await ot(t, 'tasks', 'approve', 'tsk_1', '--enable');
    expect(approved.code).toBe(EXIT.ok);
    expect(approved.out).toContain('Approved tsk_1');

    const stopped = await ot(t, 'tasks', 'stop', 'tsk_1');
    expect(stopped.code).toBe(EXIT.ok);
    expect(stopped.out).toContain('Stopped tsk_1');

    const stopAll = await ot(t, 'tasks', 'stop-all');
    expect(stopAll.code).toBe(EXIT.ok);
    expect(stopAll.out).toContain('Stopped 1');

    const pol = await ot(t, 'tasks', 'policy', '--enable');
    expect(pol.code).toBe(EXIT.ok);
    expect(pol.out).toContain('Server tasks: enabled');
  });
});
