import type { HTMLAttributes, ReactNode } from 'react';
import { cn } from '@/utils/cn';

const TONES = {
  neutral: 'bg-surface-2 text-muted ring-border',
  primary: 'bg-primary-soft text-primary-soft-foreground ring-primary/20',
  success: 'bg-success-soft text-success-foreground ring-success/20',
  warning: 'bg-warning-soft text-warning-foreground ring-warning/25',
  danger: 'bg-danger-soft text-danger-foreground ring-danger/20',
  info: 'bg-info-soft text-info-foreground ring-info/20',
} as const;

export type Tone = keyof typeof TONES;

export function Badge({
  tone = 'neutral',
  className,
  icon,
  children,
  ...props
}: HTMLAttributes<HTMLSpanElement> & { tone?: Tone; icon?: ReactNode }) {
  return (
    <span
      className={cn(
        'inline-flex h-5 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11.5px] font-medium whitespace-nowrap ring-1 ring-inset',
        '[&_svg]:size-3',
        TONES[tone],
        className,
      )}
      {...props}
    >
      {icon}
      {children}
    </span>
  );
}

/**
 * A state dot with its word: colour is never the only signal (WCAG 1.4.1),
 * so the label always travels with it.
 */
export function StatusDot({
  tone,
  children,
  pulse,
  className,
}: {
  tone: Tone;
  children: ReactNode;
  pulse?: boolean;
  className?: string;
}) {
  const dot = {
    neutral: 'bg-subtle',
    primary: 'bg-primary',
    success: 'bg-success',
    warning: 'bg-warning',
    danger: 'bg-danger',
    info: 'bg-info',
  }[tone];
  return (
    <span className={cn('inline-flex items-center gap-1.5 text-[13px]', className)}>
      <span className="relative inline-flex size-2">
        {pulse && (
          <span className={cn('absolute inset-0 animate-ping rounded-full opacity-60', dot)} />
        )}
        <span className={cn('relative inline-flex size-2 rounded-full', dot)} />
      </span>
      {children}
    </span>
  );
}
