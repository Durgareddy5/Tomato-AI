/**
 * Error types follow the OpenAI error envelope so that official SDKs map them
 * to the right exception classes (docs/ARCHITECTURE.md §15A).
 */
export type OpenAIErrorType =
  | 'invalid_request_error'
  | 'authentication_error'
  | 'permission_error'
  | 'not_found_error'
  | 'rate_limit_error'
  | 'api_error'
  | 'provider_error';

export interface OpenAIErrorBody {
  error: {
    message: string;
    type: OpenAIErrorType;
    param: string | null;
    code: string | null;
  };
}

export interface AppErrorOptions {
  /** HTTP status sent to the client. */
  status: number;
  type: OpenAIErrorType;
  /** Machine-readable code, e.g. `budget_exceeded`. */
  code?: string;
  /** The request field the error is about, if any. */
  param?: string;
  /** Extra response headers, e.g. Retry-After. */
  headers?: Record<string, string>;
  cause?: unknown;
}

/**
 * An error that is safe to show to the client. Anything that is not an
 * AppError is treated as an internal error and its message is never leaked.
 */
export class AppError extends Error {
  readonly status: number;
  readonly type: OpenAIErrorType;
  readonly code: string | null;
  readonly param: string | null;
  readonly headers: Record<string, string>;

  constructor(message: string, options: AppErrorOptions) {
    super(message, { cause: options.cause });
    this.name = 'AppError';
    this.status = options.status;
    this.type = options.type;
    this.code = options.code ?? null;
    this.param = options.param ?? null;
    this.headers = options.headers ?? {};
  }

  toBody(): OpenAIErrorBody {
    return {
      error: { message: this.message, type: this.type, param: this.param, code: this.code },
    };
  }
}

/** Factory helpers for the errors we raise most often. */
export const Errors = {
  invalidRequest: (message: string, param?: string, code = 'invalid_request') =>
    new AppError(message, {
      status: 400,
      type: 'invalid_request_error',
      code,
      ...(param && { param }),
    }),

  unauthorized: (message = 'Invalid or missing API key.') =>
    new AppError(message, { status: 401, type: 'authentication_error', code: 'invalid_api_key' }),

  forbidden: (message = 'You do not have access to this resource.') =>
    new AppError(message, { status: 403, type: 'permission_error', code: 'forbidden' }),

  notFound: (message = 'Not found.', code = 'not_found') =>
    new AppError(message, { status: 404, type: 'not_found_error', code }),

  rateLimited: (message: string, retryAfterSeconds: number) =>
    new AppError(message, {
      status: 429,
      type: 'rate_limit_error',
      code: 'rate_limit_exceeded',
      headers: { 'Retry-After': String(Math.max(1, Math.ceil(retryAfterSeconds))) },
    }),

  /**
   * The team's own budget cannot cover the request (§7.2). No Retry-After:
   * waiting seconds does not fix a used-up budget. `x-should-retry: false`
   * tells the official OpenAI SDKs not to retry it automatically (they
   * retry every 429 by default, twice); the header wins over their rules.
   */
  budgetExceeded: (message = 'Team budget exceeded for the current period.') =>
    new AppError(message, {
      status: 429,
      type: 'rate_limit_error',
      code: 'budget_exceeded',
      headers: { 'x-should-retry': 'false' },
    }),

  /**
   * The budget store (Redis) cannot be reached and this team has a budget:
   * refuse rather than risk overspending it (fail closed, §7.2).
   */
  budgetUnavailable: (retryAfterSeconds = 5) =>
    new AppError(
      "This team's budget cannot be checked right now, so the request was not sent. Retry shortly.",
      {
        status: 503,
        type: 'api_error',
        code: 'budget_unavailable',
        headers: { 'Retry-After': String(Math.max(1, Math.ceil(retryAfterSeconds))) },
      },
    ),

  /** A guardrail refused the request: a blocked topic (§8.3). Never retried. */
  contentPolicyViolation: (message: string) =>
    new AppError(message, {
      status: 400,
      type: 'invalid_request_error',
      code: 'content_policy_violation',
      param: 'messages',
    }),

  internal: (message = 'Internal server error.', cause?: unknown) =>
    new AppError(message, { status: 500, type: 'api_error', code: 'internal_error', cause }),
} as const;

/** Converts any thrown value into a client-safe AppError. */
export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  return Errors.internal(undefined, error);
}
