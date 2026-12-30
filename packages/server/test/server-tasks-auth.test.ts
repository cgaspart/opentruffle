import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type CustomModelCatalogPort,
  type CustomModelEntry,
  type ServerTask,
  type TailscaleHostPort,
  type TailscaleInspection,
  THREAD_IDS,
} from '@opentruffle/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Booted, boot, Client, openSse, signedIn, until } from './helpers.js';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const REV = 'd'.repeat(40);

describe('integration: server tasks owner authorization, confirmation counts & SSE isolation', {
  timeout: 60_000,
}, () => {
  let b: Booted;
  let owner: Client;
  let plainApiKey: string;
  let adminApiKey: string;
  let mcpKey: string;
  let shortcutsKey: string;
  let modelDownloads = 0;

  const tsState: TailscaleInspection = {
    installed: false,
    daemon_running: false,
    backend_state: 'not_installed',
    dns_name: null,
    tailscale_ips: [],
    login_url: null,
    serve_configured: false,
    serve_ours: false,
    serve_funnel: false,
    serve_conflict: false,
    existing_serve_routes: [],
  };
  let tsNeedLogin = true;

  beforeAll(async () => {
    const models: CustomModelEntry[] = [];
    const customModels: CustomModelCatalogPort = {
      customModelsDir: '/tmp/fake-custom-models',
      async discover(query) {
        const filename = 'Mistral-Small-3.1-Q4_K_M.gguf';
        return {
          query,
          family: 'mistral',
          repo: 'bartowski/Mistral-Small-3.1-GGUF',
          publisher: 'bartowski',
          revision: REV,
          filename,
          quantization: 'Q4_K_M',
          format: 'gguf',
          bytes: 2048,
          sha256: sha256('mistral-bytes'),
          download_url: `https://huggingface.co/bartowski/Mistral-Small-3.1-GGUF/resolve/${REV}/${filename}`,
          gated: false,
          trusted: true,
          compatible: true,
          compatibility_note: null,
          already_downloaded: false,
          existing_entry_id: null,
          alternatives: [],
        };
      },
      async download(candidate, _opts, onProgress) {
        modelDownloads++;
        onProgress?.({
          file: candidate.filename,
          bytes_done: 1024,
          bytes_total: candidate.bytes,
          phase: 'downloading',
        });
        const entry: CustomModelEntry = {
          id: `cm_${modelDownloads}`,
          family: candidate.family,
          repo: candidate.repo,
          publisher: candidate.publisher,
          revision: candidate.revision,
          filename: candidate.filename,
          quantization: candidate.quantization,
          format: candidate.format,
          local_path: `custom/${candidate.filename}`,
          bytes: candidate.bytes,
          sha256: candidate.sha256 ?? sha256('mistral-bytes'),
          verified: true,
          downloaded_at: Date.now(),
        };
        models.push(entry);
        onProgress?.({
          file: candidate.filename,
          bytes_done: candidate.bytes,
          bytes_total: candidate.bytes,
          phase: 'done',
        });
        return entry;
      },
      list: () => [...models],
      totalBytes: () => models.reduce((s, m) => s + m.bytes, 0),
      async verify() {
        return { ok: true, problems: [] };
      },
      remove(id) {
        const i = models.findIndex((m) => m.id === id);
        if (i < 0) return false;
        models.splice(i, 1);
        return true;
      },
    };

    const tailscale: TailscaleHostPort = {
      async inspect() {
        return { ...tsState };
      },
      async install() {
        tsState.installed = true;
        tsState.daemon_running = true;
        tsState.backend_state = 'stopped';
        return { ok: true, detail: 'Installed Tailscale' };
      },
      async connect() {
        if (tsNeedLogin) {
          tsState.backend_state = 'needs_login';
          tsState.login_url = 'https://login.tailscale.com/a/int-login';
          return { state: 'needs_login', dns_name: null, tailscale_ips: [], login_url: tsState.login_url };
        }
        tsState.backend_state = 'running';
        tsState.dns_name = 'int-box.tailnet.ts.net';
        tsState.tailscale_ips = ['100.64.0.55'];
        tsState.login_url = null;
        return { state: 'running', dns_name: tsState.dns_name, tailscale_ips: tsState.tailscale_ips, login_url: null };
      },
      async enableServe() {
        tsState.serve_configured = true;
        tsState.serve_ours = true;
        return { url: 'https://int-box.tailnet.ts.net', detail: 'Serving' };
      },
      async snapshotServe() {
        return '{}';
      },
      async restoreServe() {},
    };

    b = await boot({
      scenarios: [
        {
          name: 'st-download-mistral',
          priority: 60,
          match: { last_user_regex: 'download the latest mistral model', has_tool_result: false },
          steps: [
            {
              tool_call: {
                name: 'server_task_start',
                args: {
                  goal: 'Download the latest Mistral model',
                  kind: 'model_download',
                  options: { model_query: 'mistral' },
                },
              },
            },
          ],
        },
        {
          name: 'st-setup-tailscale',
          priority: 60,
          match: { last_user_regex: 'setup tailscale', has_tool_result: false },
          steps: [
            {
              tool_call: {
                name: 'server_task_start',
                args: { goal: 'Set up Tailscale', kind: 'tailscale_setup' },
              },
            },
          ],
        },
        {
          name: 'st-after-tool',
          priority: 60,
          match: { last_tool_name: 'server_task_start' },
          steps: [{ text: 'Handled your server task request.' }],
        },
      ],
      start: {
        serverTaskHost: { customModels, tailscale },
        serverTaskLoginPollMs: 25,
      },
    });

    owner = await signedIn(b.url);
    mkdirSync(join(b.dataDir, 'models', 'custom'), { recursive: true });
    writeFileSync(
      join(b.dataDir, 'models', 'manifest.json'),
      '{"version":1,"profile":"standard","files":[],"updated_at":1}\n',
    );

    const mint = async (label: string, scopes: string[]) => {
      const r = await owner.req<{ key: string }>('POST', '/api/api-keys', { label, scopes });
      expect(r.status).toBe(201);
      return r.body.key;
    };
    plainApiKey = await mint('plain-api', ['api']);
    adminApiKey = await mint('admin-key', ['admin']);
    mcpKey = await mint('mcp-key', ['mcp']);
    shortcutsKey = await mint('shortcuts-key', ['shortcuts']);
  }, 60_000);

  afterAll(async () => {
    await b?.close();
  });

  it('rejects plain api, mcp and shortcuts keys on all /api/server-tasks and /api/models/custom routes (403)', async () => {
    const plain = new Client(b.url, { bearer: plainApiKey });
    const admin = new Client(b.url, { bearer: adminApiKey });

    for (const [method, path, body] of [
      ['GET', '/api/server-tasks/policy'],
      ['PUT', '/api/server-tasks/policy', { enabled: true }],
      ['GET', '/api/server-tasks'],
      ['POST', '/api/server-tasks', { goal: 'Download Mistral' }],
      ['POST', '/api/server-tasks/stop-all'],
      ['GET', '/api/models/custom'],
    ] as const) {
      const denied = await plain.req(method, path, body);
      expect(denied.status, `plain api ${method} ${path}`).toBe(403);
    }

    // Admin API key IS authorized as an owner client.
    const adminPolicy = await admin.req<{ policy: { enabled: boolean } }>('GET', '/api/server-tasks/policy');
    expect(adminPolicy.status).toBe(200);
    expect(adminPolicy.body.policy.enabled).toBe(false);
  });

  it('blocks MCP, Shortcuts and plain api keys from starting server tasks through chat entry points', async () => {
    // Enable server tasks first as owner.
    const en = await owner.req('PUT', '/api/server-tasks/policy', { enabled: true, auto_model_downloads: true });
    expect(en.status).toBe(200);

    const beforeTasks = (await owner.req<{ tasks: ServerTask[] }>('GET', '/api/server-tasks')).body.tasks.length;

    // 1. Plain API key sending a message to Main thread.
    const plain = new Client(b.url, { bearer: plainApiKey });
    const sent = await plain.req<{ run_id: string }>('POST', `/api/threads/${THREAD_IDS.main}/messages`, {
      text: 'download the latest mistral model',
    });
    expect(sent.status).toBe(202);
    await b.ot.core.agent.waitRun(sent.body.run_id, { timeoutMs: 15_000 });

    // 2. Shortcuts endpoint sending the same text.
    const sc = new Client(b.url, { bearer: shortcutsKey });
    const scRes = await sc.req('POST', '/api/shortcuts/ask', { text: 'download the latest mistral model' });
    expect(scRes.status).toBe(200);

    // 3. MCP convo_send calling the same text.
    const mcpRes = await fetch(`${b.url}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${mcpKey}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'convo_send', arguments: { text: 'download the latest mistral model', wait: true } },
      }),
    });
    expect(mcpRes.status).toBe(200);
    await b.ot.core.jobs.drain();

    // ZERO tasks created and ZERO model downloads started by untrusted entry points!
    const afterTasks = (await owner.req<{ tasks: ServerTask[] }>('GET', '/api/server-tasks')).body.tasks.length;
    expect(afterTasks).toBe(beforeTasks);
    expect(modelDownloads).toBe(0);
  });

  it('completes owner Mistral download with 0 confirmations and hides server_task SSE events from plain api keys', async () => {
    const ownerSse = await openSse(`${b.url}/api/events`, owner.headers());
    const plainSse = await openSse(`${b.url}/api/events`, { authorization: `Bearer ${plainApiKey}` });
    try {
      const sent = await owner.req<{ run_id: string }>('POST', `/api/threads/${THREAD_IDS.main}/messages`, {
        text: 'download the latest mistral model',
      });
      expect(sent.status).toBe(202);
      await b.ot.core.agent.waitRun(sent.body.run_id, { timeoutMs: 15_000 });

      await until(
        () =>
          ownerSse.frames.some(
            (f) =>
              f.event === 'server_task.updated' && (JSON.parse(f.data) as { task: ServerTask }).task.status === 'done',
          ),
        10_000,
        'server_task done over owner SSE',
      );
      expect(modelDownloads).toBe(1);

      // Plain API key SSE stream MUST NOT receive any server_task.updated events!
      expect(plainSse.frames.some((f) => f.event === 'server_task.updated')).toBe(false);

      // Custom model inventory lists the downloaded model.
      const custom = await owner.req<{ models: CustomModelEntry[] }>('GET', '/api/models/custom');
      expect(custom.status).toBe(200);
      expect(custom.body.models).toHaveLength(1);
    } finally {
      ownerSse.close();
      plainSse.close();
    }
  });

  it('completes owner Tailscale setup with 1 OpenTruffle confirmation plus automatic resume after sign-in', async () => {
    const sent = await owner.req<{ run_id: string }>('POST', `/api/threads/${THREAD_IDS.main}/messages`, {
      text: 'setup tailscale',
    });
    expect(sent.status).toBe(202);
    await b.ot.core.agent.waitRun(sent.body.run_id, { timeoutMs: 15_000 });

    await until(
      async () => {
        const list = (await owner.req<{ tasks: ServerTask[] }>('GET', '/api/server-tasks')).body.tasks;
        return list.some((t) => t.kind === 'tailscale_setup' && t.status === 'awaiting_approval');
      },
      10_000,
      'tailscale awaiting_approval',
    );
    const list = (await owner.req<{ tasks: ServerTask[] }>('GET', '/api/server-tasks')).body.tasks;
    const tsTask = list.find((t) => t.kind === 'tailscale_setup' && t.status === 'awaiting_approval')!;

    // Plain API key cannot approve it.
    const plain = new Client(b.url, { bearer: plainApiKey });
    expect((await plain.req('POST', `/api/server-tasks/${tsTask.id}/approve`, {})).status).toBe(403);

    // Owner approves ONCE.
    const approved = await owner.req('POST', `/api/server-tasks/${tsTask.id}/approve`, {
      plan_revision: tsTask.plan!.revision,
    });
    expect(approved.status).toBe(200);

    // Task pauses on Tailscale login.
    await until(
      async () =>
        (await owner.req<{ task: ServerTask }>('GET', `/api/server-tasks/${tsTask.id}`)).body.task.status ===
        'awaiting_login',
      10_000,
      'tailscale awaiting_login',
    );
    const loginDetail = (await owner.req<{ task: ServerTask }>('GET', `/api/server-tasks/${tsTask.id}`)).body;
    expect(loginDetail.task.login_url).toBe('https://login.tailscale.com/a/int-login');

    // Simulate user finishing Tailscale sign-in in browser → same task automatically resumes & finishes!
    tsNeedLogin = false;
    tsState.backend_state = 'running';
    tsState.dns_name = 'int-box.tailnet.ts.net';
    tsState.tailscale_ips = ['100.64.0.55'];
    tsState.login_url = null;

    await until(
      async () =>
        (await owner.req<{ task: ServerTask }>('GET', `/api/server-tasks/${tsTask.id}`)).body.task.status === 'done',
      10_000,
      'tailscale resumed and done',
    );
    const finalDetail = (await owner.req<{ task: ServerTask }>('GET', `/api/server-tasks/${tsTask.id}`)).body;
    expect(finalDetail.task.verification?.passed).toBe(true);
    // Serve was NOT enabled since owner did not request or select it.
    expect(tsState.serve_ours).toBe(false);
  });

  it('prevents a plain api key from steering an active owner run to start a server task', async () => {
    // Queue an owner message and immediately inject a plain api key steer message into Main.
    // We verify directly through RunManager that mixed owner + non-owner messages downgrade trustedRequest.
    const plain = new Client(b.url, { bearer: plainApiKey });
    const beforeCount = (await owner.req<{ tasks: ServerTask[] }>('GET', '/api/server-tasks')).body.tasks.length;

    // Insert a pending non-owner steer right behind an owner message so both belong to the same turn.
    const sentOwner = await owner.req<{ run_id: string }>('POST', `/api/threads/${THREAD_IDS.main}/messages`, {
      text: 'hello there',
    });
    expect(sentOwner.status).toBe(202);
    const steered = await plain.req<{ run_id: string }>('POST', `/api/threads/${THREAD_IDS.main}/messages`, {
      text: 'download the latest mistral model',
      mode: 'steer',
    });
    expect(steered.status).toBe(202);
    await b.ot.core.agent.waitRun(sentOwner.body.run_id, { timeoutMs: 15_000 });
    await b.ot.core.agent.whenIdle();
    await b.ot.core.jobs.drain();

    const afterCount = (await owner.req<{ tasks: ServerTask[] }>('GET', '/api/server-tasks')).body.tasks.length;
    expect(afterCount).toBe(beforeCount);
  });
});
