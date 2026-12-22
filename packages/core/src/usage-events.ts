import { z } from 'zod';

/**
 * Gateway -> ledger writer, over the Redis stream `usage` (§7.2, §13.7).
 *
 * The budget scripts append these IN THE SAME Lua call that changes the
 * counters, so the stream is an exact journal of the counters: an event
 * exists if and only if the change happened (a refused reserve or a
 * duplicate settle writes nothing). Unlike traces, these are never sampled
 * or dropped; the ledger writer trims entries only after acknowledging them.
 *
 * Each stream entry has one field, `e`, holding the event as JSON. Amounts
 * are decimal strings (exact; JSON numbers are doubles).
 */
export const USAGE_STREAM = 'usage';
export const USAGE_EVENT_FIELD = 'e';
export const USAGE_EVENT_VERSION = 1;

const digits = z.string().regex(/^\d+$/, 'a non-negative integer as a string');
const decimal = z.string().regex(/^\d+(\.\d+)?$/, 'a non-negative decimal as a string');
const count = z.number().int().nonnegative();
const epochMs = z.number().int().positive();

const base = {
  v: z.literal(USAGE_EVENT_VERSION),
  requestId: z.string().min(1).max(128),
  teamId: z.uuid(),
  /** When the store applied the change. */
  atMs: epochMs,
};

/** What a served request (or its embedding call) cost: one `usage_ledger` row. */
export const usageChargeSchema = z
  .object({
    provider: z.string().min(1),
    model: z.string().min(1),
    pricingId: z.uuid(),
    usdInrRate: decimal,
    promptTokens: count,
    cachedTokens: count,
    completionTokens: count,
    reasoningTokens: count,
    costUsd: decimal,
    costInr: decimal,
    /** Provider usage was missing (e.g. a client disconnect): an o200k estimate. */
    estimated: z.boolean(),
  })
  .refine((c) => c.cachedTokens <= c.promptTokens, 'cachedTokens exceeds promptTokens')
  .refine(
    (c) => c.reasoningTokens <= c.completionTokens,
    'reasoningTokens exceeds completionTokens',
  );

export const usageEventSchema = z.discriminatedUnion('type', [
  /** A reservation was set (first attempt) or replaced (a fallback). */
  z.object({
    ...base,
    type: z.literal('reserve'),
    keyId: z.uuid(),
    microInr: digits,
    tokens: count,
    expiresAtMs: epochMs,
  }),
  /**
   * Settled once: the reservation (if any) released and `microInr`/`tokens`
   * added to the period counters. `charge` is absent when nothing was served.
   */
  z.object({
    ...base,
    type: z.literal('settle'),
    keyId: z.uuid(),
    /** Admission time: the ledger row's created_at, so it lands in the right period. */
    requestAtMs: epochMs,
    /**
     * Whether this request held a reservation (teams without a budget reserve
     * nothing). Lets the writer tell "no reservation" from "its reserve event
     * has not been processed yet" when entries arrive out of order.
     */
    reserved: z.boolean(),
    microInr: digits,
    tokens: count,
    charge: usageChargeSchema.optional(),
    /**
     * The request's embedding call (semantic cache, topic check): a second
     * ledger row, of kind `embedding`. Its cost is part of `microInr` and its
     * tokens of `tokens`, so the counters move once, by the total.
     */
    embedding: usageChargeSchema.optional(),
  }),
  /** A reservation outlived its TTL (the gateway died mid-request) and was released. */
  z.object({ ...base, type: z.literal('expire') }),
]);

export type UsageEvent = z.infer<typeof usageEventSchema>;
export type UsageCharge = z.infer<typeof usageChargeSchema>;

export const encodeUsageEvent = (event: UsageEvent): string => JSON.stringify(event);

/** undefined if the entry is not a valid event (the writer dead-letters it). */
export function parseUsageEvent(raw: string): UsageEvent | undefined {
  try {
    const result = usageEventSchema.safeParse(JSON.parse(raw));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}
