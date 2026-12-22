import { AppError } from '@tomato/core';
import type { ProviderError } from '@tomato/providers';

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
      return new AppError('The upstream provider is rate limiting. Retry shortly.', {
        status: 429,
        type: 'rate_limit_error',
        code: 'provider_rate_limited',
        headers: {
          'Retry-After': String(Math.max(1, Math.ceil((error.retryAfterMs ?? 1000) / 1000))),
        },
        cause,
      });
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
