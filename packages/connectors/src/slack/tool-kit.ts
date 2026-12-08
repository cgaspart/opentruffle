import type { ConnectionCtx, Tool, ToolAnnotations, ToolCtx, ToolResult } from '@opentruffle/shared';
import { z } from 'zod';
import { SlackApiError, SlackAuthError } from './client.js';

export interface SlackToolDef<S extends z.ZodType> {
  name: string;
  description: string;
  schema: S;
  annotations: ToolAnnotations;
  run(args: z.output<S>, ctx: ToolCtx): Promise<ToolResult>;
}

/** JSON Schema for a tool's input (zod input mode, without the `$schema` marker). */
export function inputSchemaOf(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _drop, ...rest } = z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;
  return rest;
}

/** Wrap a typed tool definition: validate args, map Slack errors to tool errors, report auth failures. */
export function defineSlackTool<S extends z.ZodType>(conn: ConnectionCtx, def: SlackToolDef<S>): Tool {
  return {
    name: def.name,
    description: def.description,
    inputSchema: inputSchemaOf(def.schema),
    annotations: def.annotations,
    async execute(raw, ctx) {
      const parsed = def.schema.safeParse(raw ?? {});
      if (!parsed.success) {
        return { content: `Invalid arguments for ${def.name}: ${z.prettifyError(parsed.error)}`, isError: true };
      }
      try {
        return await def.run(parsed.data, ctx);
      } catch (err) {
        if (err instanceof SlackAuthError) {
          conn.authFailed(err.message);
          return {
            content: `Slack rejected this connection's token (${err.code}). Ask the user to reconnect Slack (${conn.label}).`,
            isError: true,
          };
        }
        if (ctx.signal.aborted) return { content: `${def.name} was cancelled.`, isError: true };
        if (err instanceof SlackApiError) return { content: err.describe(), isError: true };
        conn.log.warn('slack tool failed', { tool: def.name, error: String(err) });
        return { content: `Slack request failed: ${(err as Error).message ?? String(err)}`, isError: true };
      }
    },
  };
}
