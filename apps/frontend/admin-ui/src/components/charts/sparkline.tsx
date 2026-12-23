import { useId } from 'react';

/**
 * A tiny trend line for a stat tile, drawn as plain SVG (no axes, no
 * tooltip: the tile's number is the reading; the line only shows shape).
 * Gaps (null) break the line instead of pretending to be zero.
 */
export function Sparkline({
  values,
  color = 'var(--chart-1)',
  height = 32,
  className,
}: {
  values: Array<number | null>;
  color?: string;
  height?: number;
  className?: string;
}) {
  const gradient = useId();
  const nums = values.filter((v): v is number => v !== null && Number.isFinite(v));
  if (values.length < 2 || nums.length === 0) {
    return <div style={{ height }} className={className} aria-hidden />;
  }
  const W = 100;
  const min = Math.min(...nums, 0);
  const max = Math.max(...nums);
  const span = max - min || 1;
  const x = (i: number) => (i / (values.length - 1)) * W;
  const y = (v: number) => height - 2 - ((v - min) / span) * (height - 4);

  // One path per run of numbers between gaps.
  const runs: Array<Array<[number, number]>> = [];
  let run: Array<[number, number]> = [];
  values.forEach((v, i) => {
    if (v === null || !Number.isFinite(v)) {
      if (run.length) runs.push(run);
      run = [];
    } else run.push([x(i), y(v)]);
  });
  if (run.length) runs.push(run);

  return (
    <svg
      viewBox={`0 0 ${W} ${height}`}
      preserveAspectRatio="none"
      className={className}
      style={{ height, width: '100%' }}
      aria-hidden
    >
      <defs>
        <linearGradient id={gradient} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity={0.18} />
          <stop offset="100%" stopColor={color} stopOpacity={0} />
        </linearGradient>
      </defs>
      {runs.map((r, i) => {
        const line = r.map(([px, py], j) => `${j ? 'L' : 'M'}${px},${py}`).join(' ');
        const area = `${line} L${r.at(-1)![0]},${height} L${r[0]![0]},${height} Z`;
        return (
          <g key={i}>
            <path d={area} fill={`url(#${gradient})`} />
            <path
              d={line}
              fill="none"
              stroke={color}
              strokeWidth={1.5}
              vectorEffect="non-scaling-stroke"
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          </g>
        );
      })}
    </svg>
  );
}
