import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

/**
 * A small OpenAI-compatible LLM server (§17).
 *
 * Why it exists: free-tier keys allow ~10-30 requests per minute, so the
 * 50-concurrent-stream load test (G2) and CI cannot use real providers. The
 * mock has a fixed, known latency, so whatever the load test measures on top
 * of it is gateway overhead. It runs as its own process (apps/backend/mock-llm)
 * so its CPU use does not distort the gateway's numbers.
 *
 * It is also a fault injector: `POST /__control` switches it into failure
 * modes the real providers produce only occasionally.
 */
export type MockScenario =
  | 'ok'
  | 'error_500'
  | 'error_503'
  | 'error_429' // with Retry-After: 2
  | 'error_429_no_retry_after'
  | 'error_400'
  | 'hang' // never sends headers
  | 'stall_mid_stream' // sends a few chunks, then goes silent
  | 'drop_mid_stream' // sends a few chunks, then kills the socket
  | 'no_finish'; // ends the stream without finish_reason

export interface MockLlmOptions {
  /** Delay before the first token (or the whole response when not streaming). */
  firstTokenMs: number;
  /** Delay between streamed tokens. */
  tokenDelayMs: number;
  /** Number of completion tokens (words) per answer. */
  tokens: number;
  scenario: MockScenario;
  /**
   * Per-model overrides of `scenario`, e.g. `{ 'mock-fast': 'error_429',
   * 'mock-quality': 'error_503' }`. Models not listed use `scenario`. Lets
   * tests fail models differently and watch the gateway's failover.
   */
  modelScenarios: Record<string, MockScenario> | null;
  /**
   * In-process tests only (a function cannot travel over /__control): picks
   * the answer for a request, e.g. echo a token, or return invalid JSON
   * first and valid JSON on the repair. undefined = the usual answer.
   */
  respond: ((request: MockRequest) => MockReply | undefined) | null;
}

/**
 * A scripted answer. Streams send it in pieces of `chunkChars` characters
 * (default 4), so tests can split a token across chunks on purpose.
 */
export type MockReply = { chunkChars?: number } & (
  { content: string } | { toolCall: { name: string; arguments: string } }
);

export const DEFAULT_MOCK_OPTIONS: MockLlmOptions = {
  firstTokenMs: 200,
  tokenDelayMs: 20,
  tokens: 30,
  scenario: 'ok',
  modelScenarios: null,
  respond: null,
};

export interface MockRequest {
  model?: string;
  stream?: boolean;
  messages?: Array<{ role?: string; content?: unknown }>;
  tools?: Array<{ function?: { name?: string } }>;
  tool_choice?: unknown;
  max_completion_tokens?: number;
  max_tokens?: number;
}

/** How many recent request bodies `received` keeps. */
const RECEIVED_KEPT = 50;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface MockLlmServer {
  server: Server;
  /** Starts listening; resolves to the base URL (…/v1). */
  listen(port?: number, host?: string): Promise<string>;
  close(): Promise<void>;
  configure(options: Partial<MockLlmOptions>): void;
  readonly stats: { requests: number; byModel: Record<string, number> };
  /** The most recent chat request bodies, oldest first (tests check what the gateway sent). */
  readonly received: ReadonlyArray<Record<string, unknown>>;
}

export function createMockLlmServer(initial: Partial<MockLlmOptions> = {}): MockLlmServer {
  let options: MockLlmOptions = { ...DEFAULT_MOCK_OPTIONS, ...initial };
  const stats = { requests: 0, byModel: {} as Record<string, number> };
  const received: Array<Record<string, unknown>> = [];
  const openSockets = new Set<Socket>();

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: { message: 'mock crashed' } });
      else res.destroy();
    });
  });
  server.keepAliveTimeout = 65_000;
  server.on('connection', (socket) => {
    openSockets.add(socket);
    socket.on('close', () => openSockets.delete(socket));
  });

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = req.url ?? '/';
    if (req.method === 'GET' && url === '/health') return sendJson(res, 200, { status: 'ok' });
    if (req.method === 'GET' && url === '/__stats') return sendJson(res, 200, stats);
    if (req.method === 'POST' && url === '/__control') {
      options = { ...options, ...((await readJson(req)) as Partial<MockLlmOptions>) };
      return sendJson(res, 200, options);
    }
    if (req.method === 'GET' && url === '/v1/models') {
      return sendJson(res, 200, {
        object: 'list',
        data: ['mock-fast', 'mock-quality'].map((id) => ({
          id,
          object: 'model',
          owned_by: 'mock',
        })),
      });
    }
    if (req.method !== 'POST' || url !== '/v1/chat/completions') {
      return sendJson(res, 404, { error: { message: 'not found' } });
    }

    const body = (await readJson(req)) as MockRequest;
    received.push(body as Record<string, unknown>);
    if (received.length > RECEIVED_KEPT) received.shift();
    const model = body.model ?? 'mock-fast';
    stats.requests++;
    stats.byModel[model] = (stats.byModel[model] ?? 0) + 1;
    const scenario = options.modelScenarios?.[model] ?? options.scenario;
    const o = { ...options, scenario };

    switch (o.scenario) {
      case 'error_500':
        return sendJson(res, 500, {
          error: { message: 'mock internal error', type: 'server_error' },
        });
      case 'error_503':
        return sendJson(res, 503, { error: { message: 'mock overloaded', type: 'server_error' } });
      case 'error_429':
        res.setHeader('retry-after', '2');
        return sendJson(res, 429, { error: { message: 'mock rate limit', type: 'rate_limit' } });
      case 'error_429_no_retry_after':
        return sendJson(res, 429, { error: { message: 'mock rate limit', type: 'rate_limit' } });
      case 'error_400':
        return sendJson(res, 400, {
          error: { message: 'mock bad request', type: 'invalid_request_error' },
        });
      case 'hang':
        return; // never answer; the caller's timeout must fire
      default:
        break;
    }

    // typeof: /__control takes JSON, which can set `respond` to anything but a function.
    const reply = typeof o.respond === 'function' ? o.respond(body) : undefined;
    const answer = buildAnswer(body, o.tokens, reply);
    const id = `chatcmpl-mock-${stats.requests}`;
    const created = Math.floor(Date.now() / 1000);

    if (!body.stream) {
      await sleep(o.firstTokenMs + o.tokenDelayMs * answer.words.length);
      return sendJson(res, 200, {
        id,
        object: 'chat.completion',
        created,
        model,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: answer.toolCall ? null : answer.words.join(''),
              ...(answer.toolCall && { tool_calls: [answer.toolCall] }),
            },
            finish_reason: answer.finishReason,
          },
        ],
        usage: answer.usage,
      });
    }

    let closed = false;
    res.on('close', () => (closed = true));
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.flushHeaders(); // real providers send headers at once, tokens later
    const chunk = (delta: object, finish: string | null, extra: object = {}) =>
      `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...extra,
      })}\n\n`;
    const write = async (text: string) => {
      if (closed) return;
      if (!res.write(text)) await once(res, 'drain');
    };

    await sleep(o.firstTokenMs);
    await write(chunk({ role: 'assistant', content: '' }, null));

    if (answer.toolCall) {
      // The first delta names the call; the arguments follow in pieces.
      const pieces = answer.argPieces ?? [answer.toolCall.function.arguments];
      const { id: callId, type, function: fn } = answer.toolCall;
      await write(
        chunk(
          {
            tool_calls: [
              {
                index: 0,
                id: callId,
                type,
                function: { name: fn.name, arguments: pieces[0] ?? '' },
              },
            ],
          },
          null,
        ),
      );
      for (const piece of pieces.slice(1)) {
        await write(chunk({ tool_calls: [{ index: 0, function: { arguments: piece } }] }, null));
      }
    } else {
      for (let i = 0; i < answer.words.length && !closed; i++) {
        if (i > 0) await sleep(o.tokenDelayMs);
        if (i === 3 && o.scenario === 'stall_mid_stream') return; // stays open, silent
        if (i === 3 && o.scenario === 'drop_mid_stream') {
          res.socket?.destroy();
          return;
        }
        await write(chunk({ content: answer.words[i] }, null));
      }
    }
    if (o.scenario === 'no_finish') {
      await write('data: [DONE]\n\n');
      return res.end();
    }
    await write(chunk({}, answer.finishReason));
    await write(
      `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage: answer.usage })}\n\n`,
    );
    await write('data: [DONE]\n\n');
    res.end();
  }

  return {
    server,
    stats,
    received,
    configure(next) {
      options = { ...options, ...next };
    },
    async listen(port = 0, host = '127.0.0.1') {
      server.listen(port, host);
      await once(server, 'listening');
      const address = server.address() as AddressInfo;
      return `http://${host}:${address.port}/v1`;
    },
    async close() {
      for (const socket of openSockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * Like a real provider, honours the output cap: an answer longer than
 * max_completion_tokens (or max_tokens) is cut there with finish_reason
 * "length"; a tool call that does not fit gets its arguments cut mid-JSON.
 */
function buildAnswer(body: MockRequest, tokens: number, reply?: MockReply) {
  const cap = body.max_completion_tokens ?? body.max_tokens;
  const messages = body.messages ?? [];
  const promptChars = messages.reduce((n, m) => n + JSON.stringify(m.content ?? '').length, 0);
  const prompt_tokens = Math.max(1, Math.ceil(promptChars / 4));
  const last = messages.at(-1);

  if (reply) {
    const size = Math.max(1, reply.chunkChars ?? 4);
    const split = (text: string) => {
      const out: string[] = [];
      for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
      return out;
    };
    const text = 'content' in reply ? reply.content : reply.toolCall.arguments;
    const pieces = split(text);
    const usage = {
      prompt_tokens,
      completion_tokens: Math.max(1, pieces.length),
      total_tokens: prompt_tokens + Math.max(1, pieces.length),
    };
    if ('content' in reply) {
      return {
        words: pieces,
        toolCall: undefined,
        argPieces: undefined,
        finishReason: 'stop' as const,
        usage,
      };
    }
    return {
      words: [] as string[],
      toolCall: {
        id: `call_mock_${Math.random().toString(36).slice(2, 10)}`,
        type: 'function' as const,
        function: { name: reply.toolCall.name, arguments: reply.toolCall.arguments },
      },
      argPieces: pieces,
      finishReason: 'tool_calls' as const,
      usage,
    };
  }

  // Call a tool when tools are offered and the model has not just received a tool result.
  const forced = body.tool_choice as { function?: { name?: string } } | string | undefined;
  const wantsTool = (body.tools?.length ?? 0) > 0 && last?.role !== 'tool' && forced !== 'none';
  if (wantsTool) {
    const name =
      (typeof forced === 'object' && forced?.function?.name) ||
      body.tools?.[0]?.function?.name ||
      'tool';
    const TOOL_CALL_TOKENS = 8;
    const cut = cap !== undefined && cap < TOOL_CALL_TOKENS;
    const completion = cut ? cap : TOOL_CALL_TOKENS;
    return {
      words: [] as string[],
      toolCall: {
        id: `call_mock_${Math.random().toString(36).slice(2, 10)}`,
        type: 'function' as const,
        function: { name, arguments: cut ? '{"order_id": "TMT' : '{}' },
      },
      argPieces: undefined,
      finishReason: cut ? ('length' as const) : ('tool_calls' as const),
      usage: {
        prompt_tokens,
        completion_tokens: completion,
        total_tokens: prompt_tokens + completion,
      },
    };
  }

  const full = Array.from({ length: tokens }, (_, i) => (i === 0 ? 'Mock' : ` token${i}`));
  const words = cap !== undefined && cap < full.length ? full.slice(0, cap) : full;
  return {
    words,
    toolCall: undefined,
    argPieces: undefined,
    finishReason: words.length < full.length ? ('length' as const) : ('stop' as const),
    usage: {
      prompt_tokens,
      completion_tokens: words.length,
      total_tokens: prompt_tokens + words.length,
    },
  };
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(part as Buffer);
  const text = Buffer.concat(parts).toString('utf8');
  return text ? JSON.parse(text) : {};
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}
