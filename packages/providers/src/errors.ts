import type { ProviderName } from './types';

/**
 * Every provider failure is classified into one of these kinds (§6.4). The
 * kind, not the HTTP status, drives what the router does next.
 *
 * | kind           | try another provider? | counts toward breaker? |
 * |----------------|-----------------------|------------------------|
 * | rate_limit     | yes                   | no  (quota, not health)|
 * | server         | yes                   | yes                    |
 * | timeout        | yes                   | yes                    |
 * | network        | yes                   | yes                    |
 * | model_output   | yes                   | no  (model, not infra) |
 * | unavailable    | yes                   | no  (model removed)    |
 * | auth           | yes                   | no  (our key, alert)   |
 * | context_length | no  (same input fails)| no                     |
 * | bad_request    | no  (client's fault)  | no                     |
 */
export type ProviderErrorKind =
  | 'rate_limit'
  | 'server'
  | 'timeout'
  | 'network'
  | 'model_output'
  | 'unavailable'
  | 'auth'
  | 'context_length'
  | 'bad_request';

const RETRYABLE: ReadonlySet<ProviderErrorKind> = new Set([
  'rate_limit',
  'server',
  'timeout',
  'network',
  'model_output',
  'unavailable',
  'auth',
]);

const BREAKER: ReadonlySet<ProviderErrorKind> = new Set(['server', 'timeout', 'network']);

export interface ProviderErrorOptions {
  provider: ProviderName;
  kind: ProviderErrorKind;
  status?: number;
  retryAfterMs?: number;
  /** Raw upstream body, truncated. For logs only, never sent to the client. */
  upstreamBody?: string;
  /** True when the error came from the chaos header, not the provider. */
  injected?: boolean;
  cause?: unknown;
}

export class ProviderError extends Error {
  readonly provider: ProviderName;
  readonly kind: ProviderErrorKind;
  readonly status: number | undefined;
  readonly retryAfterMs: number | undefined;
  readonly upstreamBody: string | undefined;
  readonly injected: boolean;

  constructor(message: string, options: ProviderErrorOptions) {
    super(message, { cause: options.cause });
    this.name = 'ProviderError';
    this.provider = options.provider;
    this.kind = options.kind;
    this.status = options.status;
    this.retryAfterMs = options.retryAfterMs;
    this.upstreamBody = options.upstreamBody;
    this.injected = options.injected ?? false;
  }

  /** May the router try the next candidate provider? */
  get retryable(): boolean {
    return RETRYABLE.has(this.kind);
  }

  /** Does this failure say something about the provider's health? */
  get countsTowardBreaker(): boolean {
    return BREAKER.has(this.kind);
  }
}

const MAX_BODY_IN_LOGS = 500;

/** Classifies a non-2xx upstream response. */
export function classifyHttpError(
  provider: ProviderName,
  status: number,
  body: string,
  retryAfterHeader?: string | null,
): ProviderError {
  const lower = body.toLowerCase();
  const upstreamBody = body.slice(0, MAX_BODY_IN_LOGS);
  const base = { provider, status, upstreamBody };

  let kind: ProviderErrorKind;
  if (status === 429) kind = 'rate_limit';
  else if (status === 401 || status === 403) kind = 'auth';
  else if (status === 404) kind = 'unavailable';
  else if (status === 408 || status === 504) kind = 'timeout';
  else if (status >= 500) kind = 'server';
  // Gemini reports a bad API key as 400 INVALID_ARGUMENT, not 401: "Please pass
  // a valid API key" (AIza keys), "Invalid Auth key." (AQ. keys), or
  // API_KEY_INVALID (native API). The fault is our key, not the client's
  // request, so it is auth: another provider can still answer.
  else if (
    status === 400 &&
    /pass a valid api key|invalid auth key|api key not valid|api_key_invalid/.test(lower)
  )
    kind = 'auth';
  else if (
    /context[_ ]length|context window|too many tokens|maximum context|token limit/.test(lower)
  )
    kind = 'context_length';
  // Groq returns 400 tool_use_failed when the model produced malformed output.
  // That is the model's fault, so another model may well succeed.
  else if (lower.includes('tool_use_failed') || lower.includes('failed_generation'))
    kind = 'model_output';
  else kind = 'bad_request';

  return new ProviderError(`${provider} returned HTTP ${status} (${kind})`, {
    ...base,
    kind,
    ...(kind === 'rate_limit' && { retryAfterMs: parseRetryAfter(retryAfterHeader) }),
  });
}

/**
 * Retry-After is either delta-seconds or an HTTP date (RFC 9110).
 * - Groq documents it on 429 as seconds, e.g. `retry-after: 2`
 *   (console.groq.com/docs/rate-limits); decimals are accepted too.
 * - Gemini documents no wait time at all (only "retry with exponential
 *   backoff"), so for Gemini this usually returns undefined and the gateway's
 *   default wait applies.
 * Anything else (blank, negative, junk) is "no wait given", never "retry now".
 */
export function parseRetryAfter(value: string | null | undefined): number | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text) * 1000;
  // An HTTP date always names a month; this keeps V8's lenient Date.parse
  // from reading things like "-1" as a date.
  if (!/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b/.test(text)) return undefined;
  const date = Date.parse(text);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

const NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** Classifies a thrown error (socket error, abort, timeout). */
export function classifyThrown(provider: ProviderName, error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  const code = (error as { code?: string } | null)?.code;
  if (code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT') {
    return new ProviderError(`${provider} timed out (${code})`, {
      provider,
      kind: 'timeout',
      cause: error,
    });
  }
  if (code && NETWORK_CODES.has(code)) {
    return new ProviderError(`${provider} network error (${code})`, {
      provider,
      kind: 'network',
      cause: error,
    });
  }
  return new ProviderError(`${provider} request failed`, {
    provider,
    kind: 'network',
    cause: error,
  });
}
