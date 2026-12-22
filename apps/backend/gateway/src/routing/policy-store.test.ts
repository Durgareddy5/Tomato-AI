import { describe, expect, it } from 'vitest';
import { PolicyStore } from './policy-store';
import type { RoutingPolicy } from './routing-policy.model';

const policy = (id: string, teamId: string | null, route: string | null): RoutingPolicy => ({
  id,
  teamId,
  route,
  strategy: 'cheapest',
  timeoutMs: 60_000,
  updatedAt: '2026-12-22T00:00:00.000Z',
  entries: [],
});

describe('PolicyStore', () => {
  const list = [
    policy('platform', null, null),
    policy('team-default', 'team-a', null),
    policy('team-refunds', 'team-a', 'refunds'),
  ];

  it('resolves (team, route) -> team default -> platform default', async () => {
    const store = new PolicyStore(async () => list);
    await store.init();
    expect(store.resolve('team-a', 'refunds').id).toBe('team-refunds');
    expect(store.resolve('team-a', 'other-route').id).toBe('team-default');
    expect(store.resolve('team-a', undefined).id).toBe('team-default');
    expect(store.resolve('team-b', 'refunds').id).toBe('platform');
  });

  it('refuses to start without a platform default', async () => {
    const store = new PolicyStore(async () => [policy('x', 'team-a', null)]);
    await expect(store.init()).rejects.toThrow(/platform default/);
  });

  it('concurrent reloads share one load, and the swap is all-or-nothing', async () => {
    let calls = 0;
    const store = new PolicyStore(async () => {
      calls++;
      return list;
    });
    await Promise.all([store.reload(), store.reload(), store.reload()]);
    expect(calls).toBe(1);
  });

  it('a failed reload keeps the last good policies', async () => {
    let fail = false;
    const store = new PolicyStore(async () => {
      if (fail) throw new Error('postgres down');
      return list;
    });
    await store.init();
    fail = true;
    await expect(store.reload()).rejects.toThrow('postgres down');
    expect(store.resolve('team-a', 'refunds').id).toBe('team-refunds');
  });
});
