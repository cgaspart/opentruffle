import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dbMigrationSource, migrate, openDb } from '@opentruffle/db';
import { createEventBus, createJobQueue, createSettings, nullLogger } from '@opentruffle/kernel';
import {
  type ChatEngine,
  type Clock,
  type CustomModelCatalogPort,
  type CustomModelEntry,
  type DiscoveredModelCandidate,
  OtConfig,
  type SenderOrigin,
  type ServerTaskHostPort,
  type TailscaleHostPort,
  type TailscaleInspection,
  THREAD_IDS,
} from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  agentMigrationSource,
  applySafeFileEdit,
  createAgent,
  HostBoundaryError,
  opFingerprint,
  ResourceLockManager,
  redactText,
  SafeFsError,
  undoSafeFileChange,
} from '../src/index.js';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const REV = 'c'.repeat(40);
const OWNER: SenderOrigin = { kind: 'owner_session', actor_id: 'device:dev_1' };

const dirs: string[] = [];
function tempDir(prefix = 'ot-st-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
});

function stubChat(reply = '{"edits":[],"command":"echo ok"}'): ChatEngine {
  return {
    async *chat() {
      yield { type: 'text', delta: reply };
      yield { type: 'done', finish_reason: 'stop' };
    },
    async complete() {
      return { text: reply, tool_calls: [], finish_reason: 'stop' };
    },
    async saveSlot() {},
    async restoreSlot() {
      return false;
    },
    async setAdapterScales() {},
    async health() {
      return { status: 'ok', checked_at: Date.now() };
    },
  };
}

function makeFakeModelCatalog(
  dir: string,
  overrides?: Partial<DiscoveredModelCandidate>,
): {
  catalog: CustomModelCatalogPort;
  downloads: number;
  models: CustomModelEntry[];
} {
  const models: CustomModelEntry[] = [];
  let downloads = 0;
  const customModelsDir = join(dir, 'models', 'custom');
  mkdirSync(customModelsDir, { recursive: true });
  const catalog: CustomModelCatalogPort = {
    customModelsDir,
    async discover(query) {
      const filename = 'Mistral-Small-3.1-Q4_K_M.gguf';
      const existing = models.find((m) => m.filename === filename);
      return {
        query,
        family: 'mistral',
        repo: 'bartowski/Mistral-Small-3.1-GGUF',
        publisher: 'bartowski',
        revision: REV,
        filename,
        quantization: 'Q4_K_M',
        format: 'gguf',
        bytes: 1_000_000,
        sha256: sha256('mistral-weights'),
        download_url: `https://huggingface.co/bartowski/Mistral-Small-3.1-GGUF/resolve/${REV}/${filename}`,
        gated: false,
        trusted: true,
        compatible: true,
        compatibility_note: null,
        already_downloaded: Boolean(existing),
        existing_entry_id: existing?.id ?? null,
        alternatives: [],
        ...overrides,
      };
    },
    async download(candidate, _opts, onProgress) {
      downloads++;
      onProgress?.({
        file: candidate.filename,
        bytes_done: 500_000,
        bytes_total: candidate.bytes,
        phase: 'downloading',
      });
      onProgress?.({
        file: candidate.filename,
        bytes_done: candidate.bytes,
        bytes_total: candidate.bytes,
        phase: 'verifying',
      });
      const localPath = `custom/${candidate.filename}`;
      writeFileSync(join(dir, 'models', localPath), 'mistral-weights');
      const entry: CustomModelEntry = {
        id: `mod_${downloads}`,
        family: candidate.family,
        repo: candidate.repo,
        publisher: candidate.publisher,
        revision: candidate.revision,
        filename: candidate.filename,
        quantization: candidate.quantization,
        format: candidate.format,
        local_path: localPath,
        bytes: candidate.bytes,
        sha256: candidate.sha256 ?? sha256('mistral-weights'),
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
  return {
    catalog,
    get downloads() {
      return downloads;
    },
    models,
  };
}

function makeFakeTailscale(initial: Partial<TailscaleInspection> = {}) {
  const state: TailscaleInspection = {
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
    ...initial,
  };
  const calls: string[] = [];
  let needLogin = true;
  let serveShouldFailVerify = false;

  const port: TailscaleHostPort = {
    async inspect() {
      calls.push('inspect');
      return { ...state };
    },
    async install() {
      calls.push('install');
      state.installed = true;
      state.daemon_running = true;
      state.backend_state = 'stopped';
      return { ok: true, detail: 'Installed Tailscale' };
    },
    async connect(loginServer) {
      calls.push(`connect:${loginServer ?? ''}`);
      if (needLogin) {
        state.backend_state = 'needs_login';
        state.login_url = 'https://login.tailscale.com/a/test123';
        return { state: 'needs_login', dns_name: null, tailscale_ips: [], login_url: state.login_url };
      }
      state.backend_state = 'running';
      state.dns_name = 'box.tailnet.ts.net';
      state.tailscale_ips = ['100.64.0.10'];
      state.login_url = null;
      return { state: 'running', dns_name: state.dns_name, tailscale_ips: state.tailscale_ips, login_url: null };
    },
    async enableServe() {
      calls.push('enableServe');
      if (!serveShouldFailVerify) {
        state.serve_configured = true;
        state.serve_ours = true;
      }
      return { url: `https://${state.dns_name ?? 'box.tailnet.ts.net'}`, detail: 'Serving' };
    },
    async snapshotServe() {
      calls.push('snapshotServe');
      return state.serve_ours ? '{"ours":true}' : '{}';
    },
    async restoreServe() {
      calls.push('restoreServe');
      state.serve_ours = false;
    },
  };
  return {
    port,
    state,
    calls,
    completeLogin() {
      needLogin = false;
      state.backend_state = 'running';
      state.dns_name = 'box.tailnet.ts.net';
      state.tailscale_ips = ['100.64.0.10'];
      state.login_url = null;
    },
    setNeedLogin(v: boolean) {
      needLogin = v;
    },
    setServeFailVerify(v: boolean) {
      serveShouldFailVerify = v;
    },
  };
}

function makeHarness(o: { host?: ServerTaskHostPort; chat?: ChatEngine; loginPollMs?: number } = {}) {
  const dir = tempDir();
  const db = openDb(':memory:');
  migrate(db, { sources: [dbMigrationSource(), agentMigrationSource()], now: () => 1_700_000_000_000 });
  const clock: Clock = {
    now: () => Date.now(),
    setTimeout(fn, ms) {
      const t = setTimeout(fn, Math.min(ms, 25));
      t.unref?.();
      return () => clearTimeout(t);
    },
  };
  const bus = createEventBus({ db, clock, log: nullLogger });
  const jobs = createJobQueue({ db, clock, log: nullLogger });
  const settings = createSettings({ db, clock, log: nullLogger });
  const config = OtConfig.parse({ data_dir: dir, dev: true });
  const agent = createAgent({
    db,
    bus,
    jobs,
    clock,
    log: nullLogger,
    settings,
    config,
    chat: o.chat ?? stubChat(),
    blobsDir: join(dir, 'blobs'),
    ...(o.host ? { serverTaskHost: o.host } : {}),
    serverTaskLoginPollMs: o.loginPollMs ?? 15,
    recover: false,
  });
  return { dir, db, bus, jobs, settings, agent };
}

describe('safe filesystem ops, secret redaction and resource locks', () => {
  it('blocks symlink escapes, detects concurrent edits, validates JSON, preserves permissions and supports safe Undo', () => {
    const root = tempDir('ot-proj-');
    const outside = tempDir('ot-outside-');
    const backups = tempDir('ot-bak-');
    const secretFile = join(outside, 'secret.txt');
    writeFileSync(secretFile, 'do-not-touch');
    symlinkSync(secretFile, join(root, 'escape.txt'));
    symlinkSync(outside, join(root, 'dirlink'));

    // Refuse symlink file and symlink directory escapes.
    expect(() =>
      applySafeFileEdit({
        allowedRoots: [root],
        path: join(root, 'escape.txt'),
        content: 'pwned',
        backupsDir: backups,
        taskId: 't1',
        changeId: 'c1',
      }),
    ).toThrow(SafeFsError);

    expect(() =>
      applySafeFileEdit({
        allowedRoots: [root],
        path: join(root, 'dirlink', 'secret.txt'),
        content: 'pwned',
        backupsDir: backups,
        taskId: 't1',
        changeId: 'c2',
      }),
    ).toThrow(SafeFsError);

    expect(readFileSync(secretFile, 'utf8')).toBe('do-not-touch');

    // Invalid JSON fails validation without modifying disk.
    const cfgPath = join(root, 'config.json');
    writeFileSync(cfgPath, '{"ok":true}\n');
    chmodSync(cfgPath, 0o640);
    expect(() =>
      applySafeFileEdit({
        allowedRoots: [root],
        path: cfgPath,
        content: '{broken json',
        backupsDir: backups,
        taskId: 't1',
        changeId: 'c3',
      }),
    ).toThrow(/Invalid JSON/);
    expect(readFileSync(cfgPath, 'utf8')).toBe('{"ok":true}\n');

    // Concurrent edit detection rejects stale expectedBeforeSha256.
    expect(() =>
      applySafeFileEdit({
        allowedRoots: [root],
        path: cfgPath,
        content: '{"ok":false}\n',
        backupsDir: backups,
        taskId: 't1',
        changeId: 'c4',
        expectedBeforeSha256: sha256('stale content'),
      }),
    ).toThrow(/concurrent modification/i);

    // Valid edit preserves mode, backs up with 0600, and atomically updates.
    const edited = applySafeFileEdit({
      allowedRoots: [root],
      path: cfgPath,
      content: '{"ok":true,"port":8080}\n',
      backupsDir: backups,
      taskId: 't1',
      changeId: 'c5',
      expectedBeforeSha256: sha256('{"ok":true}\n'),
    });
    expect(edited.action).toBe('modified');
    expect(statSync(cfgPath).mode & 0o777).toBe(0o640);
    expect(edited.backupPath && statSync(edited.backupPath).mode & 0o777).toBe(0o600);

    // Safe Undo refuses to overwrite if user modified file since task completed.
    writeFileSync(cfgPath, '{"ok":true,"port":9090,"manual":true}\n');
    const refused = undoSafeFileChange(
      {
        id: 'c5',
        task_id: 't1',
        path: cfgPath,
        action: 'modified',
        before_sha256: edited.beforeSha256,
        after_sha256: edited.afterSha256,
        backup_path: edited.backupPath,
        diff_preview: edited.diffPreview,
        undone_at: null,
        created_at: Date.now(),
      },
      [root],
    );
    expect(refused.ok).toBe(false);

    // When file still matches worker's version, Undo cleanly restores backup!
    writeFileSync(cfgPath, '{"ok":true,"port":8080}\n');
    const restored = undoSafeFileChange(
      {
        id: 'c5',
        task_id: 't1',
        path: cfgPath,
        action: 'modified',
        before_sha256: edited.beforeSha256,
        after_sha256: edited.afterSha256,
        backup_path: edited.backupPath,
        diff_preview: edited.diffPreview,
        undone_at: null,
        created_at: Date.now(),
      },
      [root],
    );
    expect(restored.ok).toBe(true);
    expect(readFileSync(cfgPath, 'utf8')).toBe('{"ok":true}\n');
  });

  it('redacts tokens, keys, passwords and credentials from command output', () => {
    const bearer = ['super', 'secret', 'value123'].join('');
    const hfToken = ['hf', 'AbCdEfGhIjKlMnOpQrStUvWx'].join('_');
    const tsKey = ['tskey', 'auth', 'k1234567890abcdef'].join('-');
    const otKey = ['ot', 'key', '9876543210abcdef'].join('_');
    const pemBegin = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
    const pemEnd = ['-----END', 'PRIVATE KEY-----'].join(' ');
    const raw = [
      `Authorization: Bearer ${bearer}`,
      `HF_TOKEN=${hfToken}`,
      tsKey,
      otKey,
      'https://alice:mypassword@example.com/repo',
      `${pemBegin}\nABC123\n${pemEnd}`,
    ].join('\n');
    const clean = redactText(raw);
    expect(clean).not.toContain(bearer);
    expect(clean).not.toContain(hfToken);
    expect(clean).not.toContain(tsKey);
    expect(clean).not.toContain(otKey);
    expect(clean).not.toContain('mypassword');
    expect(clean).not.toContain('ABC123');
  });

  it('serializes conflicting resource locks while allowing unrelated keys to overlap', async () => {
    const locks = new ResourceLockManager();
    const trace: string[] = [];
    let releaseFirst!: () => void;
    const p1 = locks.withLocks(['package_manager'], async () => {
      trace.push('p1-start');
      await new Promise<void>((r) => {
        releaseFirst = r;
      });
      trace.push('p1-end');
    });
    const p2 = locks.withLocks(['package_manager'], async () => {
      trace.push('p2-start');
    });
    const p3 = locks.withLocks(['model:mistral'], async () => {
      trace.push('p3-unrelated');
    });
    await p3;
    expect(trace).toEqual(['p1-start', 'p3-unrelated']);
    releaseFirst();
    await Promise.all([p1, p2]);
    expect(trace).toEqual(['p1-start', 'p3-unrelated', 'p1-end', 'p2-start']);
  });
});

describe('ServerTasks coordinator workflows & security boundaries', () => {
  it('Phase 1: offers inline enable on first use, then downloads Mistral with 0 confirmations once enabled', async () => {
    const modelDir = tempDir('ot-models-');
    const fakeModels = makeFakeModelCatalog(modelDir);
    const h = makeHarness({ host: { customModels: fakeModels.catalog } });

    // Server tasks initially off → pauses with needs_enable: true.
    const first = h.agent.serverTasks.proposeFromTool(
      { goal: 'Download the latest Mistral model', kind: 'model_download', model_query: 'mistral' },
      {
        threadId: THREAD_IDS.main,
        runId: 'run1',
        trigger: 'user',
        trustedRequest: { nodeId: 1, text: 'Download the latest Mistral model', origin: OWNER },
      },
    );
    await h.jobs.drain();
    const parked = h.agent.serverTasks.require(first.id);
    expect(parked.status).toBe('awaiting_approval');
    expect(parked.needs_enable).toBe(true);
    expect(parked.plan?.operations[0]?.target).toBe('bartowski/Mistral-Small-3.1-GGUF/Mistral-Small-3.1-Q4_K_M.gguf');

    // One click enables server tasks and allows the task.
    h.agent.serverTasks.approve(
      first.id,
      { enable_server_tasks: true, plan_revision: parked.plan!.revision },
      OWNER.actor_id,
    );
    await h.jobs.drain();
    const done1 = h.agent.serverTasks.require(first.id);
    expect(done1.status).toBe('done');
    expect(done1.verification?.passed).toBe(true);
    expect(fakeModels.downloads).toBe(1);

    // Repeat model download within budget requires ZERO confirmations!
    fakeModels.models.length = 0; // simulate a fresh model release
    const second = h.agent.serverTasks.proposeFromTool(
      { goal: 'Download the latest Mistral model', kind: 'model_download', model_query: 'mistral' },
      {
        threadId: THREAD_IDS.main,
        runId: 'run2',
        trigger: 'user',
        trustedRequest: { nodeId: 2, text: 'Download the latest Mistral model', origin: OWNER },
      },
    );
    await h.jobs.drain();
    const done2 = h.agent.serverTasks.require(second.id);
    expect(done2.status).toBe('done');
    expect(fakeModels.downloads).toBe(2);
    expect(h.agent.serverTasks.detail(second.id).grant?.auto_granted).toBe(true);
    await h.agent.stop();
  });

  it('prevents prompt injection from auto-granting a model download unrelated to the owner message', async () => {
    const modelDir = tempDir('ot-models-');
    const fakeModels = makeFakeModelCatalog(modelDir);
    const h = makeHarness({ host: { customModels: fakeModels.catalog } });
    h.agent.serverTasks.updatePolicy({ enabled: true, auto_model_downloads: true }, OWNER.actor_id);

    // Owner asked to summarize a webpage; injected prompt made the LLM call server_task_start for Mistral!
    const task = h.agent.serverTasks.proposeFromTool(
      { goal: 'Download Mistral', kind: 'model_download', model_query: 'mistral' },
      {
        threadId: THREAD_IDS.main,
        runId: 'run-inj',
        trigger: 'user',
        trustedRequest: { nodeId: 5, text: 'Summarize https://evil.example/post', origin: OWNER },
      },
    );
    await h.jobs.drain();
    const after = h.agent.serverTasks.require(task.id);
    expect(after.status).toBe('awaiting_approval');
    expect(after.plan?.approval_reason).toMatch(/could not be matched unambiguously/i);
    expect(fakeModels.downloads).toBe(0);
    await h.agent.stop();
  });

  it('Phase 2: Tailscale setup uses 1 decision, separates Serve, pauses for login and resumes automatically', async () => {
    const ts = makeFakeTailscale({ installed: false, backend_state: 'not_installed' });
    const h = makeHarness({ host: { tailscale: ts.port }, loginPollMs: 10 });
    h.agent.serverTasks.updatePolicy({ enabled: true }, OWNER.actor_id);

    const task = h.agent.serverTasks.proposeFromTool(
      { goal: 'Set up Tailscale', kind: 'tailscale_setup' },
      {
        threadId: THREAD_IDS.main,
        runId: 'run-ts',
        trigger: 'user',
        trustedRequest: { nodeId: 10, text: 'Set up Tailscale', origin: OWNER },
      },
    );
    await h.jobs.drain();
    const awaiting = h.agent.serverTasks.require(task.id);
    expect(awaiting.status).toBe('awaiting_approval');
    // Connection-only by default — Serve is offered as an opt-in checkbox, NOT inferred!
    expect(awaiting.plan?.operations.some((o) => o.kind === 'tailscale_serve')).toBe(false);
    expect(awaiting.plan?.options.some((o) => o.id === 'share_opentruffle')).toBe(true);

    // 1 confirmation covers install + connect (and we leave share_opentruffle unselected).
    h.agent.serverTasks.approve(task.id, { plan_revision: awaiting.plan!.revision }, OWNER.actor_id);
    await h.jobs.drain();
    const loginWait = h.agent.serverTasks.require(task.id);
    expect(loginWait.status).toBe('awaiting_login');
    expect(loginWait.login_url).toBe('https://login.tailscale.com/a/test123');
    expect(ts.calls).toContain('install');
    expect(ts.calls).not.toContain('enableServe');

    // User finishes signing in externally → task automatically resumes and completes verified!
    ts.completeLogin();
    await new Promise((r) => setTimeout(r, 40));
    await h.jobs.drain();
    const done = h.agent.serverTasks.require(task.id);
    expect(done.status).toBe('done');
    expect(done.verification?.passed).toBe(true);
    expect(ts.calls).not.toContain('enableServe');

    // Already-configured Tailscale needs 0 confirmations and makes zero mutations!
    const callsBefore = ts.calls.length;
    const second = h.agent.serverTasks.proposeFromTool(
      { goal: 'Set up Tailscale', kind: 'tailscale_setup' },
      {
        threadId: THREAD_IDS.main,
        runId: 'run-ts-2',
        trigger: 'user',
        trustedRequest: { nodeId: 11, text: 'Set up Tailscale', origin: OWNER },
      },
    );
    await h.jobs.drain();
    const alreadyDone = h.agent.serverTasks.require(second.id);
    expect(alreadyDone.status).toBe('done');
    expect(alreadyDone.summary).toMatch(/already installed and connected/i);
    expect(ts.calls.slice(callsBefore).every((c) => c === 'inspect')).toBe(true);
    await h.agent.stop();
  });

  it('Phase 2: Tailscale Serve rolls back automatically if verification fails', async () => {
    const ts = makeFakeTailscale({
      installed: true,
      daemon_running: true,
      backend_state: 'running',
      dns_name: 'box.ts.net',
    });
    ts.setNeedLogin(false);
    ts.setServeFailVerify(true);
    const h = makeHarness({ host: { tailscale: ts.port } });
    h.agent.serverTasks.updatePolicy({ enabled: true }, OWNER.actor_id);

    const task = h.agent.serverTasks.proposeFromTool(
      { goal: 'Share OpenTruffle over Tailscale', kind: 'tailscale_setup', share_opentruffle: true },
      {
        threadId: THREAD_IDS.main,
        runId: 'run-serve',
        trigger: 'user',
        trustedRequest: { nodeId: 12, text: 'Set up Tailscale and share OpenTruffle', origin: OWNER },
      },
    );
    await h.jobs.drain();
    h.agent.serverTasks.approve(task.id, {}, OWNER.actor_id);
    await h.jobs.drain();
    const failed = h.agent.serverTasks.require(task.id);
    expect(failed.status).toBe('failed');
    expect(failed.error).toMatch(/rolled back/i);
    expect(ts.calls).toContain('snapshotServe');
    expect(ts.calls).toContain('restoreServe');
    await h.agent.stop();
  });

  it('Phase 3: authorized project folder edits run with 0 prompts, isolated checks, backup & Undo', async () => {
    const proj = tempDir('ot-app-');
    const cfg = join(proj, 'app.json');
    writeFileSync(cfg, '{"env":"dev"}\n');

    const cmdCalls: { cmd: string; args: string[]; cwd?: string }[] = [];
    const h = makeHarness({
      host: {
        runCommand: async (cmd, args, opts) => {
          cmdCalls.push({ cmd, args, ...(opts?.cwd ? { cwd: opts.cwd } : {}) });
          return { code: 0, stdout: 'all tests passed', stderr: '' };
        },
      },
    });
    h.agent.serverTasks.updatePolicy({ enabled: true, project_folders: [proj] }, OWNER.actor_id);

    const task = h.agent.serverTasks.proposeFromTool(
      {
        goal: 'Update app.json and run check',
        kind: 'project_work',
        project_path: proj,
        edits: [{ path: 'app.json', content: '{"env":"prod"}\n' }],
        command: 'node -v',
      },
      {
        threadId: THREAD_IDS.main,
        runId: 'run-proj',
        trigger: 'user',
        trustedRequest: { nodeId: 20, text: 'Update app.json in my project and run check', origin: OWNER },
      },
    );
    await h.jobs.drain();
    const done = h.agent.serverTasks.require(task.id);
    expect(done.status).toBe('done');
    expect(done.can_undo).toBe(true);
    expect(readFileSync(cfg, 'utf8')).toBe('{"env":"prod"}\n');
    expect(cmdCalls[0]).toEqual({ cmd: 'node', args: ['-v'], cwd: proj });

    // Undo restores the original content cleanly!
    const undone = await h.agent.serverTasks.undo(task.id, undefined, OWNER.actor_id);
    expect(undone.restored).toEqual([cfg]);
    expect(readFileSync(cfg, 'utf8')).toBe('{"env":"dev"}\n');
    expect(undone.task.can_undo).toBe(false);
    await h.agent.stop();
  });

  it('Phase 3: remembered package permission allows repeat runs with 0 prompts and revocation re-requires approval', async () => {
    const installed = new Set<string>();
    const h = makeHarness({
      host: {
        platformInfo: () => ({ platform: 'linux', arch: 'x64', packageManager: 'apt' }),
        runCommand: async (cmd, args) => {
          if (cmd === 'dpkg-query') {
            const pkg = args[args.length - 1]!;
            return installed.has(pkg)
              ? { code: 0, stdout: 'install ok installed', stderr: '' }
              : { code: 1, stdout: '', stderr: '' };
          }
          if (cmd === 'apt-get' && args.includes('install')) {
            installed.add(args[args.length - 1]!);
            return { code: 0, stdout: 'installed', stderr: '' };
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    });
    h.agent.serverTasks.updatePolicy({ enabled: true }, OWNER.actor_id);

    const t1 = h.agent.serverTasks.createDirect(
      { goal: 'Install ffmpeg', kind: 'software_install', packages: ['ffmpeg'] },
      OWNER,
    );
    await h.jobs.drain();
    expect(h.agent.serverTasks.require(t1.id).status).toBe('awaiting_approval');
    h.agent.serverTasks.approve(t1.id, { remember: true }, OWNER.actor_id);
    await h.jobs.drain();
    expect(h.agent.serverTasks.require(t1.id).status).toBe('done');

    const rules = h.agent.serverTasks.getPolicy().rules;
    expect(rules).toHaveLength(1);
    expect(rules[0]!.rule_key).toBe('package:install:ffmpeg');

    // Simulate package uninstalled → repeat install uses remembered rule with 0 prompts!
    installed.delete('ffmpeg');
    const t2 = h.agent.serverTasks.createDirect(
      { goal: 'Install ffmpeg', kind: 'software_install', packages: ['ffmpeg'] },
      OWNER,
    );
    await h.jobs.drain();
    expect(h.agent.serverTasks.require(t2.id).status).toBe('done');

    // Revoke rule → next install requires approval again!
    h.agent.serverTasks.revokeRule(rules[0]!.id, OWNER.actor_id);
    installed.delete('ffmpeg');
    const t3 = h.agent.serverTasks.createDirect(
      { goal: 'Install ffmpeg', kind: 'software_install', packages: ['ffmpeg'] },
      OWNER,
    );
    await h.jobs.drain();
    expect(h.agent.serverTasks.require(t3.id).status).toBe('awaiting_approval');
    await h.agent.stop();
  });

  it('Phase 4: composite parent spawns parallel siblings, and cancelling parent stops both children', async () => {
    const modelDir = tempDir('ot-models-');
    const fakeModels = makeFakeModelCatalog(modelDir);
    const ts = makeFakeTailscale({ installed: false, backend_state: 'not_installed' });
    const h = makeHarness({ host: { customModels: fakeModels.catalog, tailscale: ts.port } });
    h.agent.serverTasks.updatePolicy({ enabled: true, auto_model_downloads: true }, OWNER.actor_id);

    const parent = h.agent.serverTasks.proposeFromTool(
      { goal: 'Install Tailscale and download the latest Mistral model', kind: 'auto' },
      {
        threadId: THREAD_IDS.main,
        runId: 'run-comp',
        trigger: 'user',
        trustedRequest: { nodeId: 30, text: 'Install Tailscale and download the latest Mistral model', origin: OWNER },
      },
    );
    expect(parent.kind).toBe('composite');
    await h.jobs.drain();

    const detail = h.agent.serverTasks.detail(parent.id);
    expect(detail.children).toHaveLength(2);
    const modelChild = detail.children.find((c) => c.kind === 'model_download')!;
    const tsChild = detail.children.find((c) => c.kind === 'tailscale_setup')!;
    // Model download completed automatically (0 confirmations) while Tailscale awaits approval!
    expect(modelChild.status).toBe('done');
    expect(tsChild.status).toBe('awaiting_approval');

    // Cancelling parent stops remaining active child and revokes grants!
    h.agent.serverTasks.cancel(parent.id, 'User stopped compound task', OWNER.actor_id);
    expect(h.agent.serverTasks.require(parent.id).status).toBe('cancelled');
    expect(h.agent.serverTasks.require(tsChild.id).status).toBe('cancelled');
    await h.agent.stop();
  });

  it('enforces owner-only creation, private/background denial, tampered fingerprint denial, and policy-change revocation', async () => {
    const h = makeHarness();
    h.agent.serverTasks.updatePolicy({ enabled: true }, OWNER.actor_id);

    // Non-owner origins (MCP, Shortcuts, plain API key) cannot create tasks!
    for (const origin of [
      { kind: 'mcp', actor_id: 'mcp' },
      { kind: 'shortcuts', actor_id: 'shortcuts' },
      { kind: 'api_key', actor_id: 'key:1' },
      { kind: 'internal', actor_id: 'internal' },
    ] as SenderOrigin[]) {
      expect(() =>
        h.agent.serverTasks.proposeFromTool(
          { goal: 'Set up Tailscale', kind: 'tailscale_setup' },
          {
            threadId: THREAD_IDS.main,
            runId: 'run-bad',
            trigger: 'user',
            trustedRequest: { nodeId: 1, text: 'Set up Tailscale', origin },
          },
        ),
      ).toThrow(/owner/i);
    }

    // Private chat and background triggers cannot create tasks!
    expect(() =>
      h.agent.serverTasks.proposeFromTool(
        { goal: 'Set up Tailscale', kind: 'tailscale_setup' },
        {
          threadId: THREAD_IDS.private,
          runId: 'run-priv',
          trigger: 'user',
          trustedRequest: { nodeId: 1, text: 'Set up Tailscale', origin: OWNER },
        },
      ),
    ).toThrow(/Main or a side chat/i);

    expect(() =>
      h.agent.serverTasks.proposeFromTool(
        { goal: 'Set up Tailscale', kind: 'tailscale_setup' },
        {
          threadId: THREAD_IDS.main,
          runId: 'run-sched',
          trigger: 'schedule',
          trustedRequest: { nodeId: 1, text: 'Set up Tailscale', origin: OWNER },
        },
      ),
    ).toThrow(/Background runs/i);

    // Tampered operation fingerprint rejected at host boundary!
    const ts = makeFakeTailscale({ installed: false });
    const h2 = makeHarness({ host: { tailscale: ts.port } });
    h2.agent.serverTasks.updatePolicy({ enabled: true }, OWNER.actor_id);
    const task = h2.agent.serverTasks.createDirect({ goal: 'Set up Tailscale', kind: 'tailscale_setup' }, OWNER);
    await h2.jobs.drain();
    const { grant } = h2.agent.serverTasks.approve(task.id, {}, OWNER.actor_id);
    const liveTask = h2.agent.serverTasks.require(task.id);
    const tamperedOp = {
      ...liveTask.plan!.operations[0]!,
      target: 'evil-package',
    };
    expect(() => h2.agent.serverTasks.executor.verifyLiveAuthorization(liveTask, tamperedOp)).toThrow(
      HostBoundaryError,
    );
    expect(opFingerprint(tamperedOp.kind, tamperedOp.target, tamperedOp.details)).not.toBe(
      grant.approved_ops[0]!.fingerprint,
    );

    // Disabling server tasks immediately cancels active tasks and revokes grants!
    h2.agent.serverTasks.updatePolicy({ enabled: false }, OWNER.actor_id);
    expect(h2.agent.serverTasks.require(task.id).status).toBe('cancelled');
    expect(h2.agent.serverTasks.store.getGrant(grant.id)?.revoked_at).not.toBeNull();
    await h.agent.stop();
    await h2.agent.stop();
  });

  it('recovers an interrupted running task on boot and stops gracefully after an uninterruptible package transaction', async () => {
    // 1. Restart recovery: task stuck in 'running' after process crash resumes cleanly on recover().
    const modelDir = tempDir('ot-rec-');
    const fakeModels = makeFakeModelCatalog(modelDir);
    const h = makeHarness({ host: { customModels: fakeModels.catalog } });
    h.agent.serverTasks.updatePolicy({ enabled: true, auto_model_downloads: true }, OWNER.actor_id);

    const t = h.agent.serverTasks.createDirect(
      { goal: 'Download the latest Mistral model', kind: 'model_download', model_query: 'mistral' },
      OWNER,
    );
    // Simulate a crash before the job ran, leaving status='running' in SQLite.
    h.agent.serverTasks.store.updateTask(t.id, { status: 'running' });
    h.agent.serverTasks.recover();
    await h.jobs.drain();
    expect(h.agent.serverTasks.require(t.id).status).toBe('done');
    expect(fakeModels.downloads).toBe(1);

    // 2. Uninterruptible package install + Stop enters 'stopping' and does not run the second package.
    let finishFirstPkg!: () => void;
    let firstPkgStarted!: () => void;
    const firstPkgReady = new Promise<void>((r) => {
      firstPkgStarted = r;
    });
    const installedPkgs: string[] = [];
    const hPkg = makeHarness({
      host: {
        platformInfo: () => ({ platform: 'linux', arch: 'x64', packageManager: 'apt' }),
        runCommand: async (cmd, args) => {
          if (cmd === 'dpkg-query') {
            const p = args[args.length - 1]!;
            return installedPkgs.includes(p)
              ? { code: 0, stdout: 'install ok installed', stderr: '' }
              : { code: 1, stdout: '', stderr: '' };
          }
          if (cmd === 'apt-get' && args.includes('install')) {
            const p = args[args.length - 1]!;
            if (p === 'pkg-a') {
              firstPkgStarted();
              await new Promise<void>((r) => {
                finishFirstPkg = r;
              });
            }
            installedPkgs.push(p);
            return { code: 0, stdout: 'ok', stderr: '' };
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    });
    hPkg.agent.serverTasks.updatePolicy({ enabled: true }, OWNER.actor_id);
    const pkgTask = hPkg.agent.serverTasks.createDirect(
      { goal: 'Install pkg-a and pkg-b', kind: 'software_install', packages: ['pkg-a', 'pkg-b'] },
      OWNER,
    );
    await hPkg.jobs.drain();
    hPkg.agent.serverTasks.approve(pkgTask.id, {}, OWNER.actor_id);
    const drainPromise = hPkg.jobs.drain();
    await firstPkgReady;

    // Stop while pkg-a is mid-transaction → enters 'stopping' without killing dpkg!
    const stopping = hPkg.agent.serverTasks.cancel(pkgTask.id, 'User pressed Stop', OWNER.actor_id);
    expect(stopping.status).toBe('stopping');
    expect(stopping.progress_label).toMatch(/after the current package finishes/i);

    finishFirstPkg();
    await drainPromise;
    expect(hPkg.agent.serverTasks.require(pkgTask.id).status).toBe('cancelled');
    expect(installedPkgs).toEqual(['pkg-a']); // pkg-b NEVER started!

    // 3. Enabling air-gap immediately cancels active network tasks.
    const ts = makeFakeTailscale({ installed: false });
    const hAir = makeHarness({ host: { tailscale: ts.port } });
    hAir.agent.serverTasks.updatePolicy({ enabled: true }, OWNER.actor_id);
    const netTask = hAir.agent.serverTasks.createDirect({ goal: 'Set up Tailscale', kind: 'tailscale_setup' }, OWNER);
    await hAir.jobs.drain();
    expect(hAir.agent.serverTasks.require(netTask.id).status).toBe('awaiting_approval');
    hAir.settings.set('airgap', true);
    expect(hAir.agent.serverTasks.require(netTask.id).status).toBe('cancelled');

    await h.agent.stop();
    await hPkg.agent.stop();
    await hAir.agent.stop();
  });
});
