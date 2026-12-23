import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Logger } from '@tomato/observability';
import type { ControlPlaneApi } from './control-plane-client';
import { registerTools } from './tools';

export const SERVER_INFO = { name: 'tomato-platform', version: '1.0.0' } as const;

const ABOUT =
  'Tools for the Tomato AI platform (the internal LLM gateway): spend, usage, provider health, request traces, prompts and eval runs. ';

/**
 * One MCP server with the platform tools, on the given control-plane
 * identity: every tool, or with readOnly only the ones that change nothing.
 */
export function createMcpServer(
  api: ControlPlaneApi,
  opts: { readOnly?: boolean } = {},
): McpServer {
  const server = new McpServer(SERVER_INFO, {
    instructions: opts.readOnly
      ? `${ABOUT}This server is read-only: it can answer questions, not start evals or promote prompts.`
      : `${ABOUT}run_eval and promote_prompt change things: call them first without confirm, show the person the preview, and only call again with confirm: true after they agree.`,
  });
  registerTools(server, api, opts);
  return server;
}

/** The most a JSON-RPC request body may be: tool arguments are small. */
export const MAX_BODY_BYTES = 1024 * 1024;

const digest = (s: string) => createHash('sha256').update(s).digest();

/** Equal strings, in time that does not depend on where they differ (or their length). */
export function sameToken(given: string, expected: string): boolean {
  return timingSafeEqual(digest(given), digest(expected));
}

class BodyTooLarge extends Error {}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLarge();
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function rpcError(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
  headers = {},
) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }));
}

/**
 * Streamable HTTP at POST /mcp, stateless: each request gets its own server
 * and transport, so nothing is kept between requests and any instance can
 * answer. Every request needs `Authorization: Bearer <MCP_HTTP_TOKEN>`.
 * GET (a server-to-client stream) and DELETE (end a session) have no
 * meaning without sessions: 405.
 */
export function createHttpHandler(opts: {
  api: ControlPlaneApi;
  token: string;
  logger: Logger;
  readOnly?: boolean;
}) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/health' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"status":"ok"}');
      return;
    }
    if (path !== '/mcp') return rpcError(res, 404, -32000, 'Not found. The MCP endpoint is /mcp.');

    const auth = req.headers.authorization ?? '';
    const given = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!given || !sameToken(given, opts.token)) {
      return rpcError(res, 401, -32001, 'Missing or wrong bearer token.', {
        'www-authenticate': 'Bearer',
      });
    }
    if (req.method !== 'POST') {
      return rpcError(res, 405, -32000, 'Method not allowed: this server is stateless, use POST.', {
        allow: 'POST',
      });
    }

    let body: unknown;
    try {
      body = await readJson(req);
    } catch (error) {
      return error instanceof BodyTooLarge
        ? rpcError(res, 413, -32600, `Request body over ${MAX_BODY_BYTES} bytes.`)
        : rpcError(res, 400, -32700, 'Parse error: the body is not JSON.');
    }

    const server = createMcpServer(opts.api, { readOnly: opts.readOnly });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (error) {
      opts.logger.error({ err: error }, 'mcp request failed');
      if (!res.headersSent) rpcError(res, 500, -32603, 'Internal error.');
    }
  };
}
