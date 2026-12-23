import { hashPassword, verifyPassword } from '@tomato/core';
import type { Queryable } from '@tomato/db';
import { createHash, randomBytes } from 'node:crypto';
import { refundRepository, type CustomerRow } from '../store/refund.repository';

/**
 * Customer sign-in for the chat (§12.3: the customer comes from an
 * authenticated session, never from chat text or tool arguments).
 *
 * - Passwords are scrypt hashes (@tomato/core passwords.ts).
 * - The session cookie holds 32 random bytes; only their SHA-256 is
 *   stored. A fast hash is right here: the token is 256 random bits, so it
 *   cannot be guessed, and a database dump alone cannot sign anyone in.
 * - Signing out deletes the session row: it ends at once, on every device
 *   holding the cookie (a self-contained signed cookie could not be revoked).
 * - An unknown email costs the same scrypt work as a wrong password, so
 *   response times do not reveal which emails have accounts.
 */
export const hashSessionToken = (token: string): string =>
  createHash('sha256').update(token, 'utf8').digest('hex');

/** base64url of 32 bytes. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export class SessionService {
  private dummyHash: Promise<string> | undefined;

  constructor(
    private readonly db: Queryable,
    private readonly ttlMs: number,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async login(
    email: string,
    password: string,
  ): Promise<{ token: string; customer: CustomerRow; expiresAt: Date } | undefined> {
    const found = await refundRepository.customerForLogin(this.db, email.trim().toLowerCase());
    // Same work either way (see above): verify against a throwaway hash.
    this.dummyHash ??= hashPassword(randomBytes(16).toString('hex'));
    const ok = await verifyPassword(password, found?.password_hash ?? (await this.dummyHash));
    if (!found || !ok) return undefined;

    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(this.now().getTime() + this.ttlMs);
    await refundRepository.createSession(this.db, hashSessionToken(token), found.id, expiresAt);
    const { password_hash: _hash, ...customer } = found;
    return { token, customer, expiresAt };
  }

  /** The session's customer, or undefined (no such session, expired, or not a token at all). */
  async customerOf(token: string | undefined): Promise<CustomerRow | undefined> {
    if (!token || !TOKEN_PATTERN.test(token)) return undefined;
    return refundRepository.sessionCustomer(this.db, hashSessionToken(token), this.now());
  }

  async logout(tokenHash: string): Promise<void> {
    await refundRepository.deleteSession(this.db, tokenHash);
  }

  async purgeExpired(): Promise<number> {
    return refundRepository.deleteExpiredSessions(this.db, this.now());
  }
}
