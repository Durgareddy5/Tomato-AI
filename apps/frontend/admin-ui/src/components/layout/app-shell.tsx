import { Menu as MenuIcon, Search, X } from 'lucide-react';
import { Dialog } from 'radix-ui';
import { useEffect, useState } from 'react';
import { Outlet, useLocation } from 'react-router';
import { cn } from '@/utils/cn';
import { CommandPalette, shortcutLabel } from './command-palette';
import { Logo } from './logo';
import { Sidebar, SidebarNav } from './sidebar';
import { TeamSwitcher } from './team-switcher';
import { ThemeToggle, UserMenu } from './user-menu';

const SIDEBAR_KEY = 'tomato-console-sidebar';

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_KEY) === 'collapsed';
  } catch {
    return false;
  }
}

/**
 * The frame of every signed-in page: sidebar (a drawer below 1024 px), a top
 * bar with the team scope, search, theme and account, and the page.
 */
export function AppShell() {
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [drawer, setDrawer] = useState(false);
  const [palette, setPalette] = useState(false);
  const location = useLocation();

  // A new page starts at the top (the browser does it for full loads only).
  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [location.pathname]);

  const toggle = () => {
    setCollapsed((c) => {
      try {
        localStorage.setItem(SIDEBAR_KEY, c ? 'expanded' : 'collapsed');
      } catch {
        // Not remembered in private mode.
      }
      return !c;
    });
  };

  return (
    <div className="flex min-h-dvh bg-background">
      <a
        href="#main"
        className="sr-only z-[70] rounded-md bg-surface px-3 py-2 text-sm shadow-pop focus:not-sr-only focus:fixed focus:top-3 focus:left-3"
      >
        Skip to content
      </a>
      <Sidebar collapsed={collapsed} onToggle={toggle} />

      <Dialog.Root open={drawer} onOpenChange={setDrawer}>
        <Dialog.Portal>
          <Dialog.Overlay className="animate-fade fixed inset-0 z-50 bg-black/40 lg:hidden" />
          <Dialog.Content
            className="animate-drawer fixed inset-y-0 left-0 z-50 flex w-72 max-w-[85vw] flex-col border-r border-border bg-surface shadow-pop lg:hidden"
            aria-describedby={undefined}
          >
            <Dialog.Title className="sr-only">Navigation</Dialog.Title>
            <div className="flex h-14 items-center justify-between px-4">
              <Logo />
              <Dialog.Close
                className="rounded-md p-1.5 text-muted hover:bg-surface-hover hover:text-foreground"
                aria-label="Close navigation"
              >
                <X className="size-4" />
              </Dialog.Close>
            </div>
            <div className="flex-1 overflow-y-auto px-3 py-3">
              <SidebarNav onNavigate={() => setDrawer(false)} />
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-40 flex h-14 items-center gap-2 border-b border-border bg-surface/85 px-3 backdrop-blur-md sm:gap-3 sm:px-5">
          <button
            type="button"
            onClick={() => setDrawer(true)}
            className="inline-flex size-8 items-center justify-center rounded-md text-muted hover:bg-surface-hover hover:text-foreground lg:hidden"
            aria-label="Open navigation"
          >
            <MenuIcon className="size-5" />
          </button>
          <TeamSwitcher className="min-w-0" />
          <div className="flex-1" />
          <button
            type="button"
            onClick={() => setPalette(true)}
            className={cn(
              'inline-flex h-8 items-center gap-2 rounded-lg border border-border bg-surface-2/60 text-[13px] text-subtle transition-colors hover:border-border-strong hover:text-muted',
              'w-8 justify-center md:w-64 md:justify-start md:px-2.5',
            )}
            aria-label="Search and commands"
          >
            <Search className="size-4 shrink-0" />
            <span className="hidden flex-1 text-left md:inline">Search or jump to…</span>
            <kbd className="hidden rounded border border-border bg-surface px-1.5 font-mono text-[10px] md:inline">
              {shortcutLabel()}
            </kbd>
          </button>
          <ThemeToggle />
          <UserMenu />
        </header>
        <main id="main" tabIndex={-1} className="flex-1 outline-none">
          <div className="mx-auto w-full max-w-[1400px] px-3 py-5 sm:px-5 lg:px-8 lg:py-7">
            <Outlet />
          </div>
        </main>
      </div>
      <CommandPalette open={palette} onOpenChange={setPalette} />
    </div>
  );
}
