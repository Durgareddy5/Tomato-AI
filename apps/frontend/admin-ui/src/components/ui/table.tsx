import type { HTMLAttributes, TdHTMLAttributes, ThHTMLAttributes } from 'react';
import { cn } from '@/utils/cn';

/**
 * Data tables. A wide table scrolls sideways inside its card on a phone
 * rather than squeezing columns into unreadable widths.
 */
export function Table({ className, ...props }: HTMLAttributes<HTMLTableElement>) {
  return (
    <div className="scrollbar-thin w-full overflow-x-auto">
      <table className={cn('w-full border-collapse text-[13px]', className)} {...props} />
    </div>
  );
}

export function THead({ className, ...props }: HTMLAttributes<HTMLTableSectionElement>) {
  return (
    <thead
      className={cn('border-b border-border bg-surface-2/60 text-left', className)}
      {...props}
    />
  );
}

export function TH({
  className,
  align,
  ...props
}: ThHTMLAttributes<HTMLTableCellElement> & { align?: 'right' | 'center' }) {
  return (
    <th
      scope="col"
      className={cn(
        'h-9 px-3 text-xs font-medium whitespace-nowrap text-muted first:pl-4 last:pr-4 sm:first:pl-5 sm:last:pr-5',
        align === 'right' && 'text-right',
        align === 'center' && 'text-center',
        className,
      )}
      {...props}
    />
  );
}

export function TR({
  className,
  interactive,
  ...props
}: HTMLAttributes<HTMLTableRowElement> & { interactive?: boolean }) {
  return (
    <tr
      className={cn(
        'border-b border-border last:border-b-0',
        interactive && 'cursor-pointer transition-colors hover:bg-surface-hover/70',
        className,
      )}
      {...props}
    />
  );
}

export function TD({
  className,
  align,
  ...props
}: TdHTMLAttributes<HTMLTableCellElement> & { align?: 'right' | 'center' }) {
  return (
    <td
      className={cn(
        'h-11 px-3 align-middle whitespace-nowrap text-foreground first:pl-4 last:pr-4 sm:first:pl-5 sm:last:pr-5',
        align === 'right' && 'tabular text-right',
        align === 'center' && 'text-center',
        className,
      )}
      {...props}
    />
  );
}
