import { newCompletionId } from '@tomato/core';
import type { Logger } from '@tomato/observability';
import {
  ProviderError,
  UpstreamAbortedError,
  type CallContext,
  type ChatCompletionChunk,
} from '@tomato/providers';
import type { Request, Response } from 'express';
import { toClientError } from '../../common/middlewares/error-handler';
import type { RequestContext } from '../../common/middlewares/request-context';
import { Guardrails, previewOf } from '../../guardrails/guardrails';
import type { SchemaCheck } from '../../guardrails/json-schema/json-output';
import { restoreCompletion } from '../../guardrails/pii/pii-guard';
import { StreamRestorer } from '../../guardrails/pii/stream-restorer';
import { formatAttempts } from '../../resilience/failover';
import { SseWriter } from '../../streaming/sse-writer';
import { parseRoutingHeaders, type RoutingHeaderOptions } from './chat.headers';
import type { ChatService, RepairResult, Served } from './chat.service';
import { validateChatRequest } from './chat.validator';
import { detectTruncation, StreamRecorder, toolArgumentsOf } from './truncation';

/**
 * HTTP side of POST /v1/chat/completions: parse, guardrails in, call the
 * service, guardrails out, write the response (§5).
 */
export class ChatController {
  constructor(
    private readonly service: ChatService,
    private readonly logger: Logger,
    private readonly routingOptions: RoutingHeaderOptions,
    private readonly guardrails: Guardrails,
  ) {}

  create = async (req: Request, res: Response): Promise<void> => {
    const ctx = req.ctx;
    const auth = req.auth;
    if (!auth) throw new Error('requireApiKey must run before ChatController');

    let t = performance.now();
    const body = validateChatRequest(req.body);
    const routing = parseRoutingHeaders(req, this.routingOptions);
    ctx.timings.validate = performance.now() - t;

    // Stage 6 (§5): blocked topics, then PII. `upstream` is what providers see.
    t = performance.now();
    const { request: upstream, session } = await this.guardrails.inbound(body, auth, ctx);
    ctx.timings.guardrails_in = performance.now() - t;
    const storePrompts = auth.guardrails.storePrompts;
    const schema = Guardrails.schemaOf(body);

    const call: CallContext = {
      signal: ctx.abort.signal,
      teamId: auth.teamId,
      requestId: ctx.requestId,
      completionId: newCompletionId(),
      created: Math.floor(Date.now() / 1000),
    };

    if (!body.stream) {
      const served = await this.service.complete(upstream, call, ctx, routing);
      const { droppedParams } = served.value;
      let raw = served.value.completion; // as the model wrote it: tokens, not values
      const truncated = detectTruncation(raw.choices[0]?.finish_reason, body, toolArgumentsOf(raw));
      if (truncated) ctx.outcome.truncated = truncated;

      // Stage 10 (§5): restore for the calling team, then the JSON-schema check.
      t = performance.now();
      let completion = await restoreCompletion(raw, session);
      if (schema) {
        let result: SchemaCheck | { result: 'truncated' | 'repaired' } = this.schemaResult(
          schema,
          completion.choices[0]?.message.content ?? null,
          truncated,
        );
        let repair: RepairResult['outcome'] | 'none' = 'none';
        if (result.result === 'invalid') {
          const outcome = await this.service.repairJson(served, upstream, result.errors, call, ctx);
          repair = outcome.outcome;
          if (outcome.outcome === 'attempted') {
            raw = outcome.completion;
            completion = await restoreCompletion(raw, session);
            const again = this.schemaResult(schema, completion.choices[0]?.message.content ?? null);
            result = again.result === 'valid' ? { result: 'repaired' } : again;
          }
        }
        this.setSchema(ctx, result.result, repair);
      }
      ctx.timings.guardrails_out = performance.now() - t;
      if (storePrompts) setResponsePreview(ctx, raw.choices[0]?.message.content ?? '');

      const checked = ctx.outcome.guardrails?.schema;
      res
        .set({
          ...responseHeaders(served, droppedParams),
          ...guardrailHeaders(ctx),
          ...(truncated && { 'x-tomato-truncated': truncated }),
          ...(checked && { 'x-tomato-schema': checked.result }),
        })
        .json(completion);
      ctx.timings.overhead = ctx.elapsed() - (ctx.timings.provider ?? 0);
      return;
    }

    // Errors up to here (including the first chunk) become normal JSON errors.
    const served = await this.service.startStream(upstream, call, ctx, routing);
    const { spec, stream, iterator, first } = served.value;
    const writer = new SseWriter(res, {
      headers: { ...responseHeaders(served, stream.droppedParams), ...guardrailHeaders(ctx) },
    });
    writer.start();
    // What the model produced (tokens, not values): the estimate if the
    // provider's usage never arrives (disconnect), truncation detection, and
    // the trace preview.
    const recorder = new StreamRecorder();
    if (ctx.billing) ctx.billing.completionText = () => recorder.text();
    // Restores tokens across chunk boundaries; only when there is something to restore.
    const restorer = session.enabled ? new StreamRestorer(session) : undefined;
    // What the client received, for the JSON-schema check at the end (no repair in a stream).
    const delivered = schema ? new StreamRecorder() : undefined;
    const send = async (chunk: ChatCompletionChunk) => {
      await writer.send(chunk);
      delivered?.record(chunk);
    };

    let finished = false; // the whole answer reached the client
    try {
      let next = first;
      t = performance.now();
      while (!next.done) {
        recorder.record(next.value);
        await send(restorer ? await restorer.transform(next.value) : next.value);
        if (ctx.timings.gateway_ttft === undefined) {
          ctx.timings.gateway_ttft = ctx.elapsed();
          ctx.timings.overhead_ttft = ctx.timings.gateway_ttft - (ctx.timings.provider_ttft ?? 0);
        }
        if (writer.closed) break;
        next = await iterator.next();
      }
      if (!writer.closed) {
        const rest = await restorer?.flush(); // held back by a stream that ended without finishing
        if (rest) await send(rest);
        if (body.stream_options?.include_usage) await writer.send(stream.usageChunk());
        writer.done();
        finished = true;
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
      if (schema && delivered && finished) {
        const result = this.schemaResult(schema, delivered.content(), truncated).result;
        // A stream's answer is already with the client: it can be flagged, not repaired.
        this.setSchema(ctx, result, result === 'invalid' ? 'not_possible' : 'none');
      }
      if (storePrompts) setResponsePreview(ctx, recorder.text());
      await iterator.return?.(); // releases the upstream socket if we stopped early
    }
  };

  /** The check, unless the output cap cut the answer: then it is truncated, not broken (§7.2). */
  private schemaResult(
    schema: Record<string, unknown>,
    text: string | null,
    truncated?: string,
  ): ReturnType<Guardrails['check']> | { result: 'truncated' } {
    if (truncated) return { result: 'truncated' };
    return this.guardrails.check(schema, text);
  }

  private setSchema(
    ctx: RequestContext,
    result: NonNullable<NonNullable<RequestContext['outcome']['guardrails']>['schema']>['result'],
    repair: NonNullable<NonNullable<RequestContext['outcome']['guardrails']>['schema']>['repair'],
  ): void {
    ctx.outcome.guardrails = { ...ctx.outcome.guardrails, schema: { result, repair } };
  }
}

/** What the guardrails did, for the client: present only when PII was found. */
function guardrailHeaders(ctx: RequestContext): Record<string, string> {
  const pii = ctx.outcome.guardrails?.pii;
  return pii && pii.applied !== 'none' ? { 'x-tomato-pii': pii.applied } : {};
}

function setResponsePreview(ctx: RequestContext, text: string): void {
  ctx.previews = { ...ctx.previews, response: previewOf(text) };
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
