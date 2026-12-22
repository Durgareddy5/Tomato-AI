import { newCompletionId } from '@tomato/core';
import type { Logger } from '@tomato/observability';
import {
  ProviderError,
  UpstreamAbortedError,
  type CallContext,
  type ModelSpec,
} from '@tomato/providers';
import type { Request, Response } from 'express';
import { toClientError } from '../../common/middlewares/error-handler';
import { SseWriter } from '../../streaming/sse-writer';
import type { ChatService } from './chat.service';
import { validateChatRequest } from './chat.validator';

/** HTTP side of POST /v1/chat/completions: parse, call the service, write the response. */
export class ChatController {
  constructor(
    private readonly service: ChatService,
    private readonly logger: Logger,
  ) {}

  create = async (req: Request, res: Response): Promise<void> => {
    const ctx = req.ctx;
    const auth = req.auth;
    if (!auth) throw new Error('requireApiKey must run before ChatController');

    let t = performance.now();
    const body = validateChatRequest(req.body);
    ctx.timings.validate = performance.now() - t;

    const call: CallContext = {
      signal: ctx.abort.signal,
      teamId: auth.teamId,
      requestId: ctx.requestId,
      completionId: newCompletionId(),
      created: Math.floor(Date.now() / 1000),
    };

    if (!body.stream) {
      const { spec, completion, droppedParams } = await this.service.complete(body, call, ctx);
      res.set(responseHeaders(spec, droppedParams)).json(completion);
      ctx.timings.overhead = ctx.elapsed() - (ctx.timings.provider ?? 0);
      return;
    }

    // Errors up to here (including the first chunk) become normal JSON errors.
    const { spec, stream, iterator, first } = await this.service.startStream(body, call, ctx);
    const writer = new SseWriter(res, { headers: responseHeaders(spec, stream.droppedParams) });
    writer.start();

    try {
      let next = first;
      t = performance.now();
      while (!next.done) {
        await writer.send(next.value);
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
      // The provider failed after the 200 went out: report it in-band.
      const appError = toClientError(error);
      ctx.outcome.errorKind =
        error instanceof ProviderError ? error.kind : (appError.code ?? 'internal');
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
      await iterator.return?.(); // releases the upstream socket if we stopped early
    }
  };
}

function responseHeaders(spec: ModelSpec, droppedParams: string[]): Record<string, string> {
  return {
    'x-tomato-provider': spec.provider,
    'x-tomato-model': spec.id,
    ...(droppedParams.length > 0 && { 'x-tomato-dropped-params': droppedParams.join(',') }),
  };
}
