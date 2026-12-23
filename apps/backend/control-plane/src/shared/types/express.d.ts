import type { Principal } from '../../modules/auth/auth.model';

declare global {
  namespace Express {
    interface Request {
      /** Set by requestLogger() for every request. */
      requestId: string;
      /** Who made an administrative change, for the audit log: a user id or 'admin_token'. */
      actor?: string;
      /** Set by the access guards (common/middlewares/access.ts) before any handler runs. */
      principal?: Principal;
      /** The console session's raw cookie token, when signed in with one (for sign-out). */
      sessionToken?: string;
    }
  }
}

export {};
