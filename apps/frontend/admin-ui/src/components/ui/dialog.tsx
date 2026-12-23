import { X } from 'lucide-react';
import { Dialog as D } from 'radix-ui';
import type { ReactNode } from 'react';
import { cn } from '@/utils/cn';

export const Dialog = D.Root;
export const DialogTrigger = D.Trigger;
export const DialogClose = D.Close;

/**
 * A centred modal. On a phone it becomes a bottom sheet the full width of
 * the screen, so forms stay usable with one thumb. Focus is trapped and
 * Escape closes it (Radix).
 */
export function DialogContent({
  title,
  description,
  children,
  footer,
  className,
  size = 'md',
}: {
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  className?: string;
  size?: 'sm' | 'md' | 'lg' | 'xl';
}) {
  return (
    <D.Portal>
      <D.Overlay className="animate-fade fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px]" />
      <D.Content
        className={cn(
          'animate-in fixed z-50 flex max-h-[min(90dvh,48rem)] w-full flex-col border border-border bg-surface shadow-pop',
          'inset-x-0 bottom-0 rounded-t-2xl sm:inset-auto sm:top-1/2 sm:left-1/2 sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-xl',
          size === 'sm' && 'sm:max-w-sm',
          size === 'md' && 'sm:max-w-lg',
          size === 'lg' && 'sm:max-w-2xl',
          size === 'xl' && 'sm:max-w-4xl',
          className,
        )}
        {...(!description && { 'aria-describedby': undefined })}
      >
        <div className="flex items-start justify-between gap-4 border-b border-border px-5 py-4">
          <div className="min-w-0">
            <D.Title className="text-[15px] font-semibold text-foreground">{title}</D.Title>
            {description && (
              <D.Description className="mt-1 text-[13px] text-muted">{description}</D.Description>
            )}
          </div>
          <D.Close
            className="-mt-1 -mr-1.5 rounded-md p-1.5 text-subtle transition-colors hover:bg-surface-hover hover:text-foreground"
            aria-label="Close"
          >
            <X className="size-4" />
          </D.Close>
        </div>
        {children && <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>}
        {footer && (
          <div className="flex flex-col-reverse gap-2 border-t border-border bg-surface-2/50 px-5 py-3 sm:flex-row sm:justify-end">
            {footer}
          </div>
        )}
      </D.Content>
    </D.Portal>
  );
}

/** A panel sliding in from the right (detail views, filters on mobile). */
export function SheetContent({
  title,
  description,
  children,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <D.Portal>
      <D.Overlay className="animate-fade fixed inset-0 z-50 bg-black/40" />
      <D.Content
        className={cn(
          'animate-sheet fixed inset-y-0 right-0 z-50 flex w-full max-w-xl flex-col border-l border-border bg-surface shadow-pop',
          className,
        )}
        {...(!description && { 'aria-describedby': undefined })}
      >
        <div className="flex items-start justify-between gap-4 border-b border-border px-5 py-4">
          <div className="min-w-0">
            <D.Title className="truncate text-[15px] font-semibold">{title}</D.Title>
            {description && (
              <D.Description className="mt-1 text-[13px] text-muted">{description}</D.Description>
            )}
          </div>
          <D.Close
            className="rounded-md p-1.5 text-subtle hover:bg-surface-hover hover:text-foreground"
            aria-label="Close"
          >
            <X className="size-4" />
          </D.Close>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
      </D.Content>
    </D.Portal>
  );
}
