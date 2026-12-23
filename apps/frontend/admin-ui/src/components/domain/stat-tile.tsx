import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { Sparkline } from '@/components/charts/sparkline';
import { Card } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/feedback';
import { Tooltip } from '@/components/ui/tooltip';
import { cn } from '@/utils/cn';

/**
 * A headline number: the value is the reading, the sparkline only the
 * shape of the window. `tone` marks a threshold crossed (with words in
 * `detail`, never by colour alone).
 */
export function StatTile({
  label,
  value,
  detail,
  trend,
  color,
  isLoading,
  tone,
  help,
  to,
}: {
  label: string;
  value: ReactNode;
  detail?: ReactNode;
  trend?: Array<number | null>;
  color?: string;
  isLoading?: boolean;
  tone?: 'warning' | 'danger';
  help?: string;
  /** Drill-down: the whole tile links to the matching list. */
  to?: string;
}) {
  const body = (
    <Card
      className={cn(
        'flex h-full min-w-0 flex-col justify-between gap-3 p-4',
        to && 'transition-colors group-hover:border-border-strong',
      )}
    >
      <div className="min-w-0">
        <div className="flex items-center gap-1.5">
          {tone && (
            <span
              className={cn(
                'size-1.5 rounded-full',
                tone === 'danger' ? 'bg-danger' : 'bg-warning',
              )}
              aria-hidden
            />
          )}
          {help ? (
            <Tooltip content={help}>
              <span
                tabIndex={0}
                className="cursor-help text-xs text-muted underline decoration-dotted underline-offset-2"
              >
                {label}
              </span>
            </Tooltip>
          ) : (
            <span className="text-xs text-muted">{label}</span>
          )}
        </div>
        {isLoading ? (
          <Skeleton className="mt-2 h-7 w-24" />
        ) : (
          <p className="tabular mt-1 truncate text-2xl font-semibold tracking-tight text-foreground">
            {value}
          </p>
        )}
        {detail && !isLoading && (
          <p
            className={cn(
              'mt-0.5 truncate text-xs',
              tone === 'danger'
                ? 'text-danger-foreground'
                : tone === 'warning'
                  ? 'text-warning-foreground'
                  : 'text-muted',
            )}
          >
            {detail}
          </p>
        )}
      </div>
      {trend && !isLoading && <Sparkline values={trend} color={color} />}
      {trend && isLoading && <Skeleton className="h-8 w-full" />}
    </Card>
  );
  if (!to) return body;
  return (
    <Link to={to} className="group block min-w-0 rounded-xl">
      {body}
    </Link>
  );
}
