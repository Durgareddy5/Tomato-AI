import { AppError, Errors } from '@tomato/core';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  allows,
  actorId,
  isPlatformAdmin,
  teamAccess,
  type Access,
  type Principal,
} from '../../modules/auth/auth.model';
import type { AdminSessionService } from '../../modules/auth/session.service';

/**
 * Authentication and authorization of every control-plane route (§20).
 *
 * Two ways in:
 * - `Authorization: Bearer <ADMIN_TOKEN>`: scripts and curl. A wrong token
 *   is a 401; there is no fallback to the cookie, so a script never acts
 *   as whoever happens to be signed in.
 * - The console's session cookie (HttpOnly, SameSite=Strict). State-changing
 *   requests must also be JSON: a cross-site form cannot send JSON, and a
 *   cross-site fetch with a JSON body needs a CORS preflight we never
 *   approve. Together they close cross-site request forgery.
 *
 * Guards are per route (not router.use), so an unknown /api/* path stays 404.
 */

/**
 * With Secure, the `__Host-` prefix: the browser accepts the cookie only
 * from this exact host, over HTTPS, for the whole site. Its own name: the
 * refund chat's cookie lives on the same host behind Caddy (§2).
 */
export const adminCookieName = (secure: boolean) =>
  secure ? '__Host-tomato_admin' : 'tomato_admin';

/** One cookie's value from the Cookie header (no dependency for one header). */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

export interface AccessOptions {
  adminToken: string;
  /** Without it only the admin token is accepted (tests of other modules). */
  sessions?: AdminSessionService;
  cookieSecure: boolean;
  /** The team of an API key, for routes addressed by key id. */
  keyTeam?: (keyId: string) => Promise<string | undefined>;
}

const notSignedIn = () =>
  new AppError('Please sign in.', {
    status: 401,
    type: 'authentication_error',
    code: 'not_signed_in',
  });

const forbidden = (message: string, code: string) =>
  new AppError(message, { status: 403, type: 'permission_error', code });

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const uuid = z.uuid();

/** Throws unless the principal has `needed` on the team. */
export function assertTeam(p: Principal, teamId: string, needed: Access): void {
  const granted = teamAccess(p, teamId);
  if (!granted) throw forbidden('You are not a member of this team.', 'not_a_member');
  if (!allows(granted, needed)) {
    throw forbidden('Your role on this team can view, not change.', 'read_only_role');
  }
}

export function assertPlatformAdmin(p: Principal): void {
  if (!isPlatformAdmin(p)) {
    throw forbidden('Only platform admins can do this.', 'platform_admin_only');
  }
}

/** The authenticated principal: set by every guard before the handler runs. */
export function principalOf(req: Request): Principal {
  if (!req.principal) throw notSignedIn();
  return req.principal;
}

export function createAccess(o: AccessOptions) {
  const expected = createHash('sha256').update(o.adminToken).digest();
  const cookieName = adminCookieName(o.cookieSecure);

  async function identify(req: Request): Promise<void> {
    if (req.principal) return;
    const header = req.get('authorization');
    if (header !== undefined) {
      // Both sides hashed: timingSafeEqual compares equal lengths, so
      // comparison time reveals nothing about the token.
      const match = /^Bearer\s+(\S+)$/i.exec(header);
      const given = createHash('sha256')
        .update(match?.[1] ?? '')
        .digest();
      if (!match || !timingSafeEqual(given, expected)) {
        throw Errors.unauthorized('Invalid admin token.');
      }
      req.principal = { kind: 'admin_token' };
    } else {
      const token = readCookie(req.headers.cookie, cookieName);
      const principal = token ? await o.sessions?.principalOf(token) : undefined;
      if (!principal || !token) throw notSignedIn();
      if (!SAFE_METHODS.has(req.method) && !req.is('application/json')) {
        throw new AppError('Send a JSON body (Content-Type: application/json).', {
          status: 415,
          type: 'invalid_request_error',
          code: 'unsupported_media_type',
        });
      }
      req.principal = principal;
      req.sessionToken = token;
    }
    req.actor = actorId(req.principal);
  }

  const guard =
    (check: (req: Request, p: Principal) => void | Promise<void>): RequestHandler =>
    async (req: Request, _res: Response, next: NextFunction) => {
      await identify(req);
      await check(req, req.principal!);
      next();
    };

  /** The `:id` path parameter as a team id; anything else cannot exist (404). */
  const teamParam = (req: Request): string => {
    const parsed = uuid.safeParse(req.params['id']);
    if (!parsed.success) throw Errors.notFound('Team not found.', 'team_not_found');
    return parsed.data;
  };

  return {
    /** Any signed-in user or the admin token. */
    signedIn: guard(() => {}),
    /** Platform admins and the admin token. */
    platform: guard((_req, p) => assertPlatformAdmin(p)),
    /** `needed` on the team in the `:id` path parameter. */
    team: (needed: Access) => guard((req, p) => assertTeam(p, teamParam(req), needed)),
    /** `needed` on the team that owns the API key in `:id`. */
    keyTeam: (needed: Access) =>
      guard(async (req, p) => {
        const parsed = uuid.safeParse(req.params['id']);
        const teamId = parsed.success ? await o.keyTeam?.(parsed.data) : undefined;
        if (!teamId) throw Errors.notFound('API key not found.', 'api_key_not_found');
        assertTeam(p, teamId, needed);
      }),
    /**
     * Reads filtered by `?team_id=`: platform admins may leave it out (all
     * teams); a team member must name a team they can read.
     */
    teamQuery: guard((req, p) => {
      if (isPlatformAdmin(p)) return;
      const raw = req.query['team_id'];
      const parsed = uuid.safeParse(raw);
      if (!parsed.success) {
        throw Errors.invalidRequest('team_id: required, the id of one of your teams.', 'team_id');
      }
      assertTeam(p, parsed.data, 'read');
    }),
  };
}

export type AccessGuards = ReturnType<typeof createAccess>;
