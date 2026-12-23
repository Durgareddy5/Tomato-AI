import { AlertDialog as A } from 'radix-ui';
import { type ReactNode, useState } from 'react';
import { cn } from '@/utils/cn';
import { Button } from './button';
import { Input } from './input';

/**
 * Confirmation for a consequential action. `confirmText` makes the person
 * type a word (a team name) before a destructive change can go ahead.
 * The dialog stays open while `onConfirm` runs and closes when it resolves;
 * a failure leaves it open (the caller shows the error).
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  tone = 'danger',
  confirmText,
  onConfirm,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description: ReactNode;
  confirmLabel: string;
  tone?: 'danger' | 'primary';
  confirmText?: string;
  onConfirm: () => Promise<unknown>;
  children?: ReactNode;
}) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const blocked = confirmText !== undefined && typed.trim() !== confirmText;

  const change = (next: boolean) => {
    if (busy) return;
    if (!next) setTyped('');
    onOpenChange(next);
  };

  return (
    <A.Root open={open} onOpenChange={change}>
      <A.Portal>
        <A.Overlay className="animate-fade fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px]" />
        <A.Content
          className={cn(
            'animate-in fixed z-50 w-full border border-border bg-surface shadow-pop',
            'inset-x-0 bottom-0 rounded-t-2xl sm:inset-auto sm:top-1/2 sm:left-1/2 sm:max-w-md sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-xl',
          )}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (blocked || busy) return;
              setBusy(true);
              onConfirm()
                .then(() => {
                  setTyped('');
                  onOpenChange(false);
                })
                .catch(() => {})
                .finally(() => setBusy(false));
            }}
          >
            <div className="px-5 pt-5 pb-4">
              <A.Title className="text-[15px] font-semibold">{title}</A.Title>
              <A.Description className="mt-1.5 text-[13px] leading-relaxed text-muted">
                {description}
              </A.Description>
              {children && <div className="mt-4">{children}</div>}
              {confirmText !== undefined && (
                <div className="mt-4">
                  <label className="text-[13px] text-muted" htmlFor="confirm-text">
                    Type{' '}
                    <span className="font-mono font-medium text-foreground">{confirmText}</span> to
                    confirm
                  </label>
                  <Input
                    id="confirm-text"
                    className="mt-1.5"
                    autoComplete="off"
                    value={typed}
                    onChange={(e) => setTyped(e.target.value)}
                  />
                </div>
              )}
            </div>
            <div className="flex flex-col-reverse gap-2 border-t border-border bg-surface-2/50 px-5 py-3 sm:flex-row sm:justify-end">
              <A.Cancel asChild>
                <Button disabled={busy}>Cancel</Button>
              </A.Cancel>
              <Button
                type="submit"
                variant={tone === 'danger' ? 'danger' : 'primary'}
                disabled={blocked}
                loading={busy}
              >
                {confirmLabel}
              </Button>
            </div>
          </form>
        </A.Content>
      </A.Portal>
    </A.Root>
  );
}
