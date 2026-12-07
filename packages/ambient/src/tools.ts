import {
  type AmbientSetArgs,
  type AmbientStatus,
  BUILTIN_TOOL_ARGS,
  type Clock,
  type Tool,
  type ToolProvider,
} from '@opentruffle/shared';
import { z } from 'zod';
import { THEME_NAMES } from './states.js';

/** What the tool needs from the ambient module. */
export interface AmbientControl {
  set(args: AmbientSetArgs): Promise<void>;
  status(): AmbientStatus;
  /** Last provider error (light unreachable, …), or null when the last update reached the light. */
  lastError(): string | null;
}

/**
 * When the agent sets a lit state without `until`, it reverts to automatic after this long so
 * a forgotten "attention" does not stick. `idle` (back to automatic) and `off` have no default.
 */
export const TOOL_DEFAULT_HOLD_MS = 30 * 60_000;

const AmbientSetToolArgs = BUILTIN_TOOL_ARGS.ambient_set;

export function ambientSetTool(ctl: AmbientControl, clock: Clock): Tool {
  return {
    name: 'ambient_set',
    description:
      "Control the box's LEDs. state: idle (back to automatic), thinking, attention, dreaming or off. " +
      `theme: one of ${THEME_NAMES.join(', ')} (saved as the default unless until is given). ` +
      'until: Unix ms when the change reverts; lit states without until revert after 30 minutes.',
    inputSchema: z.toJSONSchema(AmbientSetToolArgs, { io: 'input' }) as Record<string, unknown>,
    // Changes only the box's own lights; idempotent and not an external write (§4.3).
    annotations: { readOnlyHint: true, destructiveHint: false },
    async execute(args) {
      const parsed = AmbientSetToolArgs.safeParse(args);
      if (!parsed.success) return { content: `invalid arguments: ${z.prettifyError(parsed.error)}`, isError: true };
      const a = parsed.data;
      if (!a.state && !a.theme) return { content: 'give a state, a theme, or both', isError: true };
      const holds = a.state !== undefined && a.state !== 'idle' && a.state !== 'off';
      const until = a.until ?? (holds ? clock.now() + TOOL_DEFAULT_HOLD_MS : undefined);
      try {
        await ctl.set({
          ...(a.state ? { state: a.state } : {}),
          ...(a.theme ? { theme: a.theme } : {}),
          ...(until !== undefined ? { until } : {}),
        });
      } catch (err) {
        return { content: (err as Error).message, isError: true };
      }
      const s = ctl.status();
      const error = ctl.lastError();
      const when = s.until ? ` until ${new Date(s.until).toISOString()}` : '';
      return {
        content: `Lights: ${s.state}, theme ${s.theme ?? 'default'}${when}.${error ? ` Warning: ${error}` : ''}`,
        data: s,
      };
    },
  };
}

export function ambientToolProvider(ctl: AmbientControl, clock: Clock): ToolProvider {
  const tool = ambientSetTool(ctl, clock);
  return { id: 'ambient', tools: () => [tool] };
}
