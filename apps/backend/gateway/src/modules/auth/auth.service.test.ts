import { describe, expect, it } from 'vitest';
import { InMemoryApiKeyRepository, PEPPER } from '../../test-support/test-gateway';
import { AuthService } from './auth.service';

describe('AuthService', () => {
  it('caches hits: Postgres is not touched on the hot path', async () => {
    const repo = new InMemoryApiKeyRepository();
    const key = repo.add();
    const auth = new AuthService(repo, { pepper: PEPPER });
    for (let i = 0; i < 5; i++) await auth.authenticate(`Bearer ${key}`);
    expect(repo.calls).toBe(1);
  });

  it('single-flight: 100 concurrent misses for one key -> one lookup', async () => {
    const repo = new InMemoryApiKeyRepository();
    const key = repo.add();
    const auth = new AuthService(repo, { pepper: PEPPER });
    await Promise.all(Array.from({ length: 100 }, () => auth.authenticate(`Bearer ${key}`)));
    expect(repo.calls).toBe(1);
  });

  it('negative cache: repeated unknown keys hit storage once', async () => {
    const repo = new InMemoryApiKeyRepository();
    const auth = new AuthService(repo, { pepper: PEPPER });
    const unknown = `Bearer tk_live_${'a'.repeat(43)}`;
    for (let i = 0; i < 3; i++)
      await expect(auth.authenticate(unknown)).rejects.toMatchObject({ status: 401 });
    expect(repo.calls).toBe(1);
  });

  it('rejects malformed keys without any lookup', async () => {
    const repo = new InMemoryApiKeyRepository();
    const auth = new AuthService(repo, { pepper: PEPPER });
    await expect(auth.authenticate('Bearer sk-abc')).rejects.toMatchObject({ status: 401 });
    await expect(auth.authenticate(undefined)).rejects.toMatchObject({ status: 401 });
    expect(repo.calls).toBe(0);
  });

  it('revoked key -> 401, suspended team -> 403', async () => {
    const repo = new InMemoryApiKeyRepository();
    const revoked = repo.add({ keyStatus: 'revoked' });
    const suspended = repo.add({ teamStatus: 'suspended' });
    const auth = new AuthService(repo, { pepper: PEPPER });
    await expect(auth.authenticate(`Bearer ${revoked}`)).rejects.toMatchObject({ status: 401 });
    await expect(auth.authenticate(`Bearer ${suspended}`)).rejects.toMatchObject({ status: 403 });
  });

  it('re-reads after the TTL expires (revocation safety net)', async () => {
    let now = 0;
    const repo = new InMemoryApiKeyRepository();
    const key = repo.add();
    const auth = new AuthService(repo, { pepper: PEPPER, ttlMs: 1000, now: () => now });
    await auth.authenticate(`Bearer ${key}`);
    now = 1500;
    await auth.authenticate(`Bearer ${key}`);
    expect(repo.calls).toBe(2);
  });
});
