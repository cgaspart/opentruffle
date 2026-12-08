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
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json(err('invalid_json', 'request body must be JSON'), 400);
    }
    const body = R['PATCH /sandbox/tools/:name'].body.safeParse(raw);
    if (!body.success) return c.json(err('validation_error', 'expected {enabled: boolean}', body.error.issues), 400);
    return c.json({ tool: host.setEnabled(name, body.data.enabled)! });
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
