import { Tooltip as T } from 'radix-ui';
import type { ReactNode } from 'react';

export const TooltipProvider = T.Provider;

/** A short hint on hover and keyboard focus. The child must be focusable. */
export function Tooltip({
  content,
  children,
  side = 'top',
}: {
  content: ReactNode;
  children: ReactNode;
  side?: 'top' | 'bottom' | 'left' | 'right';
}) {
  if (content === null || content === undefined || content === '') return <>{children}</>;
  return (
    <T.Root>
      <T.Trigger asChild>{children}</T.Trigger>
      <T.Portal>
        <T.Content
          side={side}
          sideOffset={6}
          collisionPadding={8}
          className="animate-fade z-[60] max-w-xs rounded-md bg-zinc-900 px-2 py-1 text-xs leading-snug text-zinc-50 shadow-pop dark:bg-zinc-100 dark:text-zinc-900"
        >
          {content}
        </T.Content>
      </T.Portal>
    </T.Root>
  );
}
