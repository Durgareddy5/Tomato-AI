import type { AuthContext } from '../../modules/auth/auth.model';
import type { RequestContext } from '../../common/middlewares/request-context';

declare global {
  namespace Express {
    interface Request {
      /** Set by requestContext() for every request. */
      ctx: RequestContext;
      /** Set by requireApiKey() on authenticated routes. */
      auth?: AuthContext;
    }
  }
}

export {};
