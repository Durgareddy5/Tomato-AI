import { envFlag, loadEnv } from '@tomato/core';
import { z } from 'zod';

/**
 * The MCP server's settings (§18). It holds no database or Redis
 * connection: every tool is a call to the control-plane API, which applies
 * its own roles and audit.
 *
 * Identity towards the control plane, one of:
 * - MCP_USER_EMAIL + MCP_USER_PASSWORD: signs in as that console user, so the
 *   assistant has exactly that person's roles (a team member sees only their
 *   teams, a viewer can change nothing);
 * - otherwise ADMIN_TOKEN: the platform admin, for local use and scripts.
 */
export const mcpEnvSchema = z
  .object({
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    CONTROL_PLANE_URL: z.url().default('http://127.0.0.1:8081'),
    ADMIN_TOKEN: z.string().min(32).optional(),
    MCP_USER_EMAIL: z.email().optional(),
    MCP_USER_PASSWORD: z.string().min(1).optional(),
    /** stdio: started by a local client (Claude Desktop, Claude Code). http: Streamable HTTP. */
    MCP_TRANSPORT: z.enum(['stdio', 'http']).default('stdio'),
    MCP_HTTP_HOST: z.string().default('127.0.0.1'),
    MCP_HTTP_PORT: z.coerce.number().int().min(1).max(65_535).default(8083),
    /** Bearer token every HTTP client must send (openssl rand -hex 32). */
    MCP_HTTP_TOKEN: z.string().min(32).optional(),
    /**
     * Only the read tools: run_eval and promote_prompt are not registered, so
     * no client can call them whatever identity the server runs as. For a
     * deployment that shares one MCP token (§15).
     */
    MCP_READ_ONLY: envFlag(false),
    MCP_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(15_000),
  })
  .refine((e) => Boolean(e.MCP_USER_EMAIL) === Boolean(e.MCP_USER_PASSWORD), {
    message: 'set MCP_USER_EMAIL and MCP_USER_PASSWORD together',
    path: ['MCP_USER_EMAIL'],
  })
  .refine((e) => e.MCP_USER_EMAIL || e.ADMIN_TOKEN, {
    message: 'set MCP_USER_EMAIL + MCP_USER_PASSWORD, or ADMIN_TOKEN',
    path: ['ADMIN_TOKEN'],
  })
  .refine((e) => e.MCP_TRANSPORT !== 'http' || e.MCP_HTTP_TOKEN, {
    message: 'required when MCP_TRANSPORT=http (at least 32 characters)',
    path: ['MCP_HTTP_TOKEN'],
  });

export type McpEnv = z.infer<typeof mcpEnvSchema>;

export const loadMcpEnv = (source: Record<string, string | undefined> = process.env): McpEnv =>
  loadEnv(mcpEnvSchema, source);
