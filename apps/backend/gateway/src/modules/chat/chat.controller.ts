import { Errors, newCompletionId, resolveCacheRule } from '@tomato/core';
import type { Logger } from '@tomato/observability';
import {
  ProviderError,
  UpstreamAbortedError,
  type CallContext,
  type ChatCompletionChunk,
  type ChatRequest,
  type Usage,
} from '@tomato/providers';
import type { Request, Response } from 'express';
import type { StoredAnswer } from '../../cache/cache-store';
import type { EmbeddingService } from '../../cache/embedding-service';
import { SemanticCache, type WritePlan } from '../../cache/semantic-cache';
import { toClientError } from '../../common/middlewares/error-handler';
import type { RequestContext } from '../../common/middlewares/request-context';
import { Guardrails, previewOf } from '../../guardrails/guardrails';
import type { SchemaCheck } from '../../guardrails/json-schema/json-output';
import { restoreCompletion } from '../../guardrails/pii/pii-guard';
import { StreamRestorer } from '../../guardrails/pii/stream-restorer';
import { applyPrompt, promptRefOf } from '../../prompts/prompt-render';
import type { PromptStore } from '../../prompts/prompt-store';
import { formatAttempts } from '../../resilience/failover';
import { SseWriter } from '../../streaming/sse-writer';
import { cacheHeaders, cachedChunks, cachedCompletion } from './cached-answer';
import { parseRoutingHeaders, type RoutingHeaderOptions } from './chat.headers';
import type { ChatService, RepairResult, Served } from './chat.service';
import { validateChatRequest } from './chat.validator';
import type { Answer } from '../../shadow/agreement';
import type { ShadowDispatcher } from '../../shadow/shadow-dispatcher';
import { detectTruncation, StreamRecorder, toolArgumentsOf } from './truncation';

/** The semantic cache and the embeddings it shares with the topic check (§8.3, §9). */
export interface ChatCacheDeps {
  cache?: SemanticCache;
  embeddings?: EmbeddingService;
}

/**
 * HTTP side of POST /v1/chat/completions: parse, guardrails in, the cache,
 * call the service, guardrails out, write the response (§5).
 */
export class ChatController {
  constructor(
    private readonly service: ChatService,
    private readonly logger: Logger,
    private readonly routingOptions: RoutingHeaderOptions,
    private readonly guardrails: Guardrails,
    private readonly cacheDeps: ChatCacheDeps = {},
    /** The prompt registry's labels (§11.1); none = requests with `prompt` get 404. */
    private readonly prompts?: PromptStore,
    /** Shadow traffic (§11.3); none = off. */
    private readonly shadow?: ShadowDispatcher,
  ) {}

  create = async (req: Request, res: Response): Promise<void> => {
    const ctx = req.ctx;
    const auth = req.auth;
    if (!auth) throw new Error('requireApiKey must run before ChatController');

    let t = performance.now();
    let body = validateChatRequest(req.body);
    const promptRef = promptRefOf(req.body);
    const routing = parseRoutingHeaders(req, this.routingOptions);
    // The end user (user-scope cache entries, §9.1): checked with the other headers.
    const endUser = endUserOf(body, req);
    ctx.timings.validate = performance.now() - t;

    // Stage 5b (§5, §11.1): a registry prompt becomes the system message,
    // before the guardrails, so they see (and protect) the rendered text too.
    let promptVersion: string | undefined;
    if (promptRef) {
      t = performance.now();
      if (!this.prompts) {
        throw Errors.notFound('This gateway serves no registry prompts.', 'prompt_not_found');
      }
      const applied = applyPrompt(body, promptRef, this.prompts, auth.teamId);
      body = applied.request;
      promptVersion = applied.prompt.versionId;
      ctx.outcome.prompt = {
        name: applied.prompt.name,
        label: applied.prompt.label,
        version: applied.prompt.version,
      };
      ctx.timings.prompt = performance.now() - t;
    }

    // One embedding per request at most, shared by the topic check and the cache.
    const embedding = this.cacheDeps.embeddings?.forRequest(
      ctx.billing,
      ctx.abort.signal,
      ctx.timings,
    );

    // Stage 6 (§5): blocked topics, then PII. `upstream` is what providers see.
    t = performance.now();
    const { request: upstream, session } = await this.guardrails.inbound(
      body,
      auth,
      ctx,
      embedding,
    );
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

    // Stage 7 (§5, §9): the semantic cache. A hit never reaches a provider.
    const clientCache = cacheControlOf(req);
    const cache = this.cacheDeps.cache;
    let plan: WritePlan | undefined;
    if (cache) {
      const policy = this.service.policyFor(auth.teamId, routing.route);
      const pii = ctx.outcome.guardrails?.pii;
      const found = await cache.lookup(
        {
          request: upstream,
          rule: resolveCacheRule(auth.cache, routing.route),
          teamEnabled: auth.cache.enabled,
          teamId: auth.teamId,
          teamVersion: auth.cache.version,
          policy,
          userId: endUser,
          clientOptOut: clientCache.noCache || clientCache.noStore,
          piiFound: pii !== undefined && Object.values(pii.found).some((n) => (n ?? 0) > 0),
          embedding,
          promptVersion,
        },
        ctx.timings,
      );
      ctx.outcome.cache = found.trace;
      if (found.kind === 'hit') {
        await this.sendCached(
          res,
          body,
          found.answer,
          call,
          ctx,
          routing.route,
          schema,
          storePrompts,
        );
        return;
      }
      if (found.kind === 'miss') plan = found.plan;
    }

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
      const choice = raw.choices[0];
      if (plan && cache) {
        // Stage 11 (§5, §9.5): decided now (it goes into the trace), stored after the response.
        this.storeAnswer(ctx, cache, plan, served.spec, {
          content: choice?.message.content ?? null,
          finishReason: choice?.finish_reason,
          truncated: truncated !== undefined,
          toolCalls: (choice?.message.tool_calls?.length ?? 0) > 0,
          schemaOk: !checked || checked.result === 'valid' || checked.result === 'repaired',
          clientNoStore: clientCache.noStore,
          usage: raw.usage,
        });
      }
      res
        .set({
          ...responseHeaders(served, droppedParams),
          ...guardrailHeaders(ctx),
          ...cacheHeaders(ctx.outcome.cache),
          ...(truncated && { 'x-tomato-truncated': truncated }),
          ...(checked && { 'x-tomato-schema': checked.result }),
        })
        .json(completion);
      ctx.timings.overhead = gatewayOwnMs(ctx, ctx.elapsed(), ctx.timings.provider);
      this.offerShadow(req, upstream, served.spec, storePrompts, {
        content: choice?.message.content ?? null,
        toolCalls: (choice?.message.tool_calls ?? []).map((tc) => ({
          name: tc.function.name,
          arguments: tc.function.arguments,
        })),
      });
      return;
    }

    // Errors up to here (including the first chunk) become normal JSON errors.
    const served = await this.service.startStream(upstream, call, ctx, routing);
    const { spec, stream, iterator, first } = served.value;
    const writer = new SseWriter(res, {
      headers: {
        ...responseHeaders(served, stream.droppedParams),
        ...guardrailHeaders(ctx),
        ...cacheHeaders(ctx.outcome.cache),
      },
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
          ctx.timings.overhead_ttft = gatewayOwnMs(
            ctx,
            ctx.timings.gateway_ttft,
            ctx.timings.provider_ttft,
          );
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
      if (plan && cache && finished && !ctx.outcome.streamFailed) {
        const result = ctx.outcome.guardrails?.schema?.result;
        this.storeAnswer(ctx, cache, plan, spec, {
          content: recorder.content(),
          finishReason: stream.finishReason,
          truncated: truncated !== undefined,
          toolCalls: recorder.toolArguments().length > 0,
          schemaOk: !schema || result === 'valid',
          clientNoStore: clientCache.noStore,
          usage: stream.usage,
        });
      }
      if (storePrompts) setResponsePreview(ctx, recorder.text());
      await iterator.return?.(); // releases the upstream socket if we stopped early
      if (finished && !ctx.outcome.streamFailed) {
        this.offerShadow(req, upstream, spec, storePrompts, {
          content: recorder.content() || null,
          toolCalls: recorder.toolCalls(),
        });
      }
    }
  };

  /**
   * A cache hit (§9): the stored answer in the normal shape, as JSON or as a
   * stream. No provider, no reservation; the only charge is the embedding,
   * if one was made.
   */
  private async sendCached(
    res: Response,
    body: ChatRequest,
    answer: StoredAnswer,
    call: CallContext,
    ctx: RequestContext,
    route: string | undefined,
    schema: Record<string, unknown> | undefined,
    storePrompts: boolean,
  ): Promise<void> {
    Object.assign(ctx.outcome, {
      requestedModel: body.model,
      stream: body.stream === true,
      finishReason: 'stop',
      ...(route && { route }),
    });
    // The entry was valid when stored and the schema is part of its key: checked anyway.
    if (schema) this.setSchema(ctx, this.guardrails.check(schema, answer.content).result, 'none');
    if (storePrompts) setResponsePreview(ctx, answer.content);
    const checked = ctx.outcome.guardrails?.schema;
    const headers = {
      ...cacheHeaders(ctx.outcome.cache),
      'x-tomato-model': answer.model,
      ...guardrailHeaders(ctx),
      ...(checked && !body.stream && { 'x-tomato-schema': checked.result }),
    };

    if (!body.stream) {
      res.set(headers).json(cachedCompletion(answer, call));
      ctx.timings.overhead = gatewayOwnMs(ctx, ctx.elapsed(), 0);
      return;
    }
    const writer = new SseWriter(res, { headers });
    writer.start();
    for (const chunk of cachedChunks(answer, call, body.stream_options?.include_usage === true)) {
      if (writer.closed) {
        writer.end();
        return;
      }
      await writer.send(chunk);
      if (ctx.timings.gateway_ttft === undefined) {
        ctx.timings.gateway_ttft = ctx.elapsed();
        ctx.timings.overhead_ttft = gatewayOwnMs(ctx, ctx.timings.gateway_ttft, 0);
      }
    }
    writer.done();
  }

  /**
   * Offers a served answer for shadow traffic (§11.3), after its response
   * went out. Chaos tests and the eval route are never shadowed: one is a
   * forced failure, the other already compares models.
   */
  private offerShadow(
    req: Request,
    upstream: ChatRequest,
    spec: { provider: string; id: string },
    storePrompts: boolean,
    answer: Answer,
  ): void {
    const shadow = this.shadow;
    const ctx = req.ctx;
    const auth = req.auth;
    if (!shadow || !auth || (ctx.outcome.chaos?.length ?? 0) > 0) return;
    const route = ctx.outcome.route;
    if (route === 'eval') return;
    shadow.offer({
      requestId: ctx.requestId,
      teamId: auth.teamId,
      route,
      policy: this.service.policyFor(auth.teamId, route),
      request: upstream,
      served: {
        provider: spec.provider,
        model: spec.id,
        latencyMs: ctx.timings.provider,
        answer,
        costInr: () => ctx.outcome.billing?.costInr,
      },
      keepPreviews: storePrompts,
    });
  }

  /**
   * After a miss (§9.5): whether the answer may be stored goes into the
   * trace now; the write itself happens in the background.
   */
  private storeAnswer(
    ctx: RequestContext,
    cache: SemanticCache,
    plan: WritePlan,
    spec: { provider: string; id: string },
    answer: Parameters<typeof SemanticCache.rejectionOf>[0] & { usage: Usage | undefined },
  ): void {
    const reason = SemanticCache.rejectionOf(answer);
    ctx.outcome.cache = {
      ...(ctx.outcome.cache ?? { decision: 'miss' }),
      ...(reason
        ? { write: 'rejected' as const, writeReason: reason }
        : { write: 'stored' as const }),
    };
    if (reason || answer.content === null) return;
    cache.store(plan, {
      content: answer.content,
      provider: spec.provider,
      model: spec.id,
      completionTokens: visibleTokens(answer.usage, answer.content),
    });
  }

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

/** Cache-Control: no-cache (do not serve from the cache) and no-store (do not keep the answer). */
function cacheControlOf(req: Request): { noCache: boolean; noStore: boolean } {
  const value = (req.get('cache-control') ?? '').toLowerCase();
  return { noCache: /\bno-cache\b/.test(value), noStore: /\bno-store\b/.test(value) };
}

/** The end user for `user`-scoped caching: OpenAI `user`, else X-Tomato-User (§9.1). */
function endUserOf(body: ChatRequest, req: Request): string | undefined {
  const fromBody = body.user?.trim();
  if (fromBody) return fromBody;
  const header = req.get('x-tomato-user')?.trim();
  if (!header) return undefined;
  if (header.length > 256) {
    throw Errors.invalidRequest(
      'X-Tomato-User must be at most 256 characters.',
      'X-Tomato-User',
      'invalid_header',
    );
  }
  return header;
}

/**
 * Tokens of the visible answer: a client whose output cap is below this
 * gets no hit. Reasoning is not part of what is served. Without usage, the
 * UTF-8 bytes (never fewer than the tokens).
 */
function visibleTokens(usage: Usage | undefined, content: string): number {
  const completion = usage?.completion_tokens;
  if (completion === undefined || !Number.isSafeInteger(completion) || completion < 0) {
    return Buffer.byteLength(content, 'utf8');
  }
  return Math.max(0, completion - (usage?.completion_tokens_details?.reasoning_tokens ?? 0));
}

/**
 * The gateway's own share of `elapsedMs` (G2, §17): what is left after the
 * time spent waiting on providers. That is the chat call (`providerMs`)
 * and every embedding call (`timings.embed`: the semantic cache and the
 * meaning-based topic check), which are provider calls too.
 */
function gatewayOwnMs(ctx: RequestContext, elapsedMs: number, providerMs: number | undefined) {
  return elapsedMs - (providerMs ?? 0) - (ctx.timings.embed ?? 0);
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
