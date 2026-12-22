import { Errors } from '@tomato/core';
import type {
  CallContext,
  ChatCompletion,
  ChatCompletionChunk,
  ChatRequest,
  ModelSpec,
  ProviderRegistry,
  ProviderStream,
} from '@tomato/providers';
import type { RequestContext } from '../../common/middlewares/request-context';

export interface ResolvedModel {
  spec: ModelSpec;
  /** Why this model: the client named it, asked for auto, or named an unknown one. */
  reason: 'explicit' | 'auto' | 'unknown_model';
}

export interface StartedStream {
  spec: ModelSpec;
  stream: ProviderStream;
  iterator: AsyncIterator<ChatCompletionChunk>;
  /** Already pulled: proves the provider is really answering before we send 200. */
  first: IteratorResult<ChatCompletionChunk>;
}

/**
 * Domain logic of a chat completion, free of HTTP details.
 * Phase 1: resolve the model and call its provider once.
 * Phase 3 replaces `resolveModel` + the single call with the router
 * (policy, eligibility, breaker, fallback chain).
 */
export class ChatService {
  constructor(
    private readonly registry: ProviderRegistry,
    private readonly defaultModel: string,
  ) {}

  resolveModel(requested: string): ResolvedModel {
    const explicit = requested !== 'auto' ? this.registry.catalog.get(requested) : undefined;
    if (explicit) return { spec: explicit, reason: 'explicit' };
    const spec = this.registry.catalog.get(this.defaultModel) ?? this.registry.catalog.list()[0];
    if (!spec) throw Errors.internal('No models are configured.');
    return { spec, reason: requested === 'auto' ? 'auto' : 'unknown_model' };
  }

  async complete(
    req: ChatRequest,
    call: CallContext,
    ctx: RequestContext,
  ): Promise<{ spec: ModelSpec; completion: ChatCompletion; droppedParams: string[] }> {
    const { spec } = this.resolveModel(req.model);
    this.recordTarget(ctx, spec, false);
    const started = performance.now();
    const { completion, droppedParams } = await this.adapterFor(spec).complete(spec, req, call);
    ctx.timings.provider = performance.now() - started;
    ctx.outcome.usage = completion.usage;
    ctx.outcome.finishReason = completion.choices[0]?.finish_reason ?? null;
    return { spec, completion, droppedParams };
  }

  async startStream(
    req: ChatRequest,
    call: CallContext,
    ctx: RequestContext,
  ): Promise<StartedStream> {
    const { spec } = this.resolveModel(req.model);
    this.recordTarget(ctx, spec, true);
    const started = performance.now();
    const stream = await this.adapterFor(spec).stream(spec, req, call);
    const iterator = stream[Symbol.asyncIterator]();
    const first = await iterator.next();
    ctx.timings.provider_ttft = performance.now() - started;
    return { spec, stream, iterator, first };
  }

  private adapterFor(spec: ModelSpec) {
    const adapter = this.registry.get(spec.provider);
    if (!adapter) throw Errors.internal(`Provider ${spec.provider} is not configured.`);
    return adapter;
  }

  private recordTarget(ctx: RequestContext, spec: ModelSpec, stream: boolean) {
    ctx.outcome.provider = spec.provider;
    ctx.outcome.model = spec.id;
    ctx.outcome.stream = stream;
  }
}
