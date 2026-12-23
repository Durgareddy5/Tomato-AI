import { Errors } from '@tomato/core';
import type { NextFunction, Request, Response } from 'express';

/**
 * Fixed-window limit per client IP, in memory. Used only for the
 * unauthenticated evaluator hooks, so nobody can create teams in a loop.
 * (Per-team API rate limits live in the gateway, in Redis, Phase 4.)
 */
export function limitPerIp(perMinute: number, now: () => number = Date.now) {
  const windows = new Map<string, { start: number; count: number }>();
  return (req: Request, _res: Response, next: NextFunction) => {
    const t = now();
    const key = req.ip ?? 'unknown';
    let w = windows.get(key);
    if (!w || t - w.start >= 60_000) {
      if (windows.size > 10_000) windows.clear(); // bound memory
      w = { start: t, count: 0 };
      windows.set(key, w);
    }
    w.count++;
    if (w.count > perMinute) {
      throw Errors.rateLimited(
        'Too many requests to evaluator hooks.',
        (w.start + 60_000 - t) / 1000,
      );
    }
    next();
  };
}

/**
 * Fixed window per key, in memory: slows password guessing. Called with
 * the client IP and with the email, so neither one IP nor one account can
 * be tried more than `perMinute` times a minute.
 */
export function attemptLimiter(perMinute: number, now: () => number = Date.now) {
  const windows = new Map<string, { start: number; count: number }>();
  return (key: string) => {
    const t = now();
    let w = windows.get(key);
    if (!w || t - w.start >= 60_000) {
      if (windows.size > 10_000) windows.clear(); // bound memory
      w = { start: t, count: 0 };
      windows.set(key, w);
    }
    w.count += 1;
    if (w.count > perMinute) {
      throw Errors.rateLimited(
        'Too many sign-in attempts. Try again in a minute.',
        (w.start + 60_000 - t) / 1000,
      );
    }
  };
}
