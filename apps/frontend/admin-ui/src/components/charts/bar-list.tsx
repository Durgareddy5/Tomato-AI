import type { ReactNode } from 'react';
import { Link } from 'react-router';

export interface BarListItem {
  key: string;
  label: ReactNode;
  value: number;
  display: string;
  /** A second number beside the bar (e.g. requests). */
  secondary?: string;
  to?: string;
}

/**
 * Ranked horizontal bars (spend by team, top routes): one colour, since
 * position and length already carry the comparison; the value is written
 * out, so the bars are a reading aid, not the only reading.
 */
export function BarList({
  items,
  color = 'var(--chart-1)',
  max: maxItems = 8,
  empty = 'Nothing in this window.',
}: {
  items: BarListItem[];
  color?: string;
  max?: number;
  empty?: string;
}) {
  if (items.length === 0) return <p className="py-8 text-center text-[13px] text-muted">{empty}</p>;
  const shown = items.slice(0, maxItems);
  const top = Math.max(...shown.map((i) => i.value), 0) || 1;
  return (
    <ul className="flex flex-col gap-2.5">
      {shown.map((item) => {
        const pct = Math.max(item.value > 0 ? 2 : 0, (item.value / top) * 100);
        const label = (
          <span className="block truncate text-[13px] text-foreground">{item.label}</span>
        );
        return (
          <li key={item.key}>
            <div className="mb-1 flex items-baseline justify-between gap-3">
              {item.to ? (
                <Link to={item.to} className="min-w-0 hover:underline">
                  {label}
                </Link>
              ) : (
                <span className="min-w-0">{label}</span>
              )}
              <span className="tabular shrink-0 text-[13px] font-medium">
                {item.display}
                {item.secondary && (
                  <span className="ml-2 font-normal text-muted">{item.secondary}</span>
                )}
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-2">
              <div
                className="h-full rounded-full"
                style={{ width: `${pct}%`, background: color }}
              />
            </div>
          </li>
        );
      })}
      {items.length > maxItems && (
        <li className="text-xs text-subtle">and {items.length - maxItems} more</li>
      )}
    </ul>
  );
}
