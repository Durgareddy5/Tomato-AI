declare global {
  namespace Express {
    interface Request {
      /** Set by requestLogger() for every request. */
      requestId: string;
      /** Who made an administrative change, for the audit log. */
      actor?: string;
    }
  }
}

export {};
