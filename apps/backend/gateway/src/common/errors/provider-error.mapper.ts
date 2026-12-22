import { AppError } from '@tomato/core';
import type { ProviderError } from '@tomato/providers';
import { RATE_LIMIT_COOLDOWN } from '../../resilience/failover';
import { providersRateLimited } from './failover-error.mapper';

/**
 * Turns a provider failure into the error the client sees. Upstream bodies
 * are never forwarded: they can contain provider account details. The
 * request id in the response header links to the full detail in our logs.
 */
export function providerErrorToAppError(error: ProviderError): AppError {
  const cause = error;
  switch (error.kind) {
    case 'context_length':
      return new AppError('The request exceeds the model context window.', {
        status: 400,
        type: 'invalid_request_error',
        code: 'context_length_exceeded',
        param: 'messages',
        cause,
      });
    case 'bad_request':
      return new AppError(`The provider (${error.provider}) rejected the request as invalid.`, {
        status: 400,
        type: 'invalid_request_error',
        code: 'provider_rejected_request',
        cause,
      });
    case 'rate_limit':
      // Normally turned into ProvidersRateLimitedError by the failover loop;
      // same code and message here so a raw 429 can never look different.
      return providersRateLimited(error.retryAfterMs ?? RATE_LIMIT_COOLDOWN.defaultMs, cause);
    case 'timeout':
      return new AppError('The upstream provider timed out.', {
        status: 504,
        type: 'provider_error',
        code: 'provider_timeout',
        cause,
      });
    default:
      return new AppError('The upstream provider failed.', {
        status: 502,
        type: 'provider_error',
        code: 'provider_unavailable',
        cause,
      });
  }
}
