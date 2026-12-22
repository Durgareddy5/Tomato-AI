import {
  costOf,
  INR_COST_SCALE,
  MICRO_INR_SCALE,
  outputTokenInrUnits,
  toMicroInr,
  type PriceInput,
} from '@tomato/core';
import type { ChatRequest, ModelSpec } from '@tomato/providers';
import { clientOutputCap, MIN_LOWERED_CAP, type OutputCaps } from './output-caps';

/**
 * Which route candidates the team can afford, and with what output cap
 * (§7.2). Pure: the caller supplies the remaining budget it read from Redis.
 *
 * 1. Full cap first: every candidate that fits with its full cap (the
 *    client's max_tokens, or our default), in route order.
 * 2. Then the rest, with the default cap lowered to what still fits, if
 *    that is at least MIN_LOWERED_CAP. Only when the client set no cap: a
 *    client's max_tokens is never changed.
 * A candidate that fits in neither pass is skipped. If none fits, the
 * request gets 429 budget_exceeded.
 *
 * The reservation is sized at the full input price: cached-token discounts
 * are only known after the call, and the reservation must not be too small.
 */

/** What is left of the team's budget: the tightest of its periods. null = no limit. */
export interface BudgetHeadroom {
  microInr: bigint | null;
  tokens: number | null;
}

export type CapSource = 'client' | 'default' | 'lowered';

export interface AffordableAttempt {
  spec: ModelSpec;
  /** Sent upstream as max_completion_tokens. */
  maxTokens: number;
  capSource: CapSource;
  reserveMicroInr: bigint;
  /** Input upper bound + maxTokens. */
  reserveTokens: number;
}

export interface AffordabilityPlan {
  /** In the order to try them: full-cap fits first, then lowered ones. */
  attempts: AffordableAttempt[];
  unaffordable: ModelSpec[];
}

export interface AffordabilityInput {
  candidates: readonly ModelSpec[];
  request: ChatRequest;
  /** From inputTokenUpperBound. */
  inputTokens: number;
  headroom: BudgetHeadroom;
  caps: OutputCaps;
  priceOf: (spec: ModelSpec) => PriceInput;
}

const MICRO_TO_COST_UNITS = 10n ** BigInt(INR_COST_SCALE - MICRO_INR_SCALE);

export function planAffordable(input: AffordabilityInput): AffordabilityPlan {
  const { headroom, inputTokens } = input;
  const clientCap = clientOutputCap(input.request);

  const reservation = (price: PriceInput, maxTokens: number) =>
    toMicroInr(
      costOf(price, {
        promptTokens: inputTokens,
        cachedPromptTokens: 0,
        completionTokens: maxTokens,
      }).inrUnits,
    );

  const fits = (reserveMicroInr: bigint, reserveTokens: number) =>
    (headroom.microInr === null || reserveMicroInr <= headroom.microInr) &&
    (headroom.tokens === null || reserveTokens <= headroom.tokens);

  // A used-up budget serves nothing, not even a free model: the clear rule
  // is "over budget = 429", whatever the next request would cost.
  if (
    (headroom.microInr !== null && headroom.microInr <= 0n) ||
    (headroom.tokens !== null && headroom.tokens <= 0)
  ) {
    return { attempts: [], unaffordable: [...input.candidates] };
  }

  const full: AffordableAttempt[] = [];
  const lowered: AffordableAttempt[] = [];
  const unaffordable: ModelSpec[] = [];

  for (const spec of input.candidates) {
    const price = input.priceOf(spec);
    const cap = clientCap ?? input.caps.defaultFor(spec);
    const reserveMicroInr = reservation(price, cap);
    if (fits(reserveMicroInr, inputTokens + cap)) {
      full.push({
        spec,
        maxTokens: cap,
        capSource: clientCap === undefined ? 'default' : 'client',
        reserveMicroInr,
        reserveTokens: inputTokens + cap,
      });
      continue;
    }
    const room = clientCap === undefined ? largestCap(price, cap) : 0;
    if (room >= MIN_LOWERED_CAP) {
      lowered.push({
        spec,
        maxTokens: room,
        capSource: 'lowered',
        reserveMicroInr: reservation(price, room),
        reserveTokens: inputTokens + room,
      });
    } else {
      unaffordable.push(spec);
    }
  }
  return { attempts: [...full, ...lowered], unaffordable };

  /** The largest cap <= upTo that fits the headroom (may be below MIN_LOWERED_CAP, even negative). */
  function largestCap(price: PriceInput, upTo: number): number {
    let cap = upTo;
    if (headroom.tokens !== null) cap = Math.min(cap, headroom.tokens - inputTokens);
    if (headroom.microInr !== null) {
      // ceil(x / 10^10) <= H  <=>  x <= H * 10^10, for whole micro-rupees H.
      const limit = headroom.microInr * MICRO_TO_COST_UNITS;
      const inputCost = costOf(price, {
        promptTokens: inputTokens,
        cachedPromptTokens: 0,
        completionTokens: 0,
      }).inrUnits;
      const perToken = outputTokenInrUnits(price);
      if (inputCost > limit) return -1;
      if (perToken > 0n) {
        const byInr = (limit - inputCost) / perToken; // both >= 0: truncation is floor
        if (byInr < BigInt(cap)) cap = Number(byInr);
      }
    }
    return cap;
  }
}
