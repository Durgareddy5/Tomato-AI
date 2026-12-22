import type { Queryable } from '@tomato/db';
import { describe, expect, it } from 'vitest';
import { TracePartitions } from './trace-partitions';

/** Records the days asked for; pretends each call created `created` partitions. */
function fakeDb(created = 3) {
  const days: string[] = [];
  const db = {
    query: (_sql: string, params: [string]) => {
      days.push(params[0]);
      return Promise.resolve({ rows: [{ n: created }] });
    },
  } as unknown as Queryable;
  return { db, days };
}

describe('trace partitions', () => {
  it('asks the database once per day, then remembers it', async () => {
    const { db, days } = fakeDb();
    const partitions = new TracePartitions(db);
    expect(await partitions.ensure(['2026-12-22', '2026-12-22', '2026-12-23'])).toBe(6);
    expect(await partitions.ensure(['2026-12-23', '2026-12-22'])).toBe(0);
    expect(days).toEqual(['2026-12-22', '2026-12-23']);
  });

  it('recheck asks again (maintenance: a partition may have been dropped by hand)', async () => {
    const { db, days } = fakeDb(0);
    const partitions = new TracePartitions(db);
    await partitions.ensure(['2026-12-22']);
    await partitions.ensure(['2026-12-22'], { recheck: true });
    expect(days).toEqual(['2026-12-22', '2026-12-22']);
  });

  it('a failed creation is not remembered: the next batch tries again', async () => {
    const days: string[] = [];
    let fail = true;
    const db = {
      query: (_sql: string, params: [string]) => {
        days.push(params[0]);
        if (fail) return Promise.reject(new Error('connection lost'));
        return Promise.resolve({ rows: [{ n: 3 }] });
      },
    } as unknown as Queryable;
    const partitions = new TracePartitions(db);
    await expect(partitions.ensure(['2026-12-22'])).rejects.toThrow('connection lost');
    fail = false;
    expect(await partitions.ensure(['2026-12-22'])).toBe(3);
    expect(days).toEqual(['2026-12-22', '2026-12-22']);
  });

  it('forgets days that retention drops', async () => {
    const { db, days } = fakeDb();
    const partitions = new TracePartitions(db);
    await partitions.ensure(['2026-11-01', '2026-12-22']);
    partitions.forgetBefore('2026-11-22');
    await partitions.ensure(['2026-11-01', '2026-12-22']);
    expect(days).toEqual(['2026-11-01', '2026-12-22', '2026-11-01']);
  });
});
