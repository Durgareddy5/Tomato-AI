import { BarChart3, Table2 } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { Card } from '@/components/ui/card';
import { EmptyState, ErrorState, Skeleton } from '@/components/ui/feedback';
import { Segmented } from '@/components/ui/segmented';
import { Table, TD, TH, THead, TR } from '@/components/ui/table';

export interface TableView {
  columns: Array<{ key: string; label: string; align?: 'right' }>;
  rows: Array<Record<string, ReactNode>>;
}

/**
 * A chart in a card, with a chart/table switch: the table is the
 * accessible (and exact) reading of the same numbers.
 */
export function ChartCard({
  title,
  description,
  legend,
  table,
  children,
  isLoading,
  error,
  onRetry,
  empty,
  emptyText = 'No requests in this window.',
  height = 240,
  actions,
}: {
  title: ReactNode;
  description?: ReactNode;
  legend?: ReactNode;
  table?: TableView;
  children: ReactNode;
  isLoading?: boolean;
  error?: unknown;
  onRetry?: () => void;
  empty?: boolean;
  emptyText?: string;
  height?: number;
  actions?: ReactNode;
}) {
  const [view, setView] = useState<'chart' | 'table'>('chart');
  return (
    <Card className="flex min-w-0 flex-col">
      <div className="flex flex-wrap items-start justify-between gap-2 px-4 pt-4 sm:px-5">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold">{title}</h2>
          {description && <p className="mt-0.5 text-xs text-muted">{description}</p>}
        </div>
        <div className="flex items-center gap-2">
          {actions}
          {table && (
            <Segmented
              size="sm"
              aria-label="Show as"
              value={view}
              onValueChange={setView}
              options={[
                { value: 'chart', label: <BarChart3 aria-label="Chart" />, title: 'Chart' },
                { value: 'table', label: <Table2 aria-label="Table" />, title: 'Table' },
              ]}
            />
          )}
        </div>
      </div>
      {legend && view === 'chart' && !isLoading && !error && !empty && (
        <div className="px-4 pt-3 sm:px-5">{legend}</div>
      )}
      <div className="min-w-0 flex-1 px-2 pt-3 pb-3 sm:px-3">
        {isLoading ? (
          <div role="status" aria-label="Loading" className="px-2">
            <Skeleton className="w-full" style={{ height }} />
          </div>
        ) : error ? (
          <ErrorState error={error} onRetry={onRetry} />
        ) : empty ? (
          <div style={{ height }} className="flex items-center justify-center">
            <EmptyState className="py-0" title={emptyText} />
          </div>
        ) : view === 'table' && table ? (
          <div className="scrollbar-thin overflow-y-auto" style={{ maxHeight: height + 24 }}>
            <Table>
              <THead className="sticky top-0">
                <tr>
                  {table.columns.map((c) => (
                    <TH key={c.key} align={c.align}>
                      {c.label}
                    </TH>
                  ))}
                </tr>
              </THead>
              <tbody>
                {table.rows.map((r, i) => (
                  <TR key={i}>
                    {table.columns.map((c) => (
                      <TD key={c.key} align={c.align} className="h-8">
                        {r[c.key]}
                      </TD>
                    ))}
                  </TR>
                ))}
              </tbody>
            </Table>
          </div>
        ) : (
          children
        )}
      </div>
    </Card>
  );
}
