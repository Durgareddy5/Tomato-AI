import { createHash, timingSafeEqual } from 'node:crypto';
import { Errors } from '@tomato/core';
import type { NextFunction, Request, Response } from 'express';

/**
 * Admin API authentication with the ADMIN_TOKEN from the environment.
 * (User logins with roles arrive with the admin UI, Phase 11.)
 *
 * Both sides are hashed first so timingSafeEqual always compares equal
 * lengths: comparison time reveals nothing about the token.
 */
export function requireAdmin(adminToken: string) {
  const expected = createHash('sha256').update(adminToken).digest();
  return (req: Request, _res: Response, next: NextFunction) => {
    const match = /^Bearer\s+(\S+)$/i.exec(req.get('authorization') ?? '');
    const given = createHash('sha256')
      .update(match?.[1] ?? '')
      .digest();
    if (!match || !timingSafeEqual(given, expected))
      throw Errors.unauthorized('Invalid admin token.');
    req.actor = 'admin_token';
    next();
  };
}
