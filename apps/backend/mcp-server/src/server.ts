import { createServer } from 'node:http';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createLogger } from '@tomato/observability';
import { loadMcpEnv } from './config/env';
import { ControlPlaneClient, type Auth } from './control-plane-client';
import { createHttpHandler, createMcpServer } from './mcp';

/**
 * Entry point (§18). stdio: a local client (Claude Desktop, Claude Code)
 * starts this process and speaks MCP on stdin/stdout, so every log line
 * goes to stderr, never stdout. http: Streamable HTTP for remote clients.
 */
const env = loadMcpEnv();
const logger = createLogger({
  service: 'mcp-server',
  level: env.LOG_LEVEL,
  destination: process.stderr,
});

// A console user's roles when given (the safe choice), else the platform admin.
const auth: Auth =
  env.MCP_USER_EMAIL && env.MCP_USER_PASSWORD
    ? { kind: 'user', email: env.MCP_USER_EMAIL, password: env.MCP_USER_PASSWORD }
    : { kind: 'admin_token', token: env.ADMIN_TOKEN! };
const api = new ControlPlaneClient(env.CONTROL_PLANE_URL, auth, env.MCP_REQUEST_TIMEOUT_MS);
const identity = auth.kind === 'user' ? 'console user' : 'platform admin (ADMIN_TOKEN)';
const readOnly = env.MCP_READ_ONLY;

if (env.MCP_TRANSPORT === 'stdio') {
  const server = createMcpServer(api, { readOnly });
  await server.connect(new StdioServerTransport());
  logger.info(
    { transport: 'stdio', control_plane: env.CONTROL_PLANE_URL, identity, read_only: readOnly },
    'mcp server ready',
  );
  const stop = () => void server.close().finally(() => process.exit(0));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
} else {
  const http = createServer(
    createHttpHandler({ api, token: env.MCP_HTTP_TOKEN!, logger, readOnly }),
  );
  http.requestTimeout = 60_000;
  http.listen(env.MCP_HTTP_PORT, env.MCP_HTTP_HOST, () => {
    logger.info(
      {
        transport: 'http',
        url: `http://${env.MCP_HTTP_HOST}:${env.MCP_HTTP_PORT}/mcp`,
        identity,
        read_only: readOnly,
      },
      'mcp server ready',
    );
  });
  const stop = () => {
    logger.info('shutting down');
    http.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
