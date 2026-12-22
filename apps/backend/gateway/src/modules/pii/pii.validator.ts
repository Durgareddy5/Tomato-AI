import { parseRequest } from '@tomato/core';
import { z } from 'zod';
import { SESSION_ID_PATTERN } from '../../common/middlewares/request-context';

/** Our request ids (`X-Tomato-Request-Id`): `req_` + 32 hex characters. */
const REQUEST_ID = /^req_[0-9a-f]{32}$/;

/**
 * POST /v1/pii/restore (§8.2, pii_mode tokenize_only). The scope is the one
 * the tokens were made in: the conversation (`session_id`, the
 * X-Tomato-Session-Id that was sent) or the single request (`request_id`,
 * from X-Tomato-Request-Id). Exactly one of the two.
 */
const restoreBody = z
  .object({
    text: z.string().min(1).max(200_000),
    session_id: z
      .string()
      .regex(SESSION_ID_PATTERN, 'must be the X-Tomato-Session-Id that was sent')
      .optional(),
    request_id: z.string().regex(REQUEST_ID, 'must be an X-Tomato-Request-Id').optional(),
  })
  .strict()
  .refine((b) => (b.session_id === undefined) !== (b.request_id === undefined), {
    message: 'give exactly one of session_id or request_id',
    path: ['session_id'],
  });

export type RestoreBody = z.infer<typeof restoreBody>;

export const validateRestoreBody = (input: unknown): RestoreBody =>
  parseRequest(restoreBody, input);
