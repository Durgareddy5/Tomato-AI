import { pino, type DestinationStream, type Logger, type LoggerOptions } from 'pino';

export type { Logger };

/**
 * Paths that must never appear in logs. pino replaces their values with
 * "[REDACTED]" before a line is written. Prompt and response text is not
 * logged at all; PII inside messages is tokenized by guardrails (§8).
 */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers["x-api-key"]',
  'req.headers.cookie',
  'headers.authorization',
  'authorization',
  'apiKey',
  'api_key',
  '*.apiKey',
  '*.api_key',
  'password',
  '*.password',
  'token',
  '*.token',
  'secret',
  '*.secret',
] as const;

export interface CreateLoggerOptions {
  service: string;
  level?: string;
  /** Human-readable output for local development. */
  pretty?: boolean;
  /** Custom destination (used by tests to capture output). */
  destination?: DestinationStream;
}

/**
 * Structured JSON logger.
 * - Writes through a pino transport (a worker thread), so logging never blocks
 *   the event loop on the hot path (§5.2).
 * - Every line carries the service name, so logs from all services can be
 *   collected together and still filtered.
 */
export function createLogger(options: CreateLoggerOptions): Logger {
  const base: LoggerOptions = {
    level: options.level ?? 'info',
    base: { service: options.service },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: [...REDACT_PATHS], censor: '[REDACTED]' },
    formatters: {
      level: (label) => ({ level: label }),
    },
  };

  if (options.destination) {
    return pino(base, options.destination);
  }

  const transport = options.pretty
    ? pino.transport({
        target: 'pino-pretty',
        options: { colorize: true, translateTime: 'SYS:HH:MM:ss.l' },
      })
    : pino.transport({ target: 'pino/file', options: { destination: 1 } });

  return pino(base, transport);
}
