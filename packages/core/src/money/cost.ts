import { formatDecimal, parseDecimal, rescale } from './decimal';

/**
 * Exact cost of a model call (§7.3).
 *
 * Scales (decimal places), chosen so that no step ever rounds:
 * - prices are USD per 1M tokens with 6 decimals   (numeric(18,6))
 * - the USD->INR rate has 4 decimals               (numeric(12,4))
 * - tokens x price-per-1M / 1,000,000 is a shift of 6 places, so the USD
 *   cost is exact at 6 + 6 = 12 decimals            (numeric(24,12))
 * - USD x rate is exact at 12 + 4 = 16 decimals     (numeric(28,16))
 * The ledger stores these exact figures. Only the Redis budget counters
 * round, to whole micro-rupees, and always up (see toMicroInr).
 */
export const PRICE_SCALE = 6;
export const RATE_SCALE = 4;
export const USD_COST_SCALE = PRICE_SCALE * 2; // 12
export const INR_COST_SCALE = USD_COST_SCALE + RATE_SCALE; // 16
/**
 * Redis budget counters: integer micro-rupees (1 INR = 1e6). Lua does its
 * arithmetic in doubles, exact only below 2^53 (~9e15): in micro-rupees that
 * is ~₹9 billion, above the largest budget we accept (₹1e9).
 */
export const MICRO_INR_SCALE = 6;

/** One price version as stored in platform.provider_pricing. Decimal strings. */
export interface PriceInput {
  inputPer1M: string;
  /** null = no cached-input price: cached tokens are billed at the input price. */
  cachedInputPer1M: string | null;
  /** Reasoning tokens are part of completion tokens and billed at this rate. */
  outputPer1M: string;
  usdInrRate: string;
}

export interface BillableTokens {
  promptTokens: number;
  /** Part of promptTokens served from the provider's cache (0 if not reported). */
  cachedPromptTokens: number;
  completionTokens: number;
}

export interface Cost {
  /** Exact USD at 12 decimals, e.g. "0.000012340000". */
  usd: string;
  /** Exact INR at 16 decimals. */
  inr: string;
  /** The same INR figure as units at INR_COST_SCALE, for further exact math. */
  inrUnits: bigint;
}

const checkCount = (name: string, n: number) => {
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`${name} must be a non-negative integer, got ${n}`);
  }
};

/**
 * (prompt - cached) x input + cached x (cachedInput ?? input) + completion x output,
 * converted at the price version's own USD->INR rate.
 */
export function costOf(price: PriceInput, tokens: BillableTokens): Cost {
  checkCount('promptTokens', tokens.promptTokens);
  checkCount('cachedPromptTokens', tokens.cachedPromptTokens);
  checkCount('completionTokens', tokens.completionTokens);
  if (tokens.cachedPromptTokens > tokens.promptTokens) {
    throw new Error('cachedPromptTokens cannot exceed promptTokens');
  }
  const input = parseDecimal(price.inputPer1M, PRICE_SCALE);
  const cached =
    price.cachedInputPer1M === null ? input : parseDecimal(price.cachedInputPer1M, PRICE_SCALE);
  const output = parseDecimal(price.outputPer1M, PRICE_SCALE);
  const rate = parseDecimal(price.usdInrRate, RATE_SCALE);

  const uncachedPrompt = BigInt(tokens.promptTokens - tokens.cachedPromptTokens);
  const usdUnits =
    uncachedPrompt * input +
    BigInt(tokens.cachedPromptTokens) * cached +
    BigInt(tokens.completionTokens) * output;
  const inrUnits = usdUnits * rate;
  return {
    usd: formatDecimal(usdUnits, USD_COST_SCALE),
    inr: formatDecimal(inrUnits, INR_COST_SCALE),
    inrUnits,
  };
}

/** Exact INR (16 decimals) -> whole micro-rupees, rounded UP so a budget is never undercounted. */
export function toMicroInr(inrUnits: bigint): bigint {
  return rescale(inrUnits, INR_COST_SCALE, MICRO_INR_SCALE, 'up');
}

/** INR price of ONE output token at INR_COST_SCALE (exact). */
export function outputTokenInrUnits(price: PriceInput): bigint {
  return parseDecimal(price.outputPer1M, PRICE_SCALE) * parseDecimal(price.usdInrRate, RATE_SCALE);
}
