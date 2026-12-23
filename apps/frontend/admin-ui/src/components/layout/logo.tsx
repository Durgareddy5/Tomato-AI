import { cn } from '@/utils/cn';

/** The tomato mark (the same drawing as public/favicon.svg). */
export function LogoMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={cn('size-7 shrink-0', className)} aria-hidden>
      <circle cx="16" cy="18" r="12" fill="#e5484d" />
      <path d="M16 6c-2 0-4 1-5 3 2 0 3 1 5 1s3-1 5-1c-1-2-3-3-5-3z" fill="#30a46c" />
      <rect x="15" y="2" width="2" height="5" rx="1" fill="#30a46c" />
    </svg>
  );
}

export function Logo({ collapsed }: { collapsed?: boolean }) {
  return (
    <span className="flex min-w-0 items-center gap-2.5">
      <LogoMark />
      {!collapsed && (
        <span className="min-w-0 leading-tight">
          <span className="block truncate text-sm font-semibold tracking-tight text-foreground">
            Tomato AI
          </span>
          <span className="block truncate text-[11px] text-muted">Platform console</span>
        </span>
      )}
    </span>
  );
}
