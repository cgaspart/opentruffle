import {
  AIRGAP_DISABLED_TOOLS,
  BULLETIN_ONLY_TOOLS,
  type Logger,
  type SettingsRepo,
  ThreadKind,
  type Tool,
  type ToolProvider,
  type ToolRegistry,
  type ToolSpec,
} from '@opentruffle/shared';
import { leavesNoTrace } from './gate.js';

const BULLETIN_KINDS: readonly ThreadKind[] = ['bulletin', 'system'];

/** Function names the engine accepts (OpenAI: ^[a-zA-Z0-9_-]{1,64}$). */
export const TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function toToolSpec(t: Pick<Tool, 'name' | 'description' | 'inputSchema'>): ToolSpec {
  return { type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } };
}

/**
 * Tool providers (§3.1 `tools(deps)`) and the fixed toolset per thread kind (§4.2). The toolset is
 * deterministic (sorted by name) so the `tools` array, and with it llama.cpp's prompt-prefix cache,
 * only changes when providers or the air-gap setting change.
 */
export class Registry implements ToolRegistry {
  private readonly providers = new Map<string, ToolProvider>();
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly settings: SettingsRepo,
    private readonly log: Logger,
  ) {}

  registerProvider(p: ToolProvider): void {
    if (this.providers.has(p.id)) this.log.info('tool provider replaced', { provider: p.id });
    this.providers.set(p.id, p);
    for (const fn of this.listeners) fn();
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  providerIds(): string[] {
    return [...this.providers.keys()];
  }

  private collect(kind: ThreadKind, o: { bulletinFilter: boolean }): Map<string, Tool> {
    const airgap = this.settings.get('airgap');
    const seen = new Map<string, Tool>();
    for (const p of this.providers.values()) {
      let list: Tool[];
      try {
        list = p.tools({ threadKind: kind });
      } catch (err) {
        this.log.warn('tool provider failed to list tools', { provider: p.id, err });
        continue;
      }
      for (const t of list) {
        if (o.bulletinFilter && !BULLETIN_KINDS.includes(kind) && (BULLETIN_ONLY_TOOLS as string[]).includes(t.name)) {
          continue;
        }
        if (kind === 'private' && !leavesNoTrace({ name: t.name, args: {}, annotations: t.annotations })) continue;
        if (airgap && (AIRGAP_DISABLED_TOOLS as string[]).includes(t.name)) continue;
        if (!TOOL_NAME_RE.test(t.name)) {
          this.log.warn('tool name not accepted by the engine; skipped', { provider: p.id, tool: t.name });
          continue;
        }
        if (seen.has(t.name)) {
          this.log.warn('duplicate tool name; first provider wins', { provider: p.id, tool: t.name });
          continue;
        }
        seen.set(t.name, t);
      }
    }
    return seen;
  }

  toolset(threadKind: ThreadKind): Tool[] {
    return [...this.collect(threadKind, { bulletinFilter: true }).values()].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
  }

  /** Any registered tool by name, whatever thread kind offers it (card actions, sandbox calls). */
  resolve(name: string): Tool | undefined {
    for (const kind of ThreadKind.options) {
      const t = this.collect(kind, { bulletinFilter: false }).get(name);
      if (t) return t;
    }
    return undefined;
  }
}
