import type { ConnectionCtx, Tool, ToolAnnotations, ToolCtx, ToolResult } from '@opentruffle/shared';
import { z } from 'zod';
import { DiscordRefError } from './bot.js';
import { DiscordAuthError, describeDiscordError } from './client.js';

export interface DiscordToolDef<S extends z.ZodType> {
  name: string;
  description: string;
  schema: S;
  annotations: ToolAnnotations;
  run(args: z.output<S>, ctx: ToolCtx): Promise<ToolResult>;
}

export function inputSchemaOf(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _drop, ...rest } = z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;
  return rest;
}

/** Wrap a typed tool definition: validate args, map Discord errors to tool errors, report auth failures. */
export function defineDiscordTool<S extends z.ZodType>(conn: ConnectionCtx, def: DiscordToolDef<S>): Tool {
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
        if (err instanceof DiscordAuthError) {
          conn.authFailed(err.detail);
          return {
            content: `Discord rejected this connection's bot token (${err.detail}). Ask the user to reconnect Discord (${conn.label}).`,
            isError: true,
          };
        }
        if (ctx.signal.aborted) return { content: `${def.name} was cancelled.`, isError: true };
        if (err instanceof DiscordRefError) return { content: err.message, isError: true };
        conn.log.warn('discord tool failed', { tool: def.name, error: String(err) });
        return { content: describeDiscordError(err), isError: true };
      }
    },
  };
}
