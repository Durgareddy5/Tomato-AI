import { Check } from 'lucide-react';
import { DropdownMenu as M } from 'radix-ui';
import type { ComponentProps, ReactNode } from 'react';
import { cn } from '@/utils/cn';

export const Menu = M.Root;
export const MenuTrigger = M.Trigger;

export function MenuContent({
  className,
  align = 'end',
  sideOffset = 6,
  ...props
}: ComponentProps<typeof M.Content>) {
  return (
    <M.Portal>
      <M.Content
        align={align}
        sideOffset={sideOffset}
        collisionPadding={8}
        className={cn(
          'animate-in z-50 min-w-48 overflow-hidden rounded-lg border border-border bg-surface p-1 shadow-pop',
          className,
        )}
        {...props}
      />
    </M.Portal>
  );
}

export function MenuItem({
  className,
  icon,
  danger,
  children,
  ...props
}: ComponentProps<typeof M.Item> & { icon?: ReactNode; danger?: boolean }) {
  return (
    <M.Item
      className={cn(
        'flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-[13px] outline-none select-none',
        'data-disabled:pointer-events-none data-disabled:opacity-50 data-highlighted:bg-surface-hover',
        danger ? 'text-danger-foreground' : 'text-foreground',
        '[&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted',
        danger && '[&_svg]:text-danger-foreground',
        className,
      )}
      {...props}
    >
      {icon}
      {children}
    </M.Item>
  );
}

export function MenuRadioGroup(props: ComponentProps<typeof M.RadioGroup>) {
  return <M.RadioGroup {...props} />;
}

export function MenuRadioItem({
  className,
  children,
  ...props
}: ComponentProps<typeof M.RadioItem>) {
  return (
    <M.RadioItem
      className={cn(
        'flex cursor-default items-center gap-2 rounded-md py-1.5 pr-2 pl-7 text-[13px] outline-none select-none data-highlighted:bg-surface-hover',
        'relative',
        className,
      )}
      {...props}
    >
      <M.ItemIndicator className="absolute left-2 inline-flex">
        <Check className="size-3.5 text-primary" />
      </M.ItemIndicator>
      {children}
    </M.RadioItem>
  );
}

export const MenuSeparator = () => <M.Separator className="-mx-1 my-1 h-px bg-border" />;

export const MenuLabel = ({ children }: { children: ReactNode }) => (
  <M.Label className="px-2 pt-1.5 pb-1 text-[11px] font-medium tracking-wide text-subtle uppercase">
    {children}
  </M.Label>
);
