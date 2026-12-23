import { cn } from '@/utils/cn';
import { formatCount, formatInr, formatPercent } from '@/utils/format';

/**
 * Spent against a limit, with the warning threshold marked. The state is
 * spelled out (“Over budget”, “Past 80% warning”), not shown by colour only.
 */
export function BudgetMeter({
  kind,
  spent,
  limit,
  warnPct,
}: {
  kind: 'inr' | 'tokens';
  spent: string;
  limit: string;
  warnPct: number;
}) {
  const s = Number(spent);
  const l = Number(limit);
  const ratio = l > 0 ? s / l : s > 0 ? 1 : 0;
  const state = ratio >= 1 ? 'over' : ratio * 100 >= warnPct ? 'warn' : 'ok';
  const fmt = (v: string) => (kind === 'inr' ? formatInr(v) : `${formatCount(v)} tokens`);
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3 text-[13px]">
        <span>
          <span className="tabular font-semibold">{fmt(spent)}</span>
          <span className="text-muted"> of {fmt(limit)}</span>
        </span>
        <span
          className={cn(
            'tabular text-xs',
            state === 'over'
              ? 'font-medium text-danger-foreground'
              : state === 'warn'
                ? 'font-medium text-warning-foreground'
                : 'text-muted',
          )}
        >
          {state === 'over'
            ? 'Over budget'
            : state === 'warn'
              ? `${formatPercent(ratio, 0)} · past ${warnPct}% warning`
              : formatPercent(ratio, 0)}
        </span>
      </div>
      <div
        className="relative mt-2 h-2 rounded-full bg-surface-2"
        role="meter"
        aria-valuemin={0}
        aria-valuemax={l}
        aria-valuenow={Math.min(s, l)}
        aria-label={kind === 'inr' ? 'Spend against the limit' : 'Tokens against the limit'}
      >
        <div
          className="h-full rounded-full"
          style={{
            width: `${Math.min(ratio, 1) * 100}%`,
            background:
              state === 'over'
                ? 'var(--status-critical)'
                : state === 'warn'
                  ? 'var(--status-warning)'
                  : 'var(--chart-1)',
          }}
        />
        <span
          className="absolute -top-0.5 h-3 w-0.5 rounded-full bg-foreground/40"
          style={{ left: `${warnPct}%` }}
          title={`Warning at ${warnPct}%`}
          aria-hidden
        />
      </div>
    </div>
  );
}
