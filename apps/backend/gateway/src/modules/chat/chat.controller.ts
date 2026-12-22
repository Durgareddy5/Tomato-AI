import { newCompletionId } from '@tomato/core';
import type { Logger } from '@tomato/observability';
import { ProviderError, UpstreamAbortedError, type CallContext } from '@tomato/providers';
import type { Request, Response } from 'express';
import { toClientError } from '../../common/middlewares/error-handler';
import { formatAttempts } from '../../resilience/failover';
import { SseWriter } from '../../streaming/sse-writer';
import { parseRoutingHeaders, type RoutingHeaderOptions } from './chat.headers';
import type { ChatService, Served } from './chat.service';
import { validateChatRequest } from './chat.validator';
import { detectTruncation, StreamRecorder, toolArgumentsOf } from './truncation';

/** HTTP side of POST /v1/chat/completions: parse, call the service, write the response. */
export class ChatController {
  constructor(
    private readonly service: ChatService,
    private readonly logger: Logger,
    private readonly routingOptions: RoutingHeaderOptions,
  ) {}

  create = async (req: Request, res: Response): Promise<void> => {
    const ctx = req.ctx;
    const auth = req.auth;
    if (!auth) throw new Error('requireApiKey must run before ChatController');

    let t = performance.now();
    const body = validateChatRequest(req.body);
    const routing = parseRoutingHeaders(req, this.routingOptions);
    ctx.timings.validate = performance.now() - t;

    const call: CallContext = {
      signal: ctx.abort.signal,
      teamId: auth.teamId,
      requestId: ctx.requestId,
      completionId: newCompletionId(),
      created: Math.floor(Date.now() / 1000),
    };

    if (!body.stream) {
      const served = await this.service.complete(body, call, ctx, routing);
      const { completion, droppedParams } = served.value;
      const truncated = detectTruncation(
        completion.choices[0]?.finish_reason,
        body,
        toolArgumentsOf(completion),
      );
      if (truncated) ctx.outcome.truncated = truncated;
      res
        .set({
          ...responseHeaders(served, droppedParams),
          ...(truncated && { 'x-tomato-truncated': truncated }),
        })
        .json(completion);
      ctx.timings.overhead = ctx.elapsed() - (ctx.timings.provider ?? 0);
      return;
    }

    // Errors up to here (including the first chunk) become normal JSON errors.
    const served = await this.service.startStream(body, call, ctx, routing);
    const { spec, stream, iterator, first } = served.value;
    const writer = new SseWriter(res, { headers: responseHeaders(served, stream.droppedParams) });
    writer.start();
    // What reached the client: the estimate if the provider's usage never
    // arrives (disconnect), and the input for truncation detection.
    const recorder = new StreamRecorder();
    if (ctx.billing) ctx.billing.completionText = () => recorder.text();

    try {
      let next = first;
      t = performance.now();
      while (!next.done) {
        await writer.send(next.value);
        recorder.record(next.value);
        if (ctx.timings.gateway_ttft === undefined) {
          ctx.timings.gateway_ttft = ctx.elapsed();
          ctx.timings.overhead_ttft = ctx.timings.gateway_ttft - (ctx.timings.provider_ttft ?? 0);
        }
        if (writer.closed) break;
        next = await iterator.next();
      }
      if (!writer.closed) {
        if (body.stream_options?.include_usage) await writer.send(stream.usageChunk());
        writer.done();
      }
    } catch (error) {
      if (error instanceof UpstreamAbortedError || writer.closed) {
        writer.end();
        return;
      }
      // The provider failed after the 200 went out: no fallback is possible
      // any more (§5.1). Report it in-band and count it against the model.
      this.service.recordStreamFailure(spec, error);
      const appError = toClientError(error);
      ctx.outcome.errorKind =
        error instanceof ProviderError ? error.kind : (appError.code ?? 'internal');
      ctx.outcome.errorCode = appError.code ?? appError.type;
      ctx.outcome.streamFailed = true;
      this.logger.warn(
        {
          requestId: ctx.requestId,
          err: error,
          ...(error instanceof ProviderError && {
            provider: error.provider,
            upstreamBody: error.upstreamBody,
          }),
        },
        'stream failed after it started',
      );
      await writer.error(appError.toBody());
    } finally {
      ctx.timings.stream = performance.now() - t;
      ctx.outcome.usage = stream.usage;
      ctx.outcome.finishReason = stream.finishReason;
      // Headers are long gone in a stream: truncation goes to the trace only.
      const truncated = detectTruncation(stream.finishReason, body, recorder.toolArguments());
      if (truncated) ctx.outcome.truncated = truncated;
      await iterator.return?.(); // releases the upstream socket if we stopped early
    }
  };
}

function responseHeaders(served: Served<unknown>, droppedParams: string[]): Record<string, string> {
  return {
    'x-tomato-provider': served.spec.provider,
    'x-tomato-model': served.spec.id,
    'x-tomato-fallback': String(served.fallbackUsed),
    'x-tomato-attempts': formatAttempts(served.attempts),
    // The output cap sent upstream: the client's, our default, or lowered to fit the budget.
    'x-tomato-max-tokens': String(served.maxTokens),
    'x-tomato-max-tokens-source': served.capSource,
    ...(droppedParams.length > 0 && { 'x-tomato-dropped-params': droppedParams.join(',') }),
  };
}
