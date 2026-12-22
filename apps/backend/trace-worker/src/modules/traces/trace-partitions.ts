import type { Queryable } from '@tomato/db';

/**
 * Makes sure the daily partitions (§13.5) exist before rows are written to
 * them: there is no default partition, so a row for a day without one is
 * refused.
 *
 * Each creation is its own short statement on the pool (autocommit), never
 * inside a batch's transaction: creating a partition locks the parent table
 * until its transaction ends, which would hold up every other writer for
 * the whole batch. obs.ensure_day_partitions is safe when workers race.
 *
 * Days already seen are remembered, so a batch normally costs nothing here.
 */
export class TracePartitions {
  private readonly known = new Set<string>();

  constructor(private readonly db: Queryable) {}

  /** Creates the partitions of these days ('YYYY-MM-DD') if missing; returns how many were created. */
  async ensure(days: Iterable<string>, options: { recheck?: boolean } = {}): Promise<number> {
    let created = 0;
    for (const day of new Set(days)) {
      if (!options.recheck && this.known.has(day)) continue;
      const result = await this.db.query<{ n: number }>(
        'SELECT obs.ensure_day_partitions($1::date) AS n',
        [day],
      );
      created += result.rows[0]!.n;
      this.known.add(day);
    }
    return created;
  }

  /** Forgets days before `oldest` (their partitions are being dropped by retention). */
  forgetBefore(oldest: string): void {
    for (const day of this.known) if (day < oldest) this.known.delete(day);
  }
}
