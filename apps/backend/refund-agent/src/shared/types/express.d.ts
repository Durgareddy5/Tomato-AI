import type { CustomerRow } from '../../modules/store/refund.repository';

declare global {
  namespace Express {
    interface Request {
      /** Set by the request logger for every request. */
      requestId: string;
      /** The signed-in customer (requireCustomer). The only source of a customer id. */
      customer?: CustomerRow;
      /** The session token's hash, for sign-out. */
      sessionTokenHash?: string;
    }
  }
}

export {};
