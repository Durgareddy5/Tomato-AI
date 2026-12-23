import { PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { NavLink } from 'react-router';
import { NAV } from '@/app/nav';
import { useScope } from '@/app/scope';
import { Tooltip } from '@/components/ui/tooltip';
import { useAccess } from '@/modules/auth/useMe';
import { cn } from '@/utils/cn';
import { Logo } from './logo';

/**
 * The navigation. On a desktop it is a column that collapses to icons
 * (remembered); on a phone the same list renders inside a drawer.
 */
export function SidebarNav({
  collapsed = false,
  onNavigate,
}: {
  collapsed?: boolean;
  onNavigate?: () => void;
}) {
  const access = useAccess();
  const { search } = useScope();
  return (
    <nav aria-label="Main" className="flex flex-col gap-5">
      {NAV.map((group) => {
        const items = group.items.filter((i) => !i.adminOnly || access.isPlatformAdmin);
        if (items.length === 0) return null;
        return (
          <div key={group.section}>
            {collapsed ? (
              <div className="mx-3 mb-2 h-px bg-border" aria-hidden />
            ) : (
              <p className="mb-1 px-3 text-[11px] font-medium tracking-wider text-subtle uppercase">
                {group.section}
              </p>
            )}
            <ul className="flex flex-col gap-0.5">
              {items.map((item) => {
                const link = (
                  <NavLink
                    to={{ pathname: item.to, search }}
                    end={item.end}
                    onClick={onNavigate}
                    aria-label={collapsed ? item.label : undefined}
                    className={({ isActive }) =>
                      cn(
                        'group flex h-8 items-center gap-2.5 rounded-md px-3 text-[13px] font-medium transition-colors',
                        collapsed && 'justify-center px-0',
                        isActive
                          ? 'bg-primary-soft text-primary-soft-foreground'
                          : 'text-muted hover:bg-surface-hover hover:text-foreground',
                      )
                    }
                  >
                    <item.icon className="size-4 shrink-0" aria-hidden />
                    {!collapsed && <span className="truncate">{item.label}</span>}
                  </NavLink>
                );
                return (
                  <li key={item.to}>
                    {collapsed ? (
                      <Tooltip content={item.label} side="right">
                        {link}
                      </Tooltip>
                    ) : (
                      link
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
    </nav>
  );
}

export function Sidebar({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
  return (
    <aside
      className={cn(
        'sticky top-0 hidden h-dvh shrink-0 flex-col border-r border-border bg-surface transition-[width] duration-200 lg:flex',
        collapsed ? 'w-16' : 'w-60',
      )}
    >
      <div className={cn('flex h-14 items-center px-4', collapsed && 'justify-center px-0')}>
        <Logo collapsed={collapsed} />
      </div>
      <div
        className={cn('scrollbar-thin flex-1 overflow-y-auto py-3', collapsed ? 'px-2' : 'px-3')}
      >
        <SidebarNav collapsed={collapsed} />
      </div>
      <div className={cn('border-t border-border p-2', collapsed && 'flex justify-center')}>
        <Tooltip content={collapsed ? 'Expand sidebar' : null} side="right">
          <button
            type="button"
            onClick={onToggle}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-expanded={!collapsed}
            className={cn(
              'flex h-8 items-center gap-2.5 rounded-md px-3 text-[13px] text-muted transition-colors hover:bg-surface-hover hover:text-foreground',
              collapsed ? 'w-10 justify-center px-0' : 'w-full',
            )}
          >
            {collapsed ? (
              <PanelLeftOpen className="size-4" />
            ) : (
              <PanelLeftClose className="size-4" />
            )}
            {!collapsed && 'Collapse'}
          </button>
        </Tooltip>
      </div>
    </aside>
  );
}
