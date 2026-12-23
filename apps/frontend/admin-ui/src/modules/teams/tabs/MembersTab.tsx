import { Users } from 'lucide-react';
import { RelativeTime } from '@/components/domain/time';
import { Badge } from '@/components/ui/badge';
import { Card, CardHeader } from '@/components/ui/card';
import { EmptyState, ErrorState, SkeletonRows } from '@/components/ui/feedback';
import { Table, TD, TH, THead, TR } from '@/components/ui/table';
import { ROLE_LABEL } from '@/modules/auth/useMe';
import { initials } from '@/utils/format';
import { useMembers } from '../api';

const ROLE_TEXT = {
  owner: 'Changes keys, routing, guardrails, cache, prompts and evals',
  admin: 'Changes keys, routing, guardrails, cache, prompts and evals',
  viewer: 'Reads everything, changes nothing',
} as const;

export function MembersTab({ teamId }: { teamId: string }) {
  const members = useMembers(teamId);
  return (
    <Card className="overflow-hidden">
      <CardHeader
        title="Members"
        description="People who can open this team in the console. Budgets are set by platform admins."
      />
      {members.isPending ? (
        <SkeletonRows rows={3} />
      ) : members.error ? (
        <ErrorState error={members.error} onRetry={() => void members.refetch()} />
      ) : members.data.length === 0 ? (
        <EmptyState
          icon={<Users />}
          title="No members"
          description="Only platform admins can see this team."
        />
      ) : (
        <Table>
          <THead>
            <tr>
              <TH>Person</TH>
              <TH>Role</TH>
              <TH>Can</TH>
              <TH>Last sign-in</TH>
            </tr>
          </THead>
          <tbody>
            {members.data.map((m) => (
              <TR key={m.user_id}>
                <TD>
                  <span className="flex items-center gap-2.5">
                    <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-surface-2 text-[11px] font-semibold text-muted">
                      {initials(m.name)}
                    </span>
                    <span className="min-w-0">
                      <span className="block truncate font-medium">{m.name}</span>
                      <span className="block truncate text-xs text-muted">{m.email}</span>
                    </span>
                  </span>
                </TD>
                <TD>
                  <Badge tone={m.role === 'viewer' ? 'neutral' : 'primary'}>
                    {ROLE_LABEL[m.role]}
                  </Badge>
                </TD>
                <TD className="text-xs text-muted">{ROLE_TEXT[m.role]}</TD>
                <TD className="text-muted">
                  <RelativeTime iso={m.last_login_at} />
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}
