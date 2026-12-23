import {
  Area,
  Bar,
  CartesianGrid,
  ComposedChart,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { WindowName } from '@/api/types';
import { formatDateTime } from '@/utils/format';

export interface Series {
  key: string;
  label: string;
  /** A CSS colour: var(--chart-n) for a series, var(--status-…) only for a state. */
  color: string;
  kind?: 'line' | 'area' | 'bar';
  stackId?: string;
}

export type ChartRow = { t: string } & Record<string, number | string | null>;

const TICK = { fill: 'var(--muted)', fontSize: 11 };

/** Bucket labels: clock time within a day, dates beyond. */
export function tickFormatter(window: WindowName) {
  const fmt =
    window === '7d'
      ? new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' })
      : new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
  return (iso: string) => fmt.format(new Date(iso));
}

/**
 * A time series on one y-axis (never two). Thin 2 px lines, bars with a
 * 2 px gap and rounded data ends, recessive grid, a crosshair tooltip that
 * lists every series at the hovered bucket.
 */
export function TimeChart({
  data,
  series,
  window,
  format,
  height = 240,
  yWidth = 48,
}: {
  data: ChartRow[];
  series: Series[];
  window: WindowName;
  format: (value: number) => string;
  height?: number;
  yWidth?: number;
}) {
  const hasBars = series.some((s) => s.kind === 'bar');
  return (
    <div style={{ height }} className="w-full">
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart
          data={data}
          margin={{ top: 8, right: 8, bottom: 0, left: 0 }}
          barCategoryGap={2}
        >
          <CartesianGrid vertical={false} stroke="var(--chart-grid)" />
          <XAxis
            dataKey="t"
            tickFormatter={tickFormatter(window)}
            tick={TICK}
            tickLine={false}
            axisLine={{ stroke: 'var(--chart-axis)' }}
            minTickGap={28}
          />
          <YAxis
            width={yWidth}
            tick={TICK}
            tickLine={false}
            axisLine={false}
            tickFormatter={(v: number) => format(v)}
            allowDecimals={false}
          />
          <Tooltip
            cursor={
              hasBars
                ? { fill: 'var(--surface-hover)', opacity: 0.7 }
                : { stroke: 'var(--chart-axis)', strokeWidth: 1 }
            }
            content={(props) => (
              <ChartTooltip
                active={props.active}
                payload={props.payload}
                label={props.label}
                series={series}
                format={format}
              />
            )}
            isAnimationActive={false}
          />
          {series.map((s, i) => {
            const last = !series.slice(i + 1).some((n) => n.stackId && n.stackId === s.stackId);
            if (s.kind === 'bar') {
              return (
                <Bar
                  key={s.key}
                  dataKey={s.key}
                  name={s.label}
                  fill={s.color}
                  stackId={s.stackId}
                  // Rounded ends on the top segment only; the stack's base sits on the axis.
                  radius={!s.stackId || last ? [4, 4, 0, 0] : 0}
                  maxBarSize={28}
                  isAnimationActive={false}
                />
              );
            }
            if (s.kind === 'area') {
              return (
                <Area
                  key={s.key}
                  type="monotone"
                  dataKey={s.key}
                  name={s.label}
                  stroke={s.color}
                  strokeWidth={2}
                  fill={s.color}
                  fillOpacity={0.12}
                  stackId={s.stackId}
                  dot={false}
                  activeDot={{ r: 4, stroke: 'var(--surface)', strokeWidth: 2 }}
                  isAnimationActive={false}
                />
              );
            }
            return (
              <Line
                key={s.key}
                type="monotone"
                dataKey={s.key}
                name={s.label}
                stroke={s.color}
                strokeWidth={2}
                dot={false}
                activeDot={{ r: 4, stroke: 'var(--surface)', strokeWidth: 2 }}
                connectNulls={false}
                isAnimationActive={false}
              />
            );
          })}
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

function ChartTooltip({
  active,
  payload,
  label,
  series,
  format,
}: {
  active?: boolean;
  payload?: ReadonlyArray<{ dataKey?: unknown; value?: unknown }>;
  label?: unknown;
  series: Series[];
  format: (value: number) => string;
}) {
  if (!active || !payload || payload.length === 0) return null;
  const byKey = new Map(payload.map((p) => [String(p.dataKey), p.value]));
  return (
    <div className="min-w-44 rounded-lg border border-border bg-surface px-3 py-2 text-xs shadow-pop">
      <p className="mb-1.5 font-medium text-foreground">{formatDateTime(String(label))}</p>
      <ul className="flex flex-col gap-1">
        {series.map((s) => {
          const v = byKey.get(s.key);
          return (
            <li key={s.key} className="flex items-center gap-2">
              <span
                className="size-2 shrink-0 rounded-sm"
                style={{ background: s.color }}
                aria-hidden
              />
              <span className="flex-1 text-muted">{s.label}</span>
              <span className="tabular font-medium text-foreground">
                {typeof v === 'number' ? format(v) : '—'}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** The legend: identity never by colour alone, so every series is named. */
export function ChartLegend({ series }: { series: Series[] }) {
  if (series.length < 2) return null;
  return (
    <ul className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
      {series.map((s) => (
        <li key={s.key} className="flex items-center gap-1.5">
          <span
            className={
              s.kind === 'line' || !s.kind ? 'h-0.5 w-3 rounded-full' : 'size-2.5 rounded-sm'
            }
            style={{ background: s.color }}
            aria-hidden
          />
          {s.label}
        </li>
      ))}
    </ul>
  );
}
