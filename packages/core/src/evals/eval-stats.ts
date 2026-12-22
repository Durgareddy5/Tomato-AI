/**
 * Statistics for eval comparisons (docs/ARCHITECTURE.md §11.2). With 20–30
 * cases per dataset, an accuracy difference of a few points is noise: every
 * accuracy comes with a 95% interval, and two configurations whose
 * intervals overlap are reported as "within noise" of each other.
 */

/** z for a two-sided 95% interval. */
const Z95 = 1.959964;

/**
 * Wilson score interval for `correct` out of `n` (95%). Unlike the normal
 * approximation it stays inside [0, 1] and is sensible at 0/n and n/n,
 * which small eval sets hit often. null when n = 0.
 */
export function wilsonInterval(correct: number, n: number): { low: number; high: number } | null {
  if (n <= 0) return null;
  const p = correct / n;
  const z2 = Z95 * Z95;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (Z95 * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return { low: round4(Math.max(0, centre - half)), high: round4(Math.min(1, centre + half)) };
}

/** Nearest-rank percentile (q in (0, 1]) of a list; null when empty. */
export function percentile(values: readonly number[], q: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]!;
}

/** Whether two intervals overlap: then their difference is within noise. */
export function overlaps(
  a: { low: number; high: number } | null,
  b: { low: number; high: number } | null,
): boolean {
  if (!a || !b) return true;
  return a.low <= b.high && b.low <= a.high;
}

const round4 = (x: number) => Math.round(x * 10_000) / 10_000;
