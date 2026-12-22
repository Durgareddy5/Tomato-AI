import { describe, expect, it } from 'vitest';
import { PiiCipher } from './pii-cipher';
import { MemoryPiiVaultBackend, PiiVault, vaultKey } from './pii-vault';

const cipher = new PiiCipher(Buffer.alloc(32, 1));
const team = '11111111-1111-7111-8111-111111111111';

describe('PiiCipher', () => {
  it('round-trips a value, with a fresh IV every time', () => {
    const a = cipher.encrypt('9876543210', 'k1');
    const b = cipher.encrypt('9876543210', 'k1');
    expect(a).not.toBe(b);
    expect(a).not.toContain('9876543210');
    expect(cipher.decrypt(a, 'k1')).toBe('9876543210');
    expect(cipher.decrypt(b, 'k1')).toBe('9876543210');
  });

  it('a ciphertext bound to one key does not open under another (AAD)', () => {
    const sealed = cipher.encrypt('a@b.in', vaultKey(team, 's:conv-1', 'EMAIL_0123456789'));
    expect(cipher.decrypt(sealed, vaultKey(team, 's:conv-2', 'EMAIL_0123456789'))).toBeUndefined();
  });

  it('rejects tampering, a wrong vault key and malformed payloads', () => {
    const sealed = cipher.encrypt('ABCPE1234F', 'k');
    const [v, iv, body] = sealed.split('.') as [string, string, string];
    const flipped = body.slice(0, -2) + (body.at(-2) === 'A' ? 'B' : 'A') + body.at(-1);
    expect(cipher.decrypt(`${v}.${iv}.${flipped}`, 'k')).toBeUndefined();
    expect(new PiiCipher(Buffer.alloc(32, 2)).decrypt(sealed, 'k')).toBeUndefined();
    for (const bad of ['', 'v1', 'v2.a.b', `${sealed}.x`, 'v1.AAAA.AAAA']) {
      expect(cipher.decrypt(bad, 'k')).toBeUndefined();
    }
  });

  it('fingerprints are stable, and differ by team, scope, type and value', () => {
    const f = (t: string, s: string, ty: string, v: string) => cipher.fingerprint(t, s, ty, v);
    const base = f(team, 's:1', 'PHONE', '9876543210');
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(f(team, 's:1', 'PHONE', '9876543210')).toBe(base);
    expect(
      new Set([
        base,
        f('22222222-2222-7222-8222-222222222222', 's:1', 'PHONE', '9876543210'),
        f(team, 's:2', 'PHONE', '9876543210'),
        f(team, 's:1', 'EMAIL', '9876543210'),
        f(team, 's:1', 'PHONE', '9876543211'),
        // Concatenation cannot collide: the parts are encoded separately.
        f(team, 's:1PHONE', '', '9876543210'),
      ]).size,
    ).toBe(6);
    // A different vault key names tokens differently.
    expect(
      new PiiCipher(Buffer.alloc(32, 2)).fingerprint(team, 's:1', 'PHONE', '9876543210'),
    ).not.toBe(base);
  });

  it('needs exactly 32 bytes', () => {
    expect(() => new PiiCipher(Buffer.alloc(31))).toThrow(/32 bytes/);
    expect(() => PiiCipher.fromBase64(Buffer.alloc(16).toString('base64'))).toThrow(/32 bytes/);
  });
});

describe('PiiVault', () => {
  const record = (name: string, value: string, fingerprint = 'a'.repeat(64)) => ({
    key: vaultKey(team, 's:1', name),
    fingerprint,
    value,
  });

  it('stores encrypted values and reads them back by key', async () => {
    const backend = new MemoryPiiVaultBackend();
    const vault = new PiiVault(backend, cipher);
    expect(await vault.put([record('PHONE_0000000001', '9876543210')], 600)).toBe('stored');
    const stored = [...backend.entries.values()][0]!;
    expect(stored.stored).not.toContain('9876543210');
    expect(stored.ttlSeconds).toBe(600);
    const key = vaultKey(team, 's:1', 'PHONE_0000000001');
    expect(await vault.get([key, vaultKey(team, 's:1', 'PHONE_0000000002')])).toEqual(
      new Map([[key, '9876543210']]),
    );
  });

  it('a collision (same key, different fingerprint) writes nothing at all', async () => {
    const backend = new MemoryPiiVaultBackend();
    const vault = new PiiVault(backend, cipher);
    await vault.put([record('PHONE_0000000001', '9876543210', 'a'.repeat(64))], 60);
    const result = await vault.put(
      [
        record('EMAIL_0000000009', 'x@y.in', 'c'.repeat(64)),
        record('PHONE_0000000001', '9999999999', 'b'.repeat(64)),
      ],
      60,
    );
    expect(result).toBe('collision');
    expect(backend.entries.size).toBe(1); // the email was not written either
  });

  it('the same value again keeps its first spelling and refreshes the TTL', async () => {
    const backend = new MemoryPiiVaultBackend();
    const vault = new PiiVault(backend, cipher);
    await vault.put([record('PHONE_0000000001', '+91 98765 43210')], 60);
    await vault.put([record('PHONE_0000000001', '9876543210')], 900);
    const key = vaultKey(team, 's:1', 'PHONE_0000000001');
    expect((await vault.get([key])).get(key)).toBe('+91 98765 43210');
    expect(backend.entries.get(key)?.ttlSeconds).toBe(900);
  });

  it('ignores entries it cannot decrypt (moved between keys, or corrupted)', async () => {
    const backend = new MemoryPiiVaultBackend();
    const vault = new PiiVault(backend, cipher);
    await vault.put([record('PHONE_0000000001', '9876543210')], 60);
    const from = vaultKey(team, 's:1', 'PHONE_0000000001');
    const to = vaultKey(team, 's:other', 'PHONE_0000000001');
    backend.entries.set(to, backend.entries.get(from)!);
    backend.entries.set(vaultKey(team, 's:1', 'PAN_0000000003'), {
      stored: 'garbage',
      ttlSeconds: 60,
    });
    const found = await vault.get([to, vaultKey(team, 's:1', 'PAN_0000000003')]);
    expect(found.size).toBe(0);
  });

  it('propagates backend failures (the guard then masks)', async () => {
    const backend = new MemoryPiiVaultBackend();
    backend.failing = true;
    const vault = new PiiVault(backend, cipher);
    await expect(vault.put([record('PHONE_0000000001', '9876543210')], 60)).rejects.toThrow();
    await expect(vault.get(['k'])).rejects.toThrow();
  });

  it('keys hash-tag the team and scope (one Redis Cluster slot)', () => {
    expect(vaultKey(team, 'r:req_1', 'PAN_0123456789')).toBe(
      `pii:{${team}:r:req_1}:PAN_0123456789`,
    );
  });
});
