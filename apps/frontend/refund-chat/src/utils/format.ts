/** ₹1,299.00 from '1299.00' (Indian digit grouping). */
export function formatInr(amount: string): string {
  const n = Number(amount);
  return Number.isFinite(n)
    ? `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : `₹${amount}`;
}

/** 23 Dec from '2026-12-23'. */
export function formatDay(day: string | null): string {
  if (!day) return '';
  return new Date(`${day}T00:00:00Z`).toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
}
