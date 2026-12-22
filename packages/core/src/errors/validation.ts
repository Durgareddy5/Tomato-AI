import type { z } from 'zod';
import { Errors } from './app-error';

/** OpenAI-style param path, e.g. `messages[1].content`. */
export function paramPath(path: readonly PropertyKey[]): string {
  return path
    .map((p, i) => (typeof p === 'number' ? `[${p}]` : `${i === 0 ? '' : '.'}${String(p)}`))
    .join('');
}

/**
 * Validates request input; throws a 400 naming the first failing field.
 * One issue at a time keeps messages readable and matches OpenAI's behaviour.
 */
export function parseRequest<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const param = issue ? paramPath(issue.path) : '';
  throw Errors.invalidRequest(
    issue ? `${param ? `${param}: ` : ''}${issue.message}` : 'Invalid request.',
    param || undefined,
  );
}
