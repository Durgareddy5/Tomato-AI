import { LuaScript, type Redis } from '@tomato/db';
import type { PiiCipher } from './pii-cipher';

/**
 * The PII vault (§8.2): the only code that reads or writes `pii:*` keys.
 *
 * One entry per token: `pii:{<team>:<scope>}:<TYPE>_<suffix>` holds
 * `<fingerprint>.<ciphertext>`. The braces are a Redis Cluster hash tag:
 * every key of one team and scope lives in one slot, so the Lua script
 * below may touch all of them at once. The value is encrypted with the key
 * as authenticated data; the fingerprint (the full HMAC the token suffix is
 * cut from) detects two values whose suffixes collide.
 *
 * Every entry expires on its own (the team's pii_ttl_s). Using a token again
 * refreshes its TTL, so a live conversation keeps its values.
 */
export const vaultKey = (teamId: string, scope: string, tokenName: string) =>
  `pii:{${teamId}:${scope}}:${tokenName}`;

export interface VaultRecord {
  key: string;
  /** 64 hex characters: PiiCipher.fingerprint of the value. */
  fingerprint: string;
  /** The value as first written in this scope (it is what a restore gives back). */
  value: string;
}

/** Storage under the vault: Redis in production, memory in unit tests. */
export interface PiiVaultBackend {
  /**
   * Writes every entry or none. false = one key already holds a different
   * fingerprint (a suffix collision): nothing was written.
   */
  putAll(
    entries: ReadonlyArray<readonly [key: string, stored: string]>,
    ttlSeconds: number,
  ): Promise<boolean>;
  getAll(keys: readonly string[]): Promise<Array<string | null>>;
}

export type PutResult = 'stored' | 'collision';

export class PiiVault {
  constructor(
    private readonly backend: PiiVaultBackend,
    private readonly cipher: PiiCipher,
  ) {}

  /** Throws when the backend cannot be reached: the caller then masks (fail closed). */
  async put(records: readonly VaultRecord[], ttlSeconds: number): Promise<PutResult> {
    if (records.length === 0) return 'stored';
    const entries = records.map(
      (r) => [r.key, `${r.fingerprint}.${this.cipher.encrypt(r.value, r.key)}`] as const,
    );
    return (await this.backend.putAll(entries, ttlSeconds)) ? 'stored' : 'collision';
  }

  /** The values found, by key. Missing, expired or undecryptable entries are left out. */
  async get(keys: readonly string[]): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    if (keys.length === 0) return found;
    const stored = await this.backend.getAll(keys);
    keys.forEach((key, i) => {
      const entry = stored[i];
      const dot = entry?.indexOf('.') ?? -1;
      if (!entry || dot !== FINGERPRINT_LENGTH) return;
      const value = this.cipher.decrypt(entry.slice(dot + 1), key);
      if (value !== undefined) found.set(key, value);
    });
    return found;
  }
}

const FINGERPRINT_LENGTH = 64;

/**
 * KEYS: the entries' keys. ARGV[1]: TTL in seconds; ARGV[1+i]: the stored
 * string for KEYS[i] (it starts with the 64-character fingerprint).
 * First checks every key, then writes: a collision writes nothing. An
 * existing entry with the same fingerprint keeps its value (the first
 * spelling in the scope) and only gets a fresh TTL.
 */
const PUT_ALL_LUA = `
local ttl = tonumber(ARGV[1])
for i, key in ipairs(KEYS) do
  local current = redis.call('GET', key)
  if current and string.sub(current, 1, 64) ~= string.sub(ARGV[i + 1], 1, 64) then
    return 0
  end
end
for i, key in ipairs(KEYS) do
  if redis.call('EXPIRE', key, ttl) == 0 then
    redis.call('SET', key, ARGV[i + 1], 'EX', ttl)
  end
end
return 1
`;
const putAllScript = new LuaScript(PUT_ALL_LUA);

export class RedisPiiVaultBackend implements PiiVaultBackend {
  constructor(private readonly redis: Redis) {}

  async putAll(
    entries: ReadonlyArray<readonly [string, string]>,
    ttlSeconds: number,
  ): Promise<boolean> {
    const result = await putAllScript.run(
      this.redis,
      entries.map(([key]) => key),
      [ttlSeconds, ...entries.map(([, stored]) => stored)],
    );
    return Number(result) === 1;
  }

  async getAll(keys: readonly string[]): Promise<Array<string | null>> {
    return this.redis.mget(...keys);
  }
}

/** For unit tests: same semantics as the Lua script (TTL ignored), and it can be made to fail. */
export class MemoryPiiVaultBackend implements PiiVaultBackend {
  readonly entries = new Map<string, { stored: string; ttlSeconds: number }>();
  failing = false;

  async putAll(entries: ReadonlyArray<readonly [string, string]>, ttlSeconds: number) {
    if (this.failing) throw new Error('vault unavailable');
    for (const [key, stored] of entries) {
      const current = this.entries.get(key);
      if (current && current.stored.slice(0, 64) !== stored.slice(0, 64)) return false;
    }
    for (const [key, stored] of entries) {
      const current = this.entries.get(key);
      this.entries.set(key, { stored: current?.stored ?? stored, ttlSeconds });
    }
    return true;
  }

  async getAll(keys: readonly string[]) {
    if (this.failing) throw new Error('vault unavailable');
    return keys.map((key) => this.entries.get(key)?.stored ?? null);
  }
}
