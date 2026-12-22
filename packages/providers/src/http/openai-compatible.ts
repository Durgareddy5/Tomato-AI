import type { Logger } from '@tomato/observability';
import { Agent, request } from 'undici';
import type { ModelSpec } from '../catalog';
import { ProviderError, classifyHttpError, classifyThrown } from '../errors';
import {
  StreamNormalizer,
  normalizeCompletion,
  type NormalizeOptions,
} from '../normalize/normalize';
import type { ThoughtSignatureStore } from '../signatures/thought-signatures';
import { SSE_DONE, SseParser } from '../sse/sse-parser';
import type {
  ChatCompletion,
  ChatCompletionChunk,
  ChatMessage,
  ChatRequest,
  FinishReason,
  ProviderName,
  TextContentPart,
  Usage,
} from '../types';

/** Per-call information the gateway passes to an adapter. */
export interface CallContext {
  /** Aborted when the client disconnects or the router gives up on this call. */
  signal: AbortSignal;
  teamId: string;
  requestId: string;
  /** Gateway completion id: stays the same across fallbacks. */
  completionId: string;
  created: number;
}

export interface CompletionResult {
  completion: ChatCompletion;
  /** Request params this provider does not support and that were dropped. */
  droppedParams: string[];
}

/** A started upstream stream. Iterate it once to get normalized chunks. */
export interface ProviderStream extends AsyncIterable<ChatCompletionChunk> {
  readonly droppedParams: string[];
  /** Latest usage reported upstream (final once iteration has finished). */
  readonly usage: Usage | undefined;
  readonly finishReason: FinishReason | null;
  /** The final `choices: []` usage chunk, for clients that set include_usage. */
  usageChunk(): ChatCompletionChunk;
}

export interface ProviderAdapter {
  readonly name: ProviderName;
  complete(model: ModelSpec, req: ChatRequest, ctx: CallContext): Promise<CompletionResult>;
  /**
   * Resolves once the provider answered 200 (so the router can still fail
   * over); rejects with a ProviderError otherwise.
   */
  stream(model: ModelSpec, req: ChatRequest, ctx: CallContext): Promise<ProviderStream>;
  close(): Promise<void>;
}

/** The caller cancelled (client gone). Not the provider's fault. */
export class UpstreamAbortedError extends Error {
  constructor(cause?: unknown) {
    super('Upstream call aborted by caller', { cause });
    this.name = 'UpstreamAbortedError';
  }
}

export interface OpenAICompatibleConfig {
  name: ProviderName;
  /** Base URL up to the version, e.g. https://api.groq.com/openai/v1 */
  baseUrl: string;
  apiKey: string;
  /** Params the provider rejects (e.g. Gemini: seed). Dropped, and reported. */
  unsupportedParams?: readonly SamplingParam[];
  /** Max silence between two body chunks once streaming. */
  idleTimeoutMs?: number;
  /** Max sockets to this provider. */
  connections?: number;
  signatureStore?: ThoughtSignatureStore;
  logger?: Logger;
}

/** Optional request fields forwarded as-is. Anything else is never sent. */
const FORWARDED_PARAMS = [
  'temperature',
  'top_p',
  'stop',
  'presence_penalty',
  'frequency_penalty',
  'seed',
  'response_format',
  'reasoning_effort',
] as const satisfies ReadonlyArray<keyof ChatRequest>;

export type SamplingParam = (typeof FORWARDED_PARAMS)[number];

const MAX_ERROR_BODY_BYTES = 8 * 1024;

/**
 * Adapter for any OpenAI-compatible Chat Completions endpoint. Groq, Gemini
 * (its /openai endpoint) and our mock server all use it; subclasses only
 * override what differs.
 */
export class OpenAICompatibleAdapter implements ProviderAdapter {
  readonly name: ProviderName;
  private readonly url: string;
  /**
   * One keep-alive connection pool per provider: TLS handshakes cost
   * 50-150 ms, so reusing sockets is the biggest single latency win (§5.2).
   */
  private readonly agent: Agent;

  constructor(protected readonly config: OpenAICompatibleConfig) {
    this.name = config.name;
    this.url = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    this.agent = new Agent({
      connections: config.connections ?? 64,
      keepAliveTimeout: 30_000,
      keepAliveMaxTimeout: 300_000,
      connect: { timeout: 5_000 },
    });
  }

  async complete(model: ModelSpec, req: ChatRequest, ctx: CallContext): Promise<CompletionResult> {
    const { body, droppedParams } = await this.buildBody(model, req, ctx, false);
    const call = this.startTimers(model, ctx, false);
    const sink = this.signatureSink(ctx);
    try {
      const res = await this.send(body, call.signal, model.timeouts.totalMs);
      const json = (await res.body.json()) as Parameters<typeof normalizeCompletion>[0];
      const completion = normalizeCompletion(json, this.normalizeOptions(model, ctx, sink));
      return { completion, droppedParams };
    } catch (error) {
      throw this.mapError(error, call, ctx);
    } finally {
      call.dispose();
      sink.flush();
    }
  }

  async stream(model: ModelSpec, req: ChatRequest, ctx: CallContext): Promise<ProviderStream> {
    const { body, droppedParams } = await this.buildBody(model, req, ctx, true);
    const call = this.startTimers(model, ctx, true);
    const sink = this.signatureSink(ctx);

    let res: Awaited<ReturnType<OpenAICompatibleAdapter['send']>>;
    try {
      res = await this.send(body, call.signal, model.timeouts.firstTokenMs);
    } catch (error) {
      call.dispose();
      throw this.mapError(error, call, ctx);
    }

    const normalizer = new StreamNormalizer(this.normalizeOptions(model, ctx, sink));
    const provider = this.name;
    const mapError = (e: unknown) => this.mapError(e, call, ctx);

    async function* iterate(): AsyncGenerator<ChatCompletionChunk> {
      const parser = new SseParser();
      let sawDone = false;
      try {
        read: for await (const bytes of res.body as AsyncIterable<Uint8Array>) {
          for (const data of parser.push(bytes)) {
            call.firstEvent();
            if (data === SSE_DONE) {
              sawDone = true;
              break read;
            }
            yield* normalizer.push(parseChunk(provider, data));
          }
        }
        if (!sawDone) {
          for (const data of parser.end()) {
            if (data !== SSE_DONE) yield* normalizer.push(parseChunk(provider, data));
          }
        }
        // A stream that ends without a finish_reason was cut off: the answer
        // is incomplete and must not be reported (or cached) as a success.
        if (normalizer.finishReason === null) {
          throw new ProviderError(`${provider} stream ended before finish_reason`, {
            provider,
            kind: 'network',
          });
        }
      } catch (error) {
        throw mapError(error);
      } finally {
        call.dispose();
        if (!res.body.destroyed) res.body.destroy(); // frees the socket on early exit
        sink.flush();
      }
    }

    let iterated = false;
    return {
      droppedParams,
      get usage() {
        return normalizer.usage;
      },
      get finishReason() {
        return normalizer.finishReason;
      },
      usageChunk: () => normalizer.usageChunk(),
      [Symbol.asyncIterator]() {
        if (iterated) throw new Error('ProviderStream can only be iterated once');
        iterated = true;
        return iterate();
      },
    };
  }

  async close(): Promise<void> {
    await this.agent.close();
  }

  // ------------------------------------------------------------ hooks ---

  /** Converts canonical messages to what the provider accepts. */
  protected async toWireMessages(
    messages: ChatMessage[],
    _ctx: CallContext,
  ): Promise<Record<string, unknown>[]> {
    return messages.map(toWireMessage);
  }

  // ---------------------------------------------------------- helpers ---

  private async buildBody(
    model: ModelSpec,
    req: ChatRequest,
    ctx: CallContext,
    stream: boolean,
  ): Promise<{ body: Record<string, unknown>; droppedParams: string[] }> {
    const body: Record<string, unknown> = {
      model: model.upstreamModel,
      messages: await this.toWireMessages(req.messages, ctx),
      stream,
    };
    // Always ask for usage: we bill from it even if the client did not ask.
    if (stream) body.stream_options = { include_usage: true };

    for (const param of FORWARDED_PARAMS) {
      if (req[param] !== undefined) body[param] = req[param];
    }
    const maxTokens = req.max_completion_tokens ?? req.max_tokens;
    if (maxTokens !== undefined) body.max_completion_tokens = maxTokens;

    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools;
      if (req.tool_choice !== undefined) body.tool_choice = req.tool_choice;
      if (req.parallel_tool_calls !== undefined) body.parallel_tool_calls = req.parallel_tool_calls;
    }

    const droppedParams: string[] = [];
    for (const param of this.config.unsupportedParams ?? []) {
      if (param in body) {
        delete body[param];
        droppedParams.push(param);
      }
    }
    return { body, droppedParams };
  }

  private async send(body: Record<string, unknown>, signal: AbortSignal, headersTimeout: number) {
    const res = await request(this.url, {
      method: 'POST',
      dispatcher: this.agent,
      signal,
      headers: {
        authorization: `Bearer ${this.config.apiKey}`,
        'content-type': 'application/json',
        accept: body.stream ? 'text/event-stream' : 'application/json',
        'user-agent': 'tomato-gateway/1.0',
      },
      body: JSON.stringify(body),
      headersTimeout,
      bodyTimeout: this.config.idleTimeoutMs ?? 30_000,
    });
    if (res.statusCode !== 200) {
      const text = await readBounded(res.body, MAX_ERROR_BODY_BYTES);
      const retryAfter = res.headers['retry-after'];
      throw classifyHttpError(
        this.name,
        res.statusCode,
        text,
        Array.isArray(retryAfter) ? retryAfter[0] : retryAfter,
      );
    }
    return res;
  }

  /**
   * One AbortController per upstream call, aborted by whichever comes first:
   * the caller's signal, the first-token timer or the total timer.
   */
  private startTimers(model: ModelSpec, ctx: CallContext, streaming: boolean) {
    const controller = new AbortController();
    let timedOut: 'first_token' | 'total' | undefined;
    const onCallerAbort = () => controller.abort(ctx.signal.reason);
    if (ctx.signal.aborted) controller.abort(ctx.signal.reason);
    else ctx.signal.addEventListener('abort', onCallerAbort, { once: true });

    const total = setTimeout(() => {
      timedOut = 'total';
      controller.abort();
    }, model.timeouts.totalMs);
    let firstToken: NodeJS.Timeout | undefined = streaming
      ? setTimeout(() => {
          timedOut = 'first_token';
          controller.abort();
        }, model.timeouts.firstTokenMs)
      : undefined;

    return {
      signal: controller.signal,
      timedOut: () => timedOut,
      firstEvent() {
        if (firstToken) {
          clearTimeout(firstToken);
          firstToken = undefined;
        }
      },
      dispose() {
        clearTimeout(total);
        if (firstToken) clearTimeout(firstToken);
        ctx.signal.removeEventListener('abort', onCallerAbort);
      },
    };
  }

  private mapError(
    error: unknown,
    call: { timedOut: () => string | undefined },
    ctx: CallContext,
  ): Error {
    if (error instanceof ProviderError || error instanceof UpstreamAbortedError) return error;
    const timedOut = call.timedOut();
    if (timedOut) {
      return new ProviderError(`${this.name} ${timedOut} timeout`, {
        provider: this.name,
        kind: 'timeout',
        cause: error,
      });
    }
    if (ctx.signal.aborted) return new UpstreamAbortedError(error);
    return classifyThrown(this.name, error);
  }

  private normalizeOptions(
    model: ModelSpec,
    ctx: CallContext,
    sink: SignatureSink,
  ): NormalizeOptions {
    return {
      id: ctx.completionId,
      created: ctx.created,
      model: model.id,
      provider: this.name,
      onThoughtSignature: sink.add,
    };
  }

  /** Collects signatures during a call, saves them once at the end (off the hot path). */
  private signatureSink(ctx: CallContext): SignatureSink {
    const store = this.config.signatureStore;
    const entries: Array<[string, string]> = [];
    return {
      add: (id, sig) => {
        if (store) entries.push([id, sig]);
      },
      flush: () => {
        if (!store || entries.length === 0) return;
        store.save(ctx.teamId, entries).catch((error: unknown) => {
          this.config.logger?.warn(
            { err: error, provider: this.name, requestId: ctx.requestId },
            'failed to store thought signatures',
          );
        });
      },
    };
  }
}

interface SignatureSink {
  add: (toolCallId: string, signature: string) => void;
  flush: () => void;
}

function parseChunk(provider: ProviderName, data: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch (cause) {
    throw new ProviderError(`${provider} sent an invalid stream chunk`, {
      provider,
      kind: 'model_output',
      upstreamBody: data.slice(0, 500),
      cause,
    });
  }
  // Some providers report failures inside a 200 stream as {"error": {...}}.
  const err = (parsed as { error?: { message?: unknown; code?: unknown } } | null)?.error;
  if (err) {
    throw new ProviderError(`${provider} reported an error mid-stream`, {
      provider,
      kind: err.code === 429 || err.code === 'rate_limit_exceeded' ? 'rate_limit' : 'server',
      upstreamBody: data.slice(0, 500),
    });
  }
  return parsed as Parameters<StreamNormalizer['push']>[0];
}

async function readBounded(body: AsyncIterable<Uint8Array> & { destroy(): void }, max: number) {
  const parts: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of body) {
      parts.push(Buffer.from(chunk));
      size += chunk.byteLength;
      if (size >= max) break;
    }
  } catch {
    // The error body is best-effort context for logs.
  } finally {
    body.destroy();
  }
  return Buffer.concat(parts).toString('utf8').slice(0, max);
}

/** Text parts are joined: both providers accept plain strings everywhere. */
export function contentText(content: string | TextContentPart[] | null | undefined): string | null {
  if (content === null || content === undefined) return null;
  if (typeof content === 'string') return content;
  return content.map((p) => p.text).join('\n');
}

/**
 * Builds a provider message from an explicit allow-list of fields, so client
 * extras (`name`, `extra_content`, vendor fields) never reach a provider that
 * would reject them. `developer` becomes `system`: same meaning, wider support.
 */
export function toWireMessage(m: ChatMessage): Record<string, unknown> {
  switch (m.role) {
    case 'system':
    case 'developer':
      return { role: 'system', content: contentText(m.content) ?? '' };
    case 'user':
      return { role: 'user', content: contentText(m.content) ?? '' };
    case 'tool':
      return { role: 'tool', tool_call_id: m.tool_call_id, content: contentText(m.content) ?? '' };
    case 'assistant': {
      const wire: Record<string, unknown> = {
        role: 'assistant',
        content: contentText(m.content),
      };
      if (m.tool_calls && m.tool_calls.length > 0) {
        wire.tool_calls = m.tool_calls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.function.name, arguments: tc.function.arguments },
        }));
      }
      return wire;
    }
  }
}
