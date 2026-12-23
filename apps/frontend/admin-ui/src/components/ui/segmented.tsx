import { ToggleGroup } from 'radix-ui';
import type { ReactNode } from 'react';
import { cn } from '@/utils/cn';

/** A compact one-of-few switch (time windows, chart/table). Arrow keys move between options. */
export function Segmented<V extends string>({
  value,
  onValueChange,
  options,
  className,
  'aria-label': ariaLabel,
  size = 'md',
}: {
  value: V;
  onValueChange: (value: V) => void;
  options: ReadonlyArray<{ value: V; label: ReactNode; title?: string }>;
  className?: string;
  'aria-label': string;
  size?: 'sm' | 'md';
}) {
  return (
    <ToggleGroup.Root
      type="single"
      value={value}
      // Radix sends '' when the active item is clicked again: keep the selection.
      onValueChange={(v) => v && onValueChange(v as V)}
      aria-label={ariaLabel}
      className={cn(
        'inline-flex shrink-0 items-center rounded-lg border border-border bg-surface-2 p-0.5',
        className,
      )}
    >
      {options.map((o) => (
        <ToggleGroup.Item
          key={o.value}
          value={o.value}
          title={o.title}
          className={cn(
            'inline-flex items-center justify-center gap-1 rounded-md font-medium text-muted transition-colors [&_svg]:size-3.5',
            'hover:text-foreground data-[state=on]:bg-surface data-[state=on]:text-foreground data-[state=on]:shadow-card',
            size === 'sm' ? 'h-6 px-2 text-xs' : 'h-7 px-2.5 text-[13px]',
          )}
        >
          {o.label}
        </ToggleGroup.Item>
      ))}
    </ToggleGroup.Root>
  );
}
