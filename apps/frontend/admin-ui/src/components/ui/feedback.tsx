import { AlertTriangle, Inbox, Lock, RotateCw } from 'lucide-react';
import type { CSSProperties, ReactNode } from 'react';
import { ApiError, errorMessage } from '@/api/client';
import { cn } from '@/utils/cn';
import { Button } from './button';

export function Skeleton({ className, style }: { className?: string; style?: CSSProperties }) {
  return (
    <div
      className={cn('animate-pulse rounded-md bg-surface-2', className)}
      style={style}
      aria-hidden
    />
  );
}

/** Rows of a loading table, shaped like the real ones so nothing jumps. */
export function SkeletonRows({ rows = 6, className }: { rows?: number; className?: string }) {
  return (
    <div className={cn('flex flex-col gap-2 p-4', className)} role="status" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} className="h-8 w-full" />
      ))}
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn('flex flex-col items-center justify-center px-6 py-12 text-center', className)}
    >
      <div className="mb-3 flex size-10 items-center justify-center rounded-full bg-surface-2 text-subtle [&_svg]:size-5">
        {icon ?? <Inbox />}
      </div>
      <p className="text-sm font-medium text-foreground">{title}</p>
      {description && <p className="mt-1 max-w-sm text-[13px] text-muted">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

/**
 * A failed query: a 403 says plainly that the role does not allow it; any
 * other error offers a retry.
 */
export function ErrorState({
  error,
  onRetry,
  className,
}: {
  error: unknown;
  onRetry?: () => void;
  className?: string;
}) {
  if (error instanceof ApiError && error.status === 403) {
    return (
      <EmptyState
        className={className}
        icon={<Lock />}
        title="You don’t have access to this"
        description={error.message}
      />
    );
  }
  return (
    <EmptyState
      className={className}
      icon={<AlertTriangle />}
      title="Couldn’t load this"
      description={errorMessage(error)}
      action={
        onRetry && (
          <Button size="sm" onClick={onRetry}>
            <RotateCw /> Try again
          </Button>
        )
      }
    />
  );
}

/** An inline notice inside a page or card. */
export function Callout({
  tone = 'info',
  icon,
  title,
  children,
  action,
  className,
}: {
  tone?: 'info' | 'warning' | 'danger' | 'success';
  icon?: ReactNode;
  title?: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  const tones = {
    info: 'border-info/25 bg-info-soft text-info-foreground',
    warning: 'border-warning/30 bg-warning-soft text-warning-foreground',
    danger: 'border-danger/25 bg-danger-soft text-danger-foreground',
    success: 'border-success/25 bg-success-soft text-success-foreground',
  };
  return (
    <div
      className={cn(
        'flex flex-col gap-3 rounded-lg border px-4 py-3 text-[13px] sm:flex-row sm:items-center',
        tones[tone],
        className,
      )}
      role={tone === 'danger' || tone === 'warning' ? 'alert' : 'status'}
    >
      <div className="flex min-w-0 flex-1 gap-2.5">
        {icon && <span className="mt-0.5 shrink-0 [&_svg]:size-4">{icon}</span>}
        <div className="min-w-0">
          {title && <p className="font-medium">{title}</p>}
          {children && <div className={cn(title && 'mt-0.5', 'opacity-90')}>{children}</div>}
        </div>
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}
