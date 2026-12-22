import { Errors } from '@tomato/core';
import type { ProviderName } from '@tomato/providers';
import type { Request } from 'express';
import { NO_CHAOS, parseChaosHeader, type ChaosSpec } from '../../resilience/chaos';

/** Gateway-specific request headers that steer routing (§6.2, §6.7, §11.2). */
export interface RoutingHeaders {
  /** X-Tomato-Route: picks a team's per-route policy, e.g. `refund-agent`. */
  route: string | undefined;
  /** X-Tomato-Fallback: off. Only the first choice is served (eval runs). */
  pinned: boolean;
  chaos: ChaosSpec;
}

export interface RoutingHeaderOptions {
  chaosEnabled: boolean;
  /** Provider names chaos may target: exactly what GET /api/eval/providers lists. */
  chaosProviders: readonly ProviderName[];
}

/** Same characters a route name may have in the admin UI; also keeps logs clean. */
const ROUTE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function parseRoutingHeaders(req: Request, options: RoutingHeaderOptions): RoutingHeaders {
  const rawRoute = req.get('x-tomato-route')?.trim();
  if (rawRoute !== undefined && rawRoute !== '' && !ROUTE_PATTERN.test(rawRoute)) {
    throw Errors.invalidRequest(
      'X-Tomato-Route must be 1-64 characters: letters, digits, ".", "_" or "-".',
      'X-Tomato-Route',
      'invalid_header',
    );
  }

  const fallback = req.get('x-tomato-fallback')?.trim().toLowerCase();
  if (fallback !== undefined && fallback !== '' && fallback !== 'on' && fallback !== 'off') {
    throw Errors.invalidRequest(
      'X-Tomato-Fallback must be "on" or "off".',
      'X-Tomato-Fallback',
      'invalid_header',
    );
  }

  // When the flag is off the header is ignored entirely, as if never sent.
  const chaosHeader = options.chaosEnabled ? req.get('x-tomato-chaos') : undefined;

  return {
    route: rawRoute || undefined,
    pinned: fallback === 'off',
    chaos: chaosHeader ? parseChaosHeader(chaosHeader, options.chaosProviders) : NO_CHAOS,
  };
}
