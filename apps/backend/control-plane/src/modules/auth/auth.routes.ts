import { AppError, parseRequest } from '@tomato/core';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { adminCookieName, readCookie, type AccessGuards } from '../../common/middlewares/access';
import { attemptLimiter } from '../../common/middlewares/rate-limit';
import { isPlatformAdmin } from './auth.model';
import type { AdminSessionService } from './session.service';

export interface SessionCookieOptions {
  secure: boolean;
  ttlMs: number;
  loginPerMinute: number;
}

const loginBody = z
  .object({
    email: z.string().trim().min(3).max(254),
    password: z.string().min(1).max(200),
  })
  .strict();

/**
 * HttpOnly: page scripts cannot read it (an XSS cannot steal the session).
 * SameSite=Strict: never sent on a request another site starts.
 */
function setSessionCookie(res: Response, token: string, o: SessionCookieOptions) {
  res.setHeader(
    'Set-Cookie',
    [
      `${adminCookieName(o.secure)}=${token}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Strict',
      `Max-Age=${Math.floor(o.ttlMs / 1000)}`,
      ...(o.secure ? ['Secure'] : []),
    ].join('; '),
  );
}

function clearSessionCookie(res: Response, o: SessionCookieOptions) {
  res.setHeader(
    'Set-Cookie',
    `${adminCookieName(o.secure)}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${o.secure ? '; Secure' : ''}`,
  );
}

const unsupportedMedia = () =>
  new AppError('Send a JSON body (Content-Type: application/json).', {
    status: 415,
    type: 'invalid_request_error',
    code: 'unsupported_media_type',
  });

/** POST /api/auth/login, POST /api/auth/logout, GET /api/auth/me. */
export function authRoutes(
  sessions: AdminSessionService,
  access: AccessGuards,
  o: SessionCookieOptions,
): Router {
  const router = Router();
  const perIp = attemptLimiter(o.loginPerMinute);
  const perEmail = attemptLimiter(o.loginPerMinute);

  router.post('/auth/login', async (req: Request, res: Response) => {
    if (!req.is('application/json')) throw unsupportedMedia();
    perIp(req.ip ?? 'unknown');
    const body = parseRequest(loginBody, req.body);
    perEmail(body.email.toLowerCase());
    const session = await sessions.login(body.email, body.password);
    if (!session) {
      // One message for both cases: no hint whether the email has an account.
      throw new AppError('Wrong email or password.', {
        status: 401,
        type: 'authentication_error',
        code: 'invalid_credentials',
      });
    }
    setSessionCookie(res, session.token, o);
    res.json(await describe(sessions, (await sessions.principalOf(session.token))!));
  });

  // No guard: signing out must work with an expired session too.
  router.post('/auth/logout', async (req: Request, res: Response) => {
    if (!req.is('application/json')) throw unsupportedMedia();
    const token = readCookie(req.headers.cookie, adminCookieName(o.secure));
    if (token) await sessions.logout(token);
    clearSessionCookie(res, o);
    res.status(204).end();
  });

  router.get('/auth/me', access.signedIn, async (req: Request, res: Response) => {
    const p = req.principal!;
    if (p.kind === 'admin_token') {
      res.json({ user: null, admin_token: true, platform_admin: true, teams: [] });
      return;
    }
    res.json(await describe(sessions, p));
  });

  return router;
}

async function describe(
  sessions: AdminSessionService,
  p: NonNullable<Awaited<ReturnType<AdminSessionService['principalOf']>>>,
) {
  const teams = await sessions.memberships(p.userId);
  return {
    user: { id: p.userId, email: p.email, name: p.name },
    admin_token: false,
    platform_admin: isPlatformAdmin(p),
    teams: teams.map((t) => ({
      id: t.team_id,
      name: t.team_name,
      status: t.team_status,
      role: t.role,
    })),
  };
}
