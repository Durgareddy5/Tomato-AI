import { AppError, Errors, parseRequest } from '@tomato/core';
import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import { z } from 'zod';
import { hashSessionToken, type SessionService } from './session.service';

export interface CookieOptions {
  secure: boolean;
  ttlMs: number;
}

/**
 * With Secure, the `__Host-` prefix: browsers then accept the cookie only
 * from this exact host, over HTTPS, for the whole site (no Domain), so
 * nothing on another subdomain can set or overwrite it.
 */
export const sessionCookieName = (secure: boolean) =>
  secure ? '__Host-tomato_session' : 'tomato_session';

/** One cookie's value from the Cookie header (no dependency for one header). */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

/**
 * HttpOnly: page scripts cannot read it (an XSS cannot steal the session).
 * SameSite=Strict: the browser never sends it on a request started by
 * another site, which, with JSON-only POST bodies (requireJson), closes
 * cross-site request forgery.
 */
function setSessionCookie(res: Response, token: string, o: CookieOptions) {
  const parts = [
    `${sessionCookieName(o.secure)}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${Math.floor(o.ttlMs / 1000)}`,
    ...(o.secure ? ['Secure'] : []),
  ];
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(res: Response, o: CookieOptions) {
  res.setHeader(
    'Set-Cookie',
    `${sessionCookieName(o.secure)}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${o.secure ? '; Secure' : ''}`,
  );
}

/** The signed-in customer, or 401. Sets req.customer: the only customer id handlers use. */
export function requireCustomer(sessions: SessionService, o: CookieOptions): RequestHandler {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const token = readCookie(req.headers.cookie, sessionCookieName(o.secure));
    const customer = await sessions.customerOf(token);
    if (!customer || !token) {
      return next(
        new AppError('Please sign in.', {
          status: 401,
          type: 'authentication_error',
          code: 'not_signed_in',
        }),
      );
    }
    req.customer = customer;
    req.sessionTokenHash = hashSessionToken(token);
    next();
  };
}

/**
 * State-changing requests must be JSON. A cross-site HTML form can only
 * send form encodings, and a cross-site fetch with a JSON body needs a
 * CORS preflight this service never approves.
 */
export const requireJson: RequestHandler = (req, _res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && !req.is('application/json')) {
    return next(
      new AppError('Send a JSON body (Content-Type: application/json).', {
        status: 415,
        type: 'invalid_request_error',
        code: 'unsupported_media_type',
      }),
    );
  }
  next();
};

/** Fixed window per key, in memory: slows password guessing (per IP and per email). */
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

const loginBody = z
  .object({
    email: z.string().trim().min(3).max(254),
    password: z.string().min(1).max(200),
  })
  .strict();

export function authRoutes(
  sessions: SessionService,
  o: CookieOptions & { loginPerMinute: number },
): Router {
  const router = Router();
  const perIp = attemptLimiter(o.loginPerMinute);
  const perEmail = attemptLimiter(o.loginPerMinute);

  router.post('/auth/login', requireJson, async (req, res) => {
    perIp(req.ip ?? 'unknown');
    const body = parseRequest(loginBody, req.body);
    perEmail(body.email.toLowerCase());
    const session = await sessions.login(body.email, body.password);
    if (!session) {
      // One message for both: no hint whether the email has an account.
      throw new AppError('Wrong email or password.', {
        status: 401,
        type: 'authentication_error',
        code: 'invalid_credentials',
      });
    }
    setSessionCookie(res, session.token, o);
    res.json({ customer: { name: session.customer.name, email: session.customer.email } });
  });

  const signedIn = requireCustomer(sessions, o);

  router.post('/auth/logout', requireJson, signedIn, async (req, res) => {
    await sessions.logout(req.sessionTokenHash!);
    clearSessionCookie(res, o);
    res.status(204).end();
  });

  router.get('/auth/me', signedIn, (req, res) => {
    res.json({ customer: { name: req.customer!.name, email: req.customer!.email } });
  });

  return router;
}
