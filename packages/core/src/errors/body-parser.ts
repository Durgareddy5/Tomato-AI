import { AppError, Errors } from './app-error';

/**
 * Maps errors thrown by express.json() (body-parser) to client errors.
 * Lives here, framework-free, so every service's error handler shares it.
 */
export function bodyParserErrorToAppError(error: unknown): AppError | undefined {
  const type = (error as { type?: unknown } | null)?.type;
  switch (type) {
    case 'entity.parse.failed':
      return Errors.invalidRequest('Request body is not valid JSON.', undefined, 'invalid_json');
    case 'entity.too.large':
      return new AppError('Request body is too large.', {
        status: 413,
        type: 'invalid_request_error',
        code: 'request_too_large',
      });
    case 'encoding.unsupported':
    case 'charset.unsupported':
      return Errors.invalidRequest('Unsupported request encoding.');
    default:
      return undefined;
  }
}
