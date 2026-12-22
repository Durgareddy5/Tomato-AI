import type { TraceEvent } from '@tomato/core';

/**
 * Which traces keep their content previews (§10.5): always errors,
 * fallbacks and slow requests (provider time above the model's rolling
 * p95), and a random share (10% by default) of the rest. The team's
 * store_prompts setting is checked before this: without it there is no
 * preview to keep.
 */
export interface PreviewSamplerOptions {
  /** The model's rolling p95 (ms) for this kind of request, when known. */
  p95: (model: { provider: string; id: string }, kind: 'ttft' | 'total') => number | undefined;
  rate?: number;
  random?: () => number;
}

export type SampledFields = Pick<
  TraceEvent,
  'status' | 'fallback' | 'provider' | 'model' | 'stream' | 'providerMs'
>;

export class PreviewSampler {
  private readonly rate: number;
  private readonly random: () => number;

  constructor(private readonly options: PreviewSamplerOptions) {
    this.rate = options.rate ?? 0.1;
    this.random = options.random ?? Math.random;
  }

  keep(event: SampledFields): boolean {
    if (event.status !== 'success' || event.fallback) return true;
    if (event.provider && event.model && event.providerMs !== undefined) {
      const p95 = this.options.p95(
        { provider: event.provider, id: event.model },
        event.stream ? 'ttft' : 'total',
      );
      if (p95 !== undefined && event.providerMs > p95) return true;
    }
    return this.random() < this.rate;
  }
}

/** Keeps every preview (tests, and the evaluation deployment if it asks for it). */
export const KEEP_ALL_PREVIEWS = new PreviewSampler({ p95: () => undefined, rate: 1 });
