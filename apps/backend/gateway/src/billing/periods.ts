/**
 * Budget periods, in India Standard Time (§7.2): a daily budget resets at
 * 00:00 IST, a monthly one at 00:00 IST on the 1st.
 *
 * IST is a fixed UTC+05:30 with no daylight saving, so a constant offset is
 * exact. The database view platform.v_budget_usage uses the same boundaries
 * (AT TIME ZONE 'Asia/Kolkata'), so Redis counters and the ledger agree on
 * which period a charge belongs to.
 */
const IST_OFFSET_MS = (5 * 60 + 30) * 60_000;

export interface PeriodWindow {
  /** '2026-12-22' (daily) or '2026-12' (monthly), as an IST calendar date. */
  id: string;
  /** First millisecond of the next period (UTC epoch ms). */
  endsAtMs: number;
}

export interface BudgetPeriods {
  daily: PeriodWindow;
  monthly: PeriodWindow;
}

export function budgetPeriods(nowMs: number): BudgetPeriods {
  // Shift to IST wall-clock time, then read it with the UTC getters.
  const ist = new Date(nowMs + IST_OFFSET_MS);
  const y = ist.getUTCFullYear();
  const m = ist.getUTCMonth();
  const d = ist.getUTCDate();
  const day = ist.toISOString().slice(0, 10);
  return {
    daily: { id: day, endsAtMs: Date.UTC(y, m, d + 1) - IST_OFFSET_MS },
    monthly: { id: day.slice(0, 7), endsAtMs: Date.UTC(y, m + 1, 1) - IST_OFFSET_MS },
  };
}
