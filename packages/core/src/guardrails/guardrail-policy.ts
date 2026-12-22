/**
 * A team's guardrail policy (docs/ARCHITECTURE.md §8), as the gateway
 * enforces it and the control plane edits it. The bounds match the CHECK
 * constraints in infra/migrations/008_guardrails.sql.
 */

/**
 * What happens to PII the gateway found in a request (§8.2):
 * - `restore`: tokens go upstream; real values are put back in the response.
 * - `mask`: values are replaced for good and nothing is kept.
 * - `tokenize_only`: tokens come back; the client restores them through an
 *   authorized API call.
 */
export const PII_MODES = ['restore', 'mask', 'tokenize_only'] as const;
export type PiiMode = (typeof PII_MODES)[number];

/**
 * The kinds of PII the gateway detects (§8.1). The names appear in tokens
 * (`[PHONE_…]`), traces and the restore audit, whose CHECK lists the same.
 */
export const PII_TYPES = ['PHONE', 'EMAIL', 'AADHAAR', 'PAN'] as const;
export type PiiType = (typeof PII_TYPES)[number];

/** How long the vault keeps a value, in seconds: 1 minute to 7 days. */
export const PII_TTL_SECONDS = { default: 86_400, min: 60, max: 604_800 } as const;

export interface GuardrailPolicy {
  piiMode: PiiMode;
  piiTtlSeconds: number;
  /** Whether sampled, tokenized previews may be kept in traces (§10.1). */
  storePrompts: boolean;
  /** Sorted, as stored; matched against the request (§8.3). */
  blockedTopics: readonly string[];
}

/** A team without a policy row gets exactly the table's defaults. */
export const DEFAULT_GUARDRAILS: GuardrailPolicy = Object.freeze({
  piiMode: 'restore',
  piiTtlSeconds: PII_TTL_SECONDS.default,
  storePrompts: true,
  blockedTopics: Object.freeze([]) as readonly string[],
});

export const isPiiMode = (value: unknown): value is PiiMode =>
  typeof value === 'string' && (PII_MODES as readonly string[]).includes(value);
