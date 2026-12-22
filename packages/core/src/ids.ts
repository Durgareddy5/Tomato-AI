import { randomBytes } from 'node:crypto';
import { v7 as uuidv7 } from 'uuid';

/**
 * UUID v7 for database ids: globally unique like v4, but time-ordered,
 * so B-tree inserts stay sequential and efficient (docs/ARCHITECTURE.md §13.8).
 */
export const newId = (): string => uuidv7();

/** OpenAI-style ids, e.g. `chatcmpl-…` and `call_…`. */
export const newCompletionId = (): string => `chatcmpl-${randomBytes(12).toString('base64url')}`;
export const newToolCallId = (): string => `call_${randomBytes(12).toString('base64url')}`;

/** Request id returned in `X-Tomato-Request-Id`. */
export const newRequestId = (): string => `req_${uuidv7().replaceAll('-', '')}`;
