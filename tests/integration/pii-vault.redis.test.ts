import { createRedis } from '@tomato/db';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { PiiCipher } from '../../apps/backend/gateway/src/pii-vault/pii-cipher';
import {
  PiiVault,
  RedisPiiVaultBackend,
  vaultKey,
} from '../../apps/backend/gateway/src/pii-vault/pii-vault';
import { hasInfra, integrationEnv } from './infra';

/** The vault's Lua script against real Redis (§8.2): all-or-nothing, TTL, first spelling kept. */
describe.skipIf(!hasInfra)('PII vault (real Redis)', () => {
  const redis = createRedis({ url: integrationEnv.redisUrl ?? '', name: 'it-pii' });
  const vault = new PiiVault(new RedisPiiVaultBackend(redis), new PiiCipher(Buffer.alloc(32, 9)));
  const team = randomUUID();
  const scope = `s:it-${randomUUID()}`;
  const k = (name: string) => vaultKey(team, scope, name);
  afterAll(async () => {
    const keys = await redis.keys(`pii:{${team}:*`);
    if (keys.length > 0) await redis.del(...keys);
    await redis.quit();
  });

  it('stores encrypted values with the TTL and reads them back', async () => {
    const result = await vault.put(
      [
        { key: k('PHONE_0000000001'), fingerprint: '1'.repeat(64), value: '9876543210' },
        { key: k('EMAIL_0000000002'), fingerprint: '2'.repeat(64), value: 'a@b.in' },
      ],
      120,
    );
    expect(result).toBe('stored');
    const raw = await redis.get(k('PHONE_0000000001'));
    expect(raw).not.toContain('9876543210');
    const ttl = await redis.ttl(k('PHONE_0000000001'));
    expect(ttl).toBeGreaterThan(100);
    expect(ttl).toBeLessThanOrEqual(120);
    const found = await vault.get([
      k('PHONE_0000000001'),
      k('EMAIL_0000000002'),
      k('PAN_0000000003'),
    ]);
    expect(found).toEqual(
      new Map([
        [k('PHONE_0000000001'), '9876543210'],
        [k('EMAIL_0000000002'), 'a@b.in'],
      ]),
    );
  });

  it('a collision writes nothing, not even the other entries of the call', async () => {
    const result = await vault.put(
      [
        { key: k('PAN_0000000004'), fingerprint: '4'.repeat(64), value: 'ABCPE1234F' },
        { key: k('PHONE_0000000001'), fingerprint: 'f'.repeat(64), value: '9999999999' },
      ],
      120,
    );
    expect(result).toBe('collision');
    expect(await redis.exists(k('PAN_0000000004'))).toBe(0);
    expect((await vault.get([k('PHONE_0000000001')])).get(k('PHONE_0000000001'))).toBe(
      '9876543210',
    );
  });

  it('the same value again keeps the first spelling and refreshes the TTL', async () => {
    await vault.put(
      [{ key: k('PHONE_0000000001'), fingerprint: '1'.repeat(64), value: '+91 98765 43210' }],
      3600,
    );
    expect((await vault.get([k('PHONE_0000000001')])).get(k('PHONE_0000000001'))).toBe(
      '9876543210',
    );
    expect(await redis.ttl(k('PHONE_0000000001'))).toBeGreaterThan(3000);
  });
});
