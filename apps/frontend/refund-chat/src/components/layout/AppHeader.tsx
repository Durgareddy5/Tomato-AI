import { LogOut } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';

export function Brand() {
  return (
    <div className="flex items-center gap-2">
      <img src="/favicon.svg" alt="" className="h-7 w-7" />
      <span className="text-base font-semibold tracking-tight">
        Tomato <span className="font-normal text-zinc-500">Support</span>
      </span>
    </div>
  );
}

export function AppHeader({
  name,
  onSignOut,
  children,
}: {
  name: string;
  onSignOut: () => void;
  children?: ReactNode;
}) {
  return (
    <header className="flex h-14 shrink-0 items-center justify-between border-b border-zinc-200 bg-white px-4">
      <Brand />
      <div className="flex items-center gap-3">
        {children}
        <span className="hidden text-sm text-zinc-600 sm:inline">{name}</span>
        <Button variant="ghost" size="sm" onClick={onSignOut} aria-label="Sign out">
          <LogOut className="h-4 w-4" /> Sign out
        </Button>
      </div>
    </header>
  );
}
