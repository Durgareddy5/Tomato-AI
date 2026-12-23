import { describe, expect, it } from 'vitest';
import { breakerView } from '../providers/providers.routes';
import { actorId, allows, isPlatformAdmin, teamAccess, type Principal } from './auth.model';

const user = (platformAdmin: boolean, teams: Array<[string, 'owner' | 'admin' | 'viewer']>) =>
  ({
    kind: 'user',
    userId: 'u1',
    email: 'u@x',
    name: 'U',
    platformAdmin,
    teams: new Map(teams),
  }) satisfies Principal;

describe('roles', () => {
  it('owners and admins manage, viewers read, others nothing', () => {
    const p = user(false, [
      ['a', 'owner'],
      ['b', 'admin'],
      ['c', 'viewer'],
    ]);
    expect(teamAccess(p, 'a')).toBe('manage');
    expect(teamAccess(p, 'b')).toBe('manage');
    expect(teamAccess(p, 'c')).toBe('read');
    expect(teamAccess(p, 'd')).toBeUndefined();
  });

  it('platform admins and the admin token manage every team', () => {
    expect(teamAccess(user(true, []), 'any')).toBe('manage');
    expect(teamAccess({ kind: 'admin_token' }, 'any')).toBe('manage');
    expect(isPlatformAdmin({ kind: 'admin_token' })).toBe(true);
    expect(isPlatformAdmin(user(false, [['a', 'owner']]))).toBe(false);
  });

  it('manage includes read; read never includes manage', () => {
    expect(allows('manage', 'read')).toBe(true);
    expect(allows('manage', 'manage')).toBe(true);
    expect(allows('read', 'read')).toBe(true);
    expect(allows('read', 'manage')).toBe(false);
    expect(allows(undefined, 'read')).toBe(false);
  });

  it('the audit actor is the user id, or admin_token', () => {
    expect(actorId(user(false, []))).toBe('u1');
    expect(actorId({ kind: 'admin_token' })).toBe('admin_token');
  });
});

describe('breakerView (same rule as the gateway)', () => {
  it('open until the cooldown has passed, then half-open; anything else closed', () => {
    expect(breakerView('open', 1_000, 30_000, 30_999)).toBe('open');
    expect(breakerView('open', 1_000, 30_000, 31_000)).toBe('half_open');
    expect(breakerView('closed', 1_000, 30_000, 2_000)).toBe('closed');
    expect(breakerView(null, 0, 0, 0)).toBe('closed');
  });
});
