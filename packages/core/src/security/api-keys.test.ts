import { describe, expect, it } from 'vitest';
import { apiKeyDisplayPrefix, generateApiKey, hashApiKey, isWellFormedApiKey } from './api-keys';

describe('api keys', () => {
  it('generates well-formed, unique keys', () => {
    const a = generateApiKey();
    const b = generateApiKey();
    expect(isWellFormedApiKey(a.key)).toBe(true);
    expect(a.key).not.toBe(b.key);
    expect(a.prefix).toBe(apiKeyDisplayPrefix(a.key));
    expect(a.prefix).toHaveLength(14);
  });

  it('hashes deterministically and depends on the pepper', () => {
    const { key } = generateApiKey();
    expect(hashApiKey(key, 'pepper-1')).toBe(hashApiKey(key, 'pepper-1'));
    expect(hashApiKey(key, 'pepper-1')).not.toBe(hashApiKey(key, 'pepper-2'));
    expect(hashApiKey(key, 'p')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects malformed keys', () => {
    expect(isWellFormedApiKey('sk-123')).toBe(false);
    expect(isWellFormedApiKey(`tk_live_${'a'.repeat(42)}`)).toBe(false);
  });
});
