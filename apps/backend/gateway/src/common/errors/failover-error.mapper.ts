import { AppError, Errors } from '@tomato/core';
import { BudgetExceededError } from '../../billing/budget-errors';
import {
  AllProvidersFailedError,
  NoCapableModelError,
  ProvidersRateLimitedError,
} from '../../resilience/failover';

/**
 * 429 for provider capacity. Deliberately a different code from the team's
 * own limits (`rate_limit_exceeded`, `budget_exceeded`): a client must be
 * able to tell "our providers are busy, retry soon" from "you used your
 * quota". Retry-After is whole seconds, at least 1.
 */
export function providersRateLimited(retryAfterMs: number, cause?: unknown): AppError {
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  return new AppError(
    `The upstream AI providers are at capacity (rate limited). This is not your team's rate limit or budget. Retry after ${seconds} s.`,
    {
      status: 429,
      type: 'rate_limit_error',
      code: 'providers_rate_limited',
      headers: { 'Retry-After': String(seconds) },
      cause,
    },
  );
}

/**
 * Failover outcomes as client errors (§6.3, §6.5). The error handler adds
 * the attempt chain (X-Tomato-Attempts), so a client sees exactly what was
 * tried without the body leaking provider details.
 */
export function failoverErrorToAppError(error: unknown): AppError | undefined {
  if (error instanceof BudgetExceededError) {
    return Errors.budgetExceeded(
      "This team's budget does not cover this request for the current period (IST).",
    );
  }
  if (error instanceof ProvidersRateLimitedError) {
    return providersRateLimited(error.retryAfterMs, error);
  }
  if (error instanceof AllProvidersFailedError) {
    return new AppError(
      error.deadlineExceeded
        ? 'No provider answered within the routing deadline.'
        : 'All providers failed for this request.',
      {
        status: 502,
        type: 'provider_error',
        code: 'all_providers_failed',
        cause: error,
      },
    );
  }
  if (error instanceof NoCapableModelError) {
    const reasons = [...new Set(error.skipped.map((s) => s.reason))].join(', ');
    return new AppError(`No available model supports this request (${reasons}).`, {
      status: 400,
      type: 'invalid_request_error',
      code: 'no_capable_model',
      cause: error,
    });
  }
  return undefined;
}
