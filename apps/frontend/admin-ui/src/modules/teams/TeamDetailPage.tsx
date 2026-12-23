import { Ban, CirclePlay } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { toast } from 'sonner';
import { ApiError, errorMessage } from '@/api/client';
import { scopeSearch, useScope } from '@/app/scope';
import { TeamStatusBadge } from '@/components/domain/status';
import { PageHeader } from '@/components/layout/page-header';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { EmptyState, ErrorState } from '@/components/ui/feedback';
import { PageSpinner } from '@/components/ui/spinner';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { AuditList } from '@/modules/audit/AuditList';
import { ROLE_LABEL, useAccess } from '@/modules/auth/useMe';
import { useSetTeamStatus, useTeam } from './api';
import { BudgetsTab } from './tabs/BudgetsTab';
import { CacheTab } from './tabs/CacheTab';
import { GuardrailsTab } from './tabs/GuardrailsTab';
import { KeysTab } from './tabs/KeysTab';
import { MembersTab } from './tabs/MembersTab';
import { OverviewTab } from './tabs/OverviewTab';
import { RoutingTab } from './tabs/RoutingTab';
import { ShadowTab } from './tabs/ShadowTab';

const TABS = [
  { value: 'overview', label: 'Overview' },
  { value: 'keys', label: 'API keys' },
  { value: 'budgets', label: 'Budgets' },
  { value: 'routing', label: 'Routing' },
  { value: 'shadow', label: 'Shadow' },
  { value: 'guardrails', label: 'Guardrails' },
  { value: 'cache', label: 'Cache' },
  { value: 'members', label: 'Members' },
  { value: 'activity', label: 'Activity' },
] as const;
type Tab = (typeof TABS)[number]['value'];

export function TeamDetailPage() {
  const { teamId = '', tab: rawTab } = useParams();
  const tab: Tab = TABS.some((t) => t.value === rawTab) ? (rawTab as Tab) : 'overview';
  const navigate = useNavigate();
  const scope = useScope();
  const access = useAccess();
  const team = useTeam(teamId);
  const setStatus = useSetTeamStatus(teamId);
  const [confirm, setConfirm] = useState(false);

  const search = scopeSearch(teamId, scope.window);
  const crumbs = [{ label: 'Teams', to: '/teams' }, { label: team.data?.team.name ?? 'Team' }];

  if (team.isPending) {
    return (
      <>
        <PageHeader title="Team" breadcrumbs={crumbs} />
        <PageSpinner />
      </>
    );
  }
  if (team.error) {
    const missing = team.error instanceof ApiError && team.error.status === 404;
    return (
      <>
        <PageHeader title="Team" breadcrumbs={crumbs} />
        <Card>
          {missing ? (
            <EmptyState
              title="Team not found"
              action={
                <Button size="sm" asChild>
                  <Link to="/teams">All teams</Link>
                </Button>
              }
            />
          ) : (
            <ErrorState error={team.error} onRetry={() => void team.refetch()} />
          )}
        </Card>
      </>
    );
  }

  const t = team.data.team;
  const role = access.roleOf(teamId);
  const canManage = access.can(teamId, 'manage');
  const suspended = t.status === 'suspended';

  return (
    <>
      <PageHeader
        documentTitle={t.name}
        breadcrumbs={crumbs}
        title={
          <span className="flex flex-wrap items-center gap-2.5">
            {t.name}
            <TeamStatusBadge status={t.status} />
            {role && <Badge>{ROLE_LABEL[role]}</Badge>}
          </span>
        }
        description={
          suspended
            ? 'Suspended: every key of this team is refused by the gateway until it is reactivated.'
            : canManage
              ? 'You can change this team’s settings.'
              : 'Read-only: your role can view this team but not change it.'
        }
        actions={
          access.isPlatformAdmin && (
            <Button
              variant={suspended ? 'primary' : 'danger-ghost'}
              onClick={() =>
                suspended
                  ? setStatus.mutate('active', {
                      onSuccess: () => toast.success(`${t.name} is active again`),
                      onError: (e) => toast.error(errorMessage(e)),
                    })
                  : setConfirm(true)
              }
              loading={setStatus.isPending}
            >
              {suspended ? <CirclePlay /> : <Ban />}
              {suspended ? 'Reactivate' : 'Suspend team'}
            </Button>
          )
        }
      />

      <Tabs
        value={tab}
        onValueChange={(v) => navigate(`/teams/${teamId}/${v}${search}`, { replace: true })}
      >
        <TabsList aria-label="Team sections" className="mb-5">
          {TABS.map((x) => (
            <TabsTrigger key={x.value} value={x.value}>
              {x.label}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="overview">
          <OverviewTab detail={team.data} />
        </TabsContent>
        <TabsContent value="keys">
          <KeysTab teamId={teamId} keys={team.data.keys} canManage={canManage} />
        </TabsContent>
        <TabsContent value="budgets">
          <BudgetsTab teamId={teamId} canEdit={access.isPlatformAdmin} />
        </TabsContent>
        <TabsContent value="routing">
          <RoutingTab teamId={teamId} canManage={canManage} />
        </TabsContent>
        <TabsContent value="shadow">
          <ShadowTab teamId={teamId} />
        </TabsContent>
        <TabsContent value="guardrails">
          <GuardrailsTab teamId={teamId} canManage={canManage} />
        </TabsContent>
        <TabsContent value="cache">
          <CacheTab teamId={teamId} canManage={canManage} />
        </TabsContent>
        <TabsContent value="members">
          <MembersTab teamId={teamId} />
        </TabsContent>
        <TabsContent value="activity">
          <AuditList teamId={teamId} />
        </TabsContent>
      </Tabs>

      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={`Suspend ${t.name}?`}
        description="Every API key of this team stops working at once, on every gateway. Keys, budgets and settings are kept; reactivating restores access."
        confirmLabel="Suspend team"
        confirmText={t.name}
        onConfirm={() =>
          setStatus.mutateAsync('suspended').then(
            () => toast.success(`${t.name} is suspended`),
            (e: unknown) => {
              toast.error(errorMessage(e));
              throw e;
            },
          )
        }
      />
    </>
  );
}
