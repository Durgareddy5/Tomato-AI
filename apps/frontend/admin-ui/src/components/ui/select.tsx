import { Check, ChevronDown } from 'lucide-react';
import { Select as S } from 'radix-ui';
import type { ReactNode } from 'react';
import { cn } from '@/utils/cn';

export interface SelectOption<V extends string> {
  value: V;
  label: ReactNode;
  /** A second line or a muted suffix. */
  hint?: ReactNode;
  disabled?: boolean;
}

/**
 * A single-choice select (Radix): keyboard, type-ahead and screen readers
 * work like a native one, but it looks the same on every platform.
 * Radix forbids an empty-string value, so "no choice" is a real option value.
 */
export function Select<V extends string>({
  value,
  onValueChange,
  options,
  placeholder,
  className,
  id,
  disabled,
  size = 'md',
  'aria-label': ariaLabel,
  'aria-describedby': describedBy,
  'aria-invalid': invalid,
  icon,
}: {
  value: V | undefined;
  onValueChange: (value: V) => void;
  options: ReadonlyArray<SelectOption<V>>;
  placeholder?: string;
  className?: string;
  id?: string;
  disabled?: boolean;
  size?: 'sm' | 'md';
  'aria-label'?: string;
  'aria-describedby'?: string;
  'aria-invalid'?: true;
  icon?: ReactNode;
}) {
  return (
    <S.Root value={value} onValueChange={(v) => onValueChange(v as V)} disabled={disabled}>
      <S.Trigger
        id={id}
        aria-label={ariaLabel}
        aria-describedby={describedBy}
        aria-invalid={invalid}
        className={cn(
          'inline-flex w-full min-w-0 items-center gap-2 rounded-lg border border-border bg-surface text-left text-foreground shadow-card transition-colors',
          'hover:border-border-strong focus-visible:border-primary focus-visible:ring-3 focus-visible:ring-primary/15 focus-visible:outline-none',
          'disabled:cursor-not-allowed disabled:opacity-60 data-placeholder:text-subtle aria-invalid:border-danger',
          size === 'sm' ? 'h-8 px-2.5 text-[13px]' : 'h-9 px-3 text-sm',
          className,
        )}
      >
        {icon && <span className="shrink-0 text-muted [&_svg]:size-4">{icon}</span>}
        <span className="min-w-0 flex-1 truncate">
          <S.Value placeholder={placeholder} />
        </span>
        <S.Icon>
          <ChevronDown className="size-4 shrink-0 text-subtle" />
        </S.Icon>
      </S.Trigger>
      <S.Portal>
        <S.Content
          position="popper"
          sideOffset={4}
          collisionPadding={8}
          className="animate-in z-[60] max-h-[min(var(--radix-select-content-available-height),22rem)] min-w-[var(--radix-select-trigger-width)] overflow-hidden rounded-lg border border-border bg-surface shadow-pop"
        >
          <S.Viewport className="p-1">
            {options.map((o) => (
              <S.Item
                key={o.value}
                value={o.value}
                disabled={o.disabled}
                className={cn(
                  'relative flex cursor-default items-center gap-2 rounded-md py-1.5 pr-8 pl-2 text-[13px] outline-none select-none',
                  'data-disabled:opacity-50 data-highlighted:bg-surface-hover',
                )}
              >
                <S.ItemText>{o.label}</S.ItemText>
                {o.hint && <span className="ml-auto text-xs text-subtle">{o.hint}</span>}
                <S.ItemIndicator className="absolute right-2 inline-flex">
                  <Check className="size-3.5 text-primary" />
                </S.ItemIndicator>
              </S.Item>
            ))}
          </S.Viewport>
        </S.Content>
      </S.Portal>
    </S.Root>
  );
}
