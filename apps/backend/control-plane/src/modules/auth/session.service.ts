import { hashPassword, verifyPassword } from '@tomato/core';
import type { Queryable } from '@tomato/db';
import { createHash, randomBytes } from 'node:crypto';
import type { Principal, TeamRole } from './auth.model';
import { authRepository } from './auth.repository';

/**
 * Admin console sign-in (§20).
 *
 * - Passwords are scrypt hashes (@tomato/core passwords.ts).
 * - The session cookie holds 32 random bytes; only their SHA-256 is stored.
 *   A fast hash is right here: the token is 256 random bits, so it cannot
 *   be guessed, and a database dump alone cannot sign anyone in.
 * - Signing out deletes the row: the session ends at once, everywhere.
 * - An unknown email costs the same scrypt work as a wrong password, so
 *   response times do not reveal which emails have accounts.
 */
export const hashSessionToken = (token: string): string =>
  createHash('sha256').update(token, 'utf8').digest('hex');

/** base64url of 32 bytes. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export type UserPrincipal = Extract<Principal, { kind: 'user' }>;

export class AdminSessionService {
  private dummyHash: Promise<string> | undefined;

  constructor(
    private readonly db: Queryable,
    private readonly ttlMs: number,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async login(
    email: string,
    password: string,
  ): Promise<{ token: string; userId: string; expiresAt: Date } | undefined> {
    const found = await authRepository.userForLogin(this.db, email.trim().toLowerCase());
    this.dummyHash ??= hashPassword(randomBytes(16).toString('hex'));
    const ok = await verifyPassword(password, found?.password_hash ?? (await this.dummyHash));
    if (!found || !ok) return undefined;

    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(this.now().getTime() + this.ttlMs);
    await authRepository.createSession(this.db, hashSessionToken(token), found.id, expiresAt);
    return { token, userId: found.id, expiresAt };
  }

  /** The session's user with their roles, or undefined (unknown, expired, or not a token). */
  async principalOf(token: string | undefined): Promise<UserPrincipal | undefined> {
    if (!token || !TOKEN_PATTERN.test(token)) return undefined;
    const user = await authRepository.sessionUser(this.db, hashSessionToken(token), this.now());
    if (!user) return undefined;
    return {
      kind: 'user',
      userId: user.id,
      email: user.email,
      name: user.name,
      platformAdmin: user.platform_admin,
      teams: new Map<string, TeamRole>(user.teams.map((t) => [t.team_id, t.role])),
    };
  }

  async logout(token: string): Promise<void> {
    await authRepository.deleteSession(this.db, hashSessionToken(token));
  }

  memberships(userId: string) {
    return authRepository.memberships(this.db, userId);
  }

  async purgeExpired(): Promise<number> {
    return authRepository.deleteExpiredSessions(this.db, this.now());
  }
}
