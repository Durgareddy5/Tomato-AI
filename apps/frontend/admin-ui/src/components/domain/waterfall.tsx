import { Bot, Sparkles, Wrench } from 'lucide-react';
import { Link } from 'react-router';
import type { Span, TraceSummary } from '@/api/types';
import { cn } from '@/utils/cn';
import { formatMs } from '@/utils/format';

export interface WaterfallRow {
  id: string;
  parentId: string | null;
  kind: 'llm' | 'tool' | 'agent';
  label: string;
  detail?: string;
  start: number;
  duration: number;
  failed: boolean;
  to?: string;
  current?: boolean;
}

/** Gateway requests and agent spans of one trace, as rows. Both start at created_at. */
export function waterfallRows(
  requests: TraceSummary[],
  spans: Span[],
  linkOf: (requestId: string) => string,
  currentRequestId?: string,
): WaterfallRow[] {
  const rows: WaterfallRow[] = [
    ...requests.map((r): WaterfallRow => ({
      id: r.span_id,
      parentId: r.parent_span_id,
      kind: 'llm',
      label: r.model ?? r.requested_model ?? 'LLM call',
      detail: [
        r.fallback_used ? `fallback · ${r.attempt_count} attempts` : null,
        r.status !== 'success' ? r.status.replace(/_/g, ' ') : null,
      ]
        .filter(Boolean)
        .join(' · '),
      start: Date.parse(r.created_at),
      duration: r.latency_ms,
      failed: r.status !== 'success',
      to: linkOf(r.request_id),
      current: r.request_id === currentRequestId,
    })),
    ...spans.map((s): WaterfallRow => ({
      id: s.span_id,
      parentId: s.parent_span_id,
      kind: s.kind === 'agent' ? 'agent' : 'tool',
      label:
        s.kind === 'agent'
          ? `Agent turn${s.attrs['turn'] !== undefined ? ` ${String(s.attrs['turn'])}` : ''}`
          : String(s.attrs['tool.name'] ?? s.name.replace(/^tool\./, '')),
      detail:
        s.kind === 'agent'
          ? [s.attrs['stop.reason'], s.attrs['final.status']].filter(Boolean).join(' · ')
          : s.attrs['tool.error']
            ? String(s.attrs['tool.error'])
            : undefined,
      start: Date.parse(s.created_at),
      duration: s.duration_ms,
      failed: s.status === 'error',
    })),
  ];
  rows.sort((a, b) => a.start - b.start || rank(a) - rank(b));
  return rows;
}

// A parent (the agent turn) sorts before a child that starts in the same millisecond.
const rank = (r: WaterfallRow) => (r.kind === 'agent' ? 0 : 1);

const ICON = { llm: Sparkles, tool: Wrench, agent: Bot };
const BAR = {
  llm: 'bg-[var(--chart-1)]',
  tool: 'bg-[var(--chart-7)]',
  agent: 'bg-[var(--chart-3)]',
};

/**
 * A timeline of a trace: each bar starts where its call started and is as
 * long as it took, on one shared axis. Children are indented under their
 * parent span. Failures carry the word, not only the colour.
 */
export function Waterfall({ rows }: { rows: WaterfallRow[] }) {
  if (rows.length === 0) return null;
  const t0 = Math.min(...rows.map((r) => r.start));
  const t1 = Math.max(...rows.map((r) => r.start + r.duration));
  const total = Math.max(t1 - t0, 1);

  const ids = new Map(rows.map((r) => [r.id, r]));
  const depthOf = (r: WaterfallRow, seen = 0): number => {
    const parent = r.parentId ? ids.get(r.parentId) : undefined;
    return parent && seen < 8 ? depthOf(parent, seen + 1) + 1 : 0;
  };

  return (
    <div>
      <div className="mb-2 hidden items-center text-[11px] text-subtle sm:flex">
        <span className="w-[38%] shrink-0">Step</span>
        <span className="relative flex-1">
          <span>0</span>
          <span className="absolute left-1/2 -translate-x-1/2">{formatMs(total / 2)}</span>
          <span className="absolute right-0">{formatMs(total)}</span>
        </span>
      </div>
      <ul className="flex flex-col gap-1">
        {rows.map((r) => {
          const Icon = ICON[r.kind];
          const left = ((r.start - t0) / total) * 100;
          const width = Math.max((r.duration / total) * 100, 0.6);
          const depth = depthOf(r);
          const label = (
            <span className="flex min-w-0 items-center gap-1.5" style={{ paddingLeft: depth * 14 }}>
              <Icon
                className={cn(
                  'size-3.5 shrink-0',
                  r.kind === 'llm'
                    ? 'text-[var(--chart-1)]'
                    : r.kind === 'tool'
                      ? 'text-[var(--chart-7)]'
                      : 'text-[var(--chart-3)]',
                )}
                aria-hidden
              />
              <span className={cn('truncate', r.current && 'font-semibold')}>{r.label}</span>
              {r.failed && (
                <span className="shrink-0 rounded bg-danger-soft px-1 text-[10.5px] font-medium text-danger-foreground">
                  failed
                </span>
              )}
            </span>
          );
          const content = (
            <div
              className={cn(
                'flex flex-col gap-1 rounded-md px-2 py-1.5 text-[13px] sm:flex-row sm:items-center sm:gap-0',
                r.current
                  ? 'bg-primary-soft/60 ring-1 ring-primary/20'
                  : r.to && 'hover:bg-surface-hover',
              )}
            >
              <div className="min-w-0 sm:w-[38%] sm:shrink-0 sm:pr-3">
                {label}
                {r.detail && (
                  <span
                    className="block truncate text-[11.5px] text-muted"
                    style={{ paddingLeft: depth * 14 + 20 }}
                  >
                    {r.detail}
                  </span>
                )}
              </div>
              <div className="relative h-5 flex-1">
                <div className="absolute inset-y-[9px] right-0 left-0 rounded-full bg-surface-2" />
                <div
                  className={cn(
                    'absolute top-1 h-3 rounded-[3px]',
                    BAR[r.kind],
                    r.failed &&
                      'opacity-60 [background-image:repeating-linear-gradient(45deg,transparent_0_3px,rgb(255_255_255/0.45)_3px_5px)]',
                  )}
                  style={{ left: `${left}%`, width: `${width}%` }}
                />
                <span
                  className="tabular absolute top-0 text-[11px] leading-5 text-muted"
                  style={
                    left + width > 78
                      ? { right: `${100 - left + 1}%` }
                      : { left: `calc(${left + width}% + 6px)` }
                  }
                >
                  {formatMs(r.duration)}
                </span>
              </div>
            </div>
          );
          return (
            <li key={`${r.kind}-${r.id}`}>
              {r.to && !r.current ? (
                <Link to={r.to} className="block rounded-md">
                  {content}
                </Link>
              ) : (
                content
              )}
            </li>
          );
        })}
      </ul>
      <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-1 border-t border-border pt-3 text-xs text-muted">
        <li className="flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm bg-[var(--chart-3)]" aria-hidden /> Agent turn
        </li>
        <li className="flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm bg-[var(--chart-1)]" aria-hidden /> LLM call
          (gateway)
        </li>
        <li className="flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm bg-[var(--chart-7)]" aria-hidden /> Tool call
        </li>
        <li className="flex items-center gap-1.5">
          <span
            className="size-2.5 rounded-sm bg-[var(--chart-1)] opacity-60 [background-image:repeating-linear-gradient(45deg,transparent_0_2px,rgb(255_255_255/0.5)_2px_3px)]"
            aria-hidden
          />{' '}
          Failed (striped)
        </li>
      </ul>
    </div>
  );
}
