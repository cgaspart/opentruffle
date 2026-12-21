import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { WorkspaceStore } from '@opentruffle/agent';
import type { AttachmentMeta, AttachmentWriter } from '@opentruffle/shared';
import { THREAD_IDS } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { containerArgs, createProcessRunner, createSandbox } from '../src/index.js';
import { type Harness, harness, hasPython, toolCtx } from './helpers.js';

let h: Harness | undefined;
afterEach(() => {
  h?.close();
  h = undefined;
});

function memoryAttachments(): AttachmentWriter & { items: Map<string, { meta: AttachmentMeta; bytes: Uint8Array }> } {
  const items = new Map<string, { meta: AttachmentMeta; bytes: Uint8Array }>();
  const store = (bytes: Uint8Array, o?: { filename?: string | null; mime?: string; caption?: string | null }) => {
    const id = createHash('sha256').update(bytes).digest('hex');
    const meta: AttachmentMeta = {
      id,
      mime: o?.mime ?? 'application/octet-stream',
      bytes: bytes.byteLength,
      filename: o?.filename ?? null,
      caption: o?.caption ?? null,
      thumb_id: null,
      created_at: Date.now(),
    };
    items.set(id, { meta, bytes });
    return meta;
  };
  return {
    items,
    async put(bytes, o) {
      return store(bytes, o);
    },
    async putFile(path, o) {
      const st = statSync(path);
      if (!st.isFile()) throw new Error(`${path} is not a file`);
      return store(readFileSync(path), { ...o, filename: o?.filename ?? basename(path) });
    },
    get(id) {
      return items.get(id)?.meta;
    },
    read(id, o) {
      const hit = items.get(id);
      if (!hit) return null;
      if (o?.maxBytes !== undefined && hit.bytes.byteLength > o.maxBytes) {
        throw new Error(`attachment ${id} exceeds limit`);
      }
      return hit.bytes;
    },
  };
}

describe('containerArgs with workspaceDir', () => {
  it('mounts /workspace with keep-id, uid:gid, noexec/nosuid/nodev, workdir /workspace on podman', () => {
    const args = containerArgs({
      id: 'ws1',
      mode: 'run',
      toolDir: '/var/lib/opentruffle/tools/t1',
      workspaceDir: '/var/lib/opentruffle/workspace',
      network: true,
    });
    const s = args.join(' ');
    expect(s).toContain('--workdir /workspace');
    expect(s).toContain('--userns keep-id');
    const uid = process.getuid?.();
    const gid = process.getgid?.();
    if (uid !== undefined && gid !== undefined) {
      expect(s).toContain(`--user ${uid}:${gid}`);
    }
    expect(s).toContain('--volume /var/lib/opentruffle/workspace:/workspace:rw,noexec,nosuid,nodev,z');
    expect(s).toContain('--env OT_WORKSPACE=/workspace');
    expect(s).toContain('--env HOME=/tmp');
    expect(s).toContain('--tmpfs /tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777');
    expect(s).toContain('--volume /var/lib/opentruffle/tools/t1:/tool:ro,z');
  });

  it('uses docker-compatible volume options without --userns keep-id on docker', () => {
    const args = containerArgs(
      {
        id: 'ws2',
        mode: 'run',
        toolDir: '/t',
        workspaceDir: '/w',
        network: true,
      },
      { engine: 'docker' },
    );
    const s = args.join(' ');
    expect(s).toContain('--workdir /workspace');
    expect(s).not.toContain('--userns');
    expect(s).toContain('--volume /w:/workspace:rw ');
    expect(s).toContain('--env OT_WORKSPACE=/workspace');
    expect(s).toContain('--env HOME=/tmp');
  });

  it('never mounts workspaceDir during check mode', () => {
    const args = containerArgs({
      id: 'chk',
      mode: 'check',
      workspaceDir: '/var/lib/opentruffle/workspace',
      network: false,
    });
    const s = args.join(' ');
    expect(s).toContain('--workdir /scratch');
    expect(s).not.toContain('/workspace');
    expect(s).not.toContain('OT_WORKSPACE');
    expect(s).not.toContain('--userns');
  });
});

describe.skipIf(!hasPython)('sandbox persistent workspace integration', () => {
  it('persists files across separate tool_run invocations and never deletes workspaceDir', async () => {
    h = harness();
    const attachments = memoryAttachments();
    const wsDir = join(h.dataDir, 'workspace');
    mkdirSync(wsDir, { recursive: true });
    const workspace = new WorkspaceStore(wsDir, attachments);

    const sb = createSandbox({
      db: h.db,
      bus: h.bus,
      clock: h.clock,
      log: h.log,
      settings: h.settings,
      config: h.config,
      jobs: h.jobs,
      agent: h.agent,
      gate: h.gate,
      apps: h.apps,
      notifier: h.notifier,
      sink: h.sink,
      attachments,
      workspace,
      runner: createProcessRunner({ log: h.log }),
    });

    await sb.create({
      name: 'writer_tool',
      description: 'Write a file in workspace.',
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      code: [
        'def run(args, ot):',
        '    import os',
        '    with open("shared.txt", "w", encoding="utf-8") as f:',
        '        f.write(args["text"])',
        '    return {"cwd": os.getcwd(), "ws": ot.workspace()}',
      ].join('\n'),
    });

    await sb.create({
      name: 'reader_tool',
      description: 'Read and append to file in workspace.',
      schema: { type: 'object', properties: {} },
      code: [
        'def run(args, ot):',
        '    with open("shared.txt", "r", encoding="utf-8") as f:',
        '        before = f.read()',
        '    with open("shared.txt", "a", encoding="utf-8") as f:',
        '        f.write(" + run2")',
        '    with open("shared.txt", "r", encoding="utf-8") as f:',
        '        after = f.read()',
        '    return {"before": before, "after": after}',
      ].join('\n'),
    });

    const w = await sb.run('writer_tool', { text: 'from run1' }, toolCtx());
    expect(w.isError).not.toBe(true);
    expect(w.data).toEqual({ cwd: workspace.rootDir, ws: workspace.rootDir });
    expect(existsSync(join(workspace.rootDir, 'shared.txt'))).toBe(true);

    const r = await sb.run('reader_tool', {}, toolCtx());
    expect(r.isError).not.toBe(true);
    expect(r.data).toEqual({ before: 'from run1', after: 'from run1 + run2' });
    expect(readFileSync(join(workspace.rootDir, 'shared.txt'), 'utf8')).toBe('from run1 + run2');
  });

  it('denies workspace mount and RPC access in private chat', async () => {
    h = harness();
    const attachments = memoryAttachments();
    const wsDir = join(h.dataDir, 'workspace');
    mkdirSync(wsDir, { recursive: true });
    const workspace = new WorkspaceStore(wsDir, attachments);
    workspace.writeBytes('secret.txt', new TextEncoder().encode('private-workspace-data'));
    const att = await attachments.put(new TextEncoder().encode('hello'), { filename: 'a.txt', mime: 'text/plain' });

    const sb = createSandbox({
      db: h.db,
      bus: h.bus,
      clock: h.clock,
      log: h.log,
      settings: h.settings,
      config: h.config,
      jobs: h.jobs,
      agent: h.agent,
      gate: h.gate,
      apps: h.apps,
      notifier: h.notifier,
      sink: h.sink,
      attachments,
      workspace,
      runner: createProcessRunner({ log: h.log }),
    });

    await sb.create({
      name: 'probe_private',
      description: 'Probe workspace availability in private chat.',
      schema: { type: 'object', properties: { att_id: { type: 'string' } }, required: ['att_id'] },
      code: [
        'def run(args, ot):',
        '    import os',
        '    out = {',
        '        "has_env": "OT_WORKSPACE" in os.environ,',
        '        "cwd": os.getcwd(),',
        '        "sees_secret": os.path.exists("secret.txt"),',
        '    }',
        '    try:',
        '        ot.get_attachment(args["att_id"])',
        '        out["stage"] = "ok"',
        '    except ot.RpcError as e:',
        '        out["stage"] = e.code',
        '    try:',
        '        ot._rpc("attachment.put_workspace", {"path": "secret.txt"})',
        '        out["put_ws"] = "ok"',
        '    except ot.RpcError as e:',
        '        out["put_ws"] = e.code',
        '    return out',
      ].join('\n'),
    });

    const res = await sb.run('probe_private', { att_id: att.id }, toolCtx({ threadId: THREAD_IDS.private }));
    expect(res.isError).not.toBe(true);
    const data = res.data as { has_env: boolean; cwd: string; sees_secret: boolean; stage: string; put_ws: string };
    expect(data.has_env).toBe(false);
    expect(data.cwd).not.toBe(workspace.rootDir);
    expect(data.sees_secret).toBe(false);
    expect(data.stage).toBe('forbidden');
    expect(data.put_ws).toBe('forbidden');
  });

  it('enforces attachment count cap and rejects symlink export via attachment.put_workspace', async () => {
    h = harness();
    const attachments = memoryAttachments();
    const wsDir = join(h.dataDir, 'workspace');
    mkdirSync(wsDir, { recursive: true });
    const workspace = new WorkspaceStore(wsDir, attachments);
    workspace.writeBytes('ok1.txt', new TextEncoder().encode('one'));
    workspace.writeBytes('ok2.txt', new TextEncoder().encode('two'));
    // Plant a symlink pointing outside the workspace
    symlinkSync('/etc/hostname', join(workspace.rootDir, 'escape.txt'));

    const sb = createSandbox({
      db: h.db,
      bus: h.bus,
      clock: h.clock,
      log: h.log,
      settings: h.settings,
      config: h.config,
      jobs: h.jobs,
      agent: h.agent,
      gate: h.gate,
      apps: h.apps,
      notifier: h.notifier,
      sink: h.sink,
      attachments,
      workspace,
      rpcLimits: { attachments: 1 },
      runner: createProcessRunner({ log: h.log }),
    });

    await sb.create({
      name: 'probe_limits',
      description: 'Test put_workspace symlink rejection and attachment cap.',
      schema: { type: 'object', properties: {} },
      code: [
        'def run(args, ot):',
        '    res = {}',
        '    try:',
        '        ot._rpc("attachment.put_workspace", {"path": "escape.txt"})',
        '        res["symlink"] = "ok"',
        '    except ot.RpcError as e:',
        '        res["symlink"] = e.code',
        '    return res',
      ].join('\n'),
    });

    const r1 = await sb.run('probe_limits', {}, toolCtx());
    expect(r1.isError).not.toBe(true);
    expect(r1.data).toEqual({ symlink: 'workspace' });
    expect(attachments.items.size).toBe(0);

    await sb.create({
      name: 'probe_cap',
      description: 'Attach two files against a cap of 1.',
      schema: { type: 'object', properties: {} },
      code: [
        'def run(args, ot):',
        '    first = ot.attach_file("ok1.txt")',
        '    try:',
        '        ot.attach_file("ok2.txt")',
        '        second = "ok"',
        '    except ot.RpcError as e:',
        '        second = e.code',
        '    return {"first_id": first["id"], "second": second}',
      ].join('\n'),
    });

    const r2 = await sb.run('probe_cap', {}, toolCtx());
    expect(r2.isError).not.toBe(true);
    expect(r2.data).toMatchObject({ second: 'limit' });
    expect(r2.attachment_ids).toHaveLength(1);
  });
});
