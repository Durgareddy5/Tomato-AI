import { Tabs as T } from 'radix-ui';
import type { ComponentProps } from 'react';
import { cn } from '@/utils/cn';

export const Tabs = T.Root;
export const TabsContent = ({ className, ...props }: ComponentProps<typeof T.Content>) => (
  <T.Content className={cn('outline-none', className)} {...props} />
);

/** An underlined tab row that scrolls sideways on a narrow screen instead of wrapping. */
export function TabsList({ className, ...props }: ComponentProps<typeof T.List>) {
  return (
    <T.List
      className={cn(
        'scrollbar-thin -mx-1 flex gap-1 overflow-x-auto border-b border-border px-1',
        className,
      )}
      {...props}
    />
  );
}

export function TabsTrigger({ className, ...props }: ComponentProps<typeof T.Trigger>) {
  return (
    <T.Trigger
      className={cn(
        'relative -mb-px flex shrink-0 items-center gap-1.5 border-b-2 border-transparent px-2.5 pt-1.5 pb-2.5 text-[13px] font-medium whitespace-nowrap text-muted transition-colors',
        'hover:text-foreground data-[state=active]:border-primary data-[state=active]:text-foreground',
        '[&_svg]:size-4',
        className,
      )}
      {...props}
    />
  );
}
