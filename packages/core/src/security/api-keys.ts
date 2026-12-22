import { createHmac, randomBytes } from 'node:crypto';

/**
 * API keys (docs/ARCHITECTURE.md §5.2, §20).
 *
 * Format: `tk_live_` + 32 random bytes in base64url (43 chars, 256 bits).
 *
 * Storage: only HMAC-SHA-256(key, pepper) is stored.
 * - A fast hash is fine here: the key is 256 random bits, so guessing is
 *   impossible however fast the hash is. bcrypt/argon2 exist to slow down
 *   guessing of low-entropy human passwords and would add ~100 ms per request.
 * - The pepper is a server secret that is not in the database: a leaked
 *   database dump alone cannot be used to check candidate keys.
 * - Lookup is by hash equality in a unique index / Map, so there is no
 *   byte-by-byte comparison of secrets that could leak timing.
 */
export const API_KEY_PREFIX = 'tk_live_';
const DISPLAY_PREFIX_LENGTH = API_KEY_PREFIX.length + 6;
const API_KEY_PATTERN = /^tk_live_[A-Za-z0-9_-]{43}$/;

export function generateApiKey(): { key: string; prefix: string } {
  const key = `${API_KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
  return { key, prefix: apiKeyDisplayPrefix(key) };
}

export function hashApiKey(key: string, pepper: string): string {
  return createHmac('sha256', pepper).update(key, 'utf8').digest('hex');
}

/** Cheap format check before any lookup: rejects junk without touching storage. */
export function isWellFormedApiKey(key: string): boolean {
  return API_KEY_PATTERN.test(key);
}

/** Safe-to-log identifier, e.g. `tk_live_AbC123`. */
export function apiKeyDisplayPrefix(key: string): string {
  return key.slice(0, DISPLAY_PREFIX_LENGTH);
}
