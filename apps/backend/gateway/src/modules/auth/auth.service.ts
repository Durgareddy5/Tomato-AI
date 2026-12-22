import { apiKeyDisplayPrefix, Errors, hashApiKey, isWellFormedApiKey } from '@tomato/core';
import type { ApiKeyRepository } from './api-key.repository';
import type { ApiKeyRecord, AuthContext } from './auth.model';

interface CacheEntry {
  record: ApiKeyRecord | undefined; // undefined = known-unknown key (negative cache)
  expiresAt: number;
}

export interface AuthServiceOptions {
  pepper: string;
  /** Safety-net TTL; revocation also evicts immediately via pub/sub (Phase 2). */
  ttlMs?: number;
  /** Bounds memory when someone sprays random keys. */
  maxEntries?: number;
  now?: () => number;
}

/**
 * Authenticates API keys with zero Postgres calls on the hot path (§5.2):
 * - positive and negative results are cached in memory for `ttlMs`,
 * - concurrent misses for the same key share one database query
 *   (single-flight), so a burst after a deploy cannot stampede Postgres,
 * - malformed keys are rejected before any lookup.
 */
export class AuthService {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<ApiKeyRecord | undefined>>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(
    private readonly repository: ApiKeyRepository,
    private readonly options: AuthServiceOptions,
  ) {
    this.ttlMs = options.ttlMs ?? 60_000;
    this.maxEntries = options.maxEntries ?? 10_000;
    this.now = options.now ?? Date.now;
  }

  async authenticate(authorization: string | undefined): Promise<AuthContext> {
    const key = parseBearer(authorization);
    if (!key || !isWellFormedApiKey(key)) throw Errors.unauthorized();

    const record = await this.lookup(hashApiKey(key, this.options.pepper));
    if (!record || record.keyStatus !== 'active') throw Errors.unauthorized();
    if (record.teamStatus !== 'active') throw Errors.forbidden('This team is suspended.');

    return {
      keyId: record.keyId,
      keyPrefix: record.keyPrefix,
      teamId: record.teamId,
      teamName: record.teamName,
      rpm: record.rpm,
      budgets: record.budgets,
      guardrails: record.guardrails,
      cache: record.cache,
    };
  }

  /** Drops a cached key at once (revocation event). */
  evict(keyHash: string): void {
    this.cache.delete(keyHash);
  }

  /** Drops every cached key of a team (suspended, or otherwise changed). */
  evictTeam(teamId: string): void {
    for (const [hash, entry] of this.cache) {
      if (entry.record?.teamId === teamId) this.cache.delete(hash);
    }
  }

  /**
   * Forgets everything. Used after the pub/sub connection was lost: messages
   * sent while we were disconnected are gone, so nothing cached can be trusted.
   */
  clear(): void {
    this.cache.clear();
  }

  get size(): number {
    return this.cache.size;
  }

  private async lookup(keyHash: string): Promise<ApiKeyRecord | undefined> {
    const cached = this.cache.get(keyHash);
    if (cached && cached.expiresAt > this.now()) return cached.record;

    let pending = this.inFlight.get(keyHash);
    if (!pending) {
      pending = this.repository
        .findByHash(keyHash)
        .then((record) => {
          this.store(keyHash, record);
          return record;
        })
        .finally(() => this.inFlight.delete(keyHash));
      this.inFlight.set(keyHash, pending);
    }
    return pending;
  }

  private store(keyHash: string, record: ApiKeyRecord | undefined): void {
    if (this.cache.size >= this.maxEntries) {
      // Map keeps insertion order: delete the oldest entry.
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.delete(keyHash); // re-insert at the end
    this.cache.set(keyHash, { record, expiresAt: this.now() + this.ttlMs });
  }
}

/**
 * The public prefix of the presented key, for the trace of a failed
 * authentication. Only for a well-formed Tomato key: anything else (a typo,
 * another service's secret pasted by mistake) is never recorded, not even
 * in part.
 */
export function presentedKeyPrefix(authorization: string | undefined): string | undefined {
  const key = parseBearer(authorization);
  return key && isWellFormedApiKey(key) ? apiKeyDisplayPrefix(key) : undefined;
}

function parseBearer(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match?.[1];
}
