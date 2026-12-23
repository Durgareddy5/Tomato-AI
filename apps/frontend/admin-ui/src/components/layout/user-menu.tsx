import { LogOut, Monitor, Moon, ShieldCheck, Sun } from 'lucide-react';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import { errorMessage } from '@/api/client';
import { type ThemeChoice, useTheme } from '@/app/theme';
import { Badge } from '@/components/ui/badge';
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from '@/components/ui/menu';
import { Tooltip } from '@/components/ui/tooltip';
import { ROLE_LABEL, useAccess, useLogout } from '@/modules/auth/useMe';
import { initials } from '@/utils/format';

export function ThemeToggle() {
  const { resolved, setChoice } = useTheme();
  const next = resolved === 'dark' ? 'light' : 'dark';
  return (
    <Tooltip content={`Switch to ${next} theme`}>
      <button
        type="button"
        onClick={() => setChoice(next)}
        aria-label={`Switch to ${next} theme`}
        className="inline-flex size-8 items-center justify-center rounded-md text-muted transition-colors hover:bg-surface-hover hover:text-foreground"
      >
        {resolved === 'dark' ? <Sun className="size-4" /> : <Moon className="size-4" />}
      </button>
    </Tooltip>
  );
}

export function UserMenu() {
  const access = useAccess();
  const logout = useLogout();
  const navigate = useNavigate();
  const theme = useTheme();
  const user = access.me.user;

  return (
    <Menu>
      <MenuTrigger
        className="inline-flex size-8 items-center justify-center rounded-full bg-primary-soft text-xs font-semibold text-primary-soft-foreground ring-offset-2 ring-offset-background transition-shadow hover:ring-2 hover:ring-border-strong"
        aria-label={`Account: ${access.displayName}`}
      >
        {initials(access.displayName)}
      </MenuTrigger>
      <MenuContent className="w-64">
        <div className="px-2 pt-1.5 pb-2">
          <p className="truncate text-[13px] font-medium">{access.displayName}</p>
          {user && <p className="truncate text-xs text-muted">{user.email}</p>}
          {access.isPlatformAdmin && (
            <Badge tone="primary" className="mt-2" icon={<ShieldCheck />}>
              Platform admin
            </Badge>
          )}
        </div>
        {access.me.teams.length > 0 && (
          <>
            <MenuSeparator />
            <MenuLabel>Your teams</MenuLabel>
            <div className="max-h-40 overflow-y-auto">
              {access.me.teams.map((t) => (
                <div
                  key={t.id}
                  className="flex items-center justify-between gap-2 px-2 py-1 text-[13px]"
                >
                  <span className="truncate">{t.name}</span>
                  <Badge>{ROLE_LABEL[t.role]}</Badge>
                </div>
              ))}
            </div>
          </>
        )}
        <MenuSeparator />
        <MenuLabel>Theme</MenuLabel>
        <MenuRadioGroup
          value={theme.choice}
          onValueChange={(v) => theme.setChoice(v as ThemeChoice)}
        >
          <MenuRadioItem value="light">
            <Sun className="size-4 text-muted" /> Light
          </MenuRadioItem>
          <MenuRadioItem value="dark">
            <Moon className="size-4 text-muted" /> Dark
          </MenuRadioItem>
          <MenuRadioItem value="system">
            <Monitor className="size-4 text-muted" /> System
          </MenuRadioItem>
        </MenuRadioGroup>
        {!access.me.admin_token && (
          <>
            <MenuSeparator />
            <MenuItem
              icon={<LogOut />}
              onSelect={() =>
                logout.mutate(undefined, {
                  onSuccess: () => navigate('/login', { replace: true }),
                  onError: (e) => toast.error(errorMessage(e)),
                })
              }
            >
              Sign out
            </MenuItem>
          </>
        )}
      </MenuContent>
    </Menu>
  );
}
