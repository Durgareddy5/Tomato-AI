import { describe, expect, it } from 'vitest';
import { AppError, Errors, toAppError } from './app-error';

describe('AppError', () => {
  it('serialises to the OpenAI error envelope', () => {
    const error = Errors.invalidRequest('messages is required', 'messages');
    expect(error.status).toBe(400);
    expect(error.toBody()).toEqual({
      error: {
        message: 'messages is required',
        type: 'invalid_request_error',
        param: 'messages',
        code: 'invalid_request',
      },
    });
  });

  it('rate limit errors carry Retry-After (rounded up, at least 1 s)', () => {
    expect(Errors.rateLimited('slow down', 0.2).headers['Retry-After']).toBe('1');
    expect(Errors.rateLimited('slow down', 12.1).headers['Retry-After']).toBe('13');
  });

  it('budget errors are 429 with a distinct code', () => {
    const error = Errors.budgetExceeded();
    expect(error.status).toBe(429);
    expect(error.code).toBe('budget_exceeded');
    expect(error.headers).toEqual({ 'x-should-retry': 'false' }); // no Retry-After
  });

  it('budget unavailable (Redis down, fail closed) is a 503 with Retry-After', () => {
    const error = Errors.budgetUnavailable();
    expect([error.status, error.type, error.code]).toEqual([
      503,
      'api_error',
      'budget_unavailable',
    ]);
    expect(error.headers['Retry-After']).toBe('5');
  });
});

describe('toAppError', () => {
  it('passes AppErrors through unchanged', () => {
    const error = Errors.unauthorized();
    expect(toAppError(error)).toBe(error);
  });

  it('never leaks the message of unexpected errors', () => {
    const internal = toAppError(new Error('connection string postgres://secret'));
    expect(internal).toBeInstanceOf(AppError);
    expect(internal.status).toBe(500);
    expect(internal.message).toBe('Internal server error.');
    expect(JSON.stringify(internal.toBody())).not.toContain('secret');
  });
});
