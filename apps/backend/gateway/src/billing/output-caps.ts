import type { ChatRequest, ModelSpec } from '@tomato/providers';

/**
 * Output-token caps (§7.2, §15A).
 *
 * A request's reservation must have a finite output size, so when the client
 * sets no max_tokens we apply a default cap and SEND it upstream: the
 * provider then cannot produce more than we reserved for. The cap is on the
 * whole completion, reasoning ("thinking") tokens included, since providers
 * count those as completion tokens.
 *
 * A cap the client set is never changed.
 */

/** Below this a lowered default cap is not worth trying (too little room to answer). */
export const MIN_LOWERED_CAP = 256;

export interface OutputCapConfig {
  /** DEFAULT_MAX_OUTPUT_TOKENS */
  defaultCap: number;
  /** DEFAULT_MAX_OUTPUT_TOKENS_BY_MODEL: model id -> cap. */
  byModel: Readonly<Record<string, number>>;
}

export class OutputCaps {
  constructor(
    private readonly config: OutputCapConfig,
    catalog: readonly ModelSpec[],
  ) {
    const known = new Set(catalog.map((m) => m.id));
    for (const id of Object.keys(config.byModel)) {
      if (!known.has(id)) {
        throw new Error(`DEFAULT_MAX_OUTPUT_TOKENS_BY_MODEL names unknown model "${id}"`);
      }
    }
  }

  /** The cap applied when the client sets none: the configured one, at most the model's maximum. */
  defaultFor(spec: ModelSpec): number {
    return Math.min(this.config.byModel[spec.id] ?? this.config.defaultCap, spec.maxOutputTokens);
  }
}

/**
 * The client's cap, if any. The validator guarantees that max_tokens and
 * max_completion_tokens agree when both are sent.
 */
export const clientOutputCap = (req: ChatRequest): number | undefined =>
  req.max_completion_tokens ?? req.max_tokens;
