import { type ApiError, routes, type SkillInfo, type UserTool } from '@opentruffle/shared';
import { Hono } from 'hono';
import type { SkillLibrary } from './skills.js';
import { TOOL_NAME_RE, type UserToolStore } from './store.js';

// ---------------------------------------------------------------------------
// Management routes for self-authored tools (Settings → Tools) and skills: the `/sandbox/*`
// entries of the shared route table (owner sandbox).
// ---------------------------------------------------------------------------

export interface SandboxHttpHost {
  store: UserToolStore;
  skills: SkillLibrary;
  list(): UserTool[];
  setEnabled(name: string, enabled: boolean): UserTool | undefined;
  remove(name: string): boolean;
}

const err = (code: string, message: string, details?: unknown): ApiError => ({
  error: { code, message, ...(details !== undefined ? { details } : {}) },
});

const R = routes;

const MAX_PATCH_BODY_BYTES = 16 * 1024;

async function readBoundedJson(
  req: Request,
  maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false; status: 400 | 413; code: string; message: string }> {
  const len = req.headers.get('content-length');
  if (len && Number(len) > maxBytes) {
    return { ok: false, status: 413, code: 'payload_too_large', message: 'request body too large' };
  }
  if (!req.body) return { ok: false, status: 400, code: 'invalid_json', message: 'request body must be JSON' };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 413, code: 'payload_too_large', message: 'request body too large' };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks, total).toString('utf8')) };
  } catch {
    return { ok: false, status: 400, code: 'invalid_json', message: 'request body must be JSON' };
  }
}

export function createSandboxHttp(host: SandboxHttpHost): Hono {
  const app = new Hono();
  const named = (name: string) => (TOOL_NAME_RE.test(name) ? host.store.get(name) : undefined);

  app.get(R['GET /sandbox/tools'].path, (c) => c.json({ tools: host.list() }));

  app.get(R['GET /sandbox/tools/:name'].path, (c) => {
    const tool = named(c.req.param('name'));
    if (!tool) return c.json(err('not_found', 'no such tool'), 404);
    return c.json({ tool, code: host.store.code(tool.name) ?? '' });
  });

  app.patch(R['PATCH /sandbox/tools/:name'].path, async (c) => {
    const name = c.req.param('name');
    if (!named(name)) return c.json(err('not_found', 'no such tool'), 404);
    const parsed = await readBoundedJson(c.req.raw, MAX_PATCH_BODY_BYTES);
    if (!parsed.ok) return c.json(err(parsed.code, parsed.message), parsed.status);
    const body = R['PATCH /sandbox/tools/:name'].body.safeParse(parsed.value);
    if (!body.success) return c.json(err('validation_error', 'expected {enabled: boolean}', body.error.issues), 400);
    const updated = host.setEnabled(name, body.data.enabled);
    if (!updated) return c.json(err('not_found', 'no such tool'), 404);
    return c.json({ tool: updated });
  });

  app.delete(R['DELETE /sandbox/tools/:name'].path, (c) => {
    const name = c.req.param('name');
    if (!named(name) || !host.remove(name)) return c.json(err('not_found', 'no such tool'), 404);
    return c.json({ ok: true as const });
  });

  app.get(R['GET /sandbox/skills'].path, (c) =>
    c.json({
      skills: host.skills.list().map(
        (s): SkillInfo => ({
          name: s.name,
          description: s.description,
          source: s.source,
          app_id: s.app_id,
        }),
      ),
    }),
  );

  return app;
}
