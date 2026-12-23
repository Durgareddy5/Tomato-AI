import { Plus, Search, Users } from 'lucide-react';
import { type FormEvent, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { ApiError, errorMessage } from '@/api/client';
import { useTeams } from '@/api/queries';
import type { Team } from '@/api/types';
import { scopeSearch, useScope } from '@/app/scope';
import { TeamStatusBadge } from '@/components/domain/status';
import { RelativeTime } from '@/components/domain/time';
import { PageHeader } from '@/components/layout/page-header';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { EmptyState, ErrorState, SkeletonRows } from '@/components/ui/feedback';
import { Field, Input } from '@/components/ui/input';
import { Segmented } from '@/components/ui/segmented';
import { Table, TD, TH, THead, TR } from '@/components/ui/table';
import { ROLE_LABEL, useAccess } from '@/modules/auth/useMe';
import { pluralize } from '@/utils/format';
import { useCreateTeam } from './api';
import { KeyRevealDialog } from './KeyRevealDialog';

const PAGE = 50;

export function TeamsPage() {
  const access = useAccess();
  const scope = useScope();
  const navigate = useNavigate();
  const teams = useTeams();
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<'all' | Team['status']>('all');
  const [shown, setShown] = useState(PAGE);
  const [creating, setCreating] = useState(false);
  const [revealed, setRevealed] = useState<{ key: string; teamId: string } | null>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (teams.data ?? [])
      .filter((t) => status === 'all' || t.status === status)
      .filter((t) => !q || t.name.toLowerCase().includes(q) || t.id.startsWith(q))
      .sort(
        (a, b) =>
          Number(access.roleOf(b.id) !== null) - Number(access.roleOf(a.id) !== null) ||
          a.name.localeCompare(b.name),
      );
  }, [teams.data, query, status, access]);

  const open = (t: Team) => navigate(`/teams/${t.id}${scopeSearch(t.id, scope.window)}`);

  return (
    <>
      <PageHeader
        title="Teams"
        description={
          access.isPlatformAdmin
            ? 'Every team on the platform: keys, budgets, routing and guardrails.'
            : 'The teams you belong to.'
        }
        actions={
          access.isPlatformAdmin && (
            <Button variant="primary" onClick={() => setCreating(true)}>
              <Plus /> New team
            </Button>
          )
        }
      />

      <Card className="overflow-hidden">
        <div className="flex flex-col gap-3 border-b border-border p-3 sm:flex-row sm:items-center sm:justify-between sm:p-4">
          <div className="relative sm:w-80">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-subtle" />
            <Input
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setShown(PAGE);
              }}
              placeholder="Find a team by name or id"
              aria-label="Find a team"
              className="pl-9"
            />
          </div>
          <Segmented
            aria-label="Status"
            value={status}
            onValueChange={(v) => {
              setStatus(v);
              setShown(PAGE);
            }}
            options={[
              { value: 'all', label: 'All' },
              { value: 'active', label: 'Active' },
              { value: 'suspended', label: 'Suspended' },
            ]}
          />
        </div>
        {teams.isPending ? (
          <SkeletonRows rows={8} />
        ) : teams.error ? (
          <ErrorState error={teams.error} onRetry={() => void teams.refetch()} />
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={<Users />}
            title={teams.data.length === 0 ? 'No teams yet' : 'No team matches'}
            description={
              teams.data.length === 0
                ? access.isPlatformAdmin
                  ? 'Create the first team to issue its API key.'
                  : 'Ask a platform admin to add you to a team.'
                : 'Try another name or status.'
            }
          />
        ) : (
          <>
            <Table>
              <THead>
                <tr>
                  <TH>Team</TH>
                  <TH>Status</TH>
                  <TH>Your role</TH>
                  <TH>Created</TH>
                </tr>
              </THead>
              <tbody>
                {filtered.slice(0, shown).map((t) => {
                  const role = access.roleOf(t.id);
                  return (
                    <TR key={t.id} interactive onClick={() => open(t)}>
                      <TD>
                        <Link
                          to={`/teams/${t.id}${scopeSearch(t.id, scope.window)}`}
                          onClick={(e) => e.stopPropagation()}
                          className="font-medium hover:underline"
                        >
                          {t.name}
                        </Link>
                        <span className="block font-mono text-[11px] text-subtle">{t.id}</span>
                      </TD>
                      <TD>
                        <TeamStatusBadge status={t.status} />
                      </TD>
                      <TD>
                        {role ? (
                          <Badge>{ROLE_LABEL[role]}</Badge>
                        ) : access.isPlatformAdmin ? (
                          <span className="text-xs text-muted">Platform admin</span>
                        ) : (
                          '—'
                        )}
                      </TD>
                      <TD className="text-muted">
                        <RelativeTime iso={t.created_at} />
                      </TD>
                    </TR>
                  );
                })}
              </tbody>
            </Table>
            <div className="flex items-center justify-between border-t border-border px-4 py-3 text-xs text-muted sm:px-5">
              <span>
                {Math.min(shown, filtered.length)} of {pluralize(filtered.length, 'team')}
              </span>
              {shown < filtered.length && (
                <Button size="sm" onClick={() => setShown((n) => n + PAGE)}>
                  Show more
                </Button>
              )}
            </div>
          </>
        )}
      </Card>

      <CreateTeamDialog
        open={creating}
        onOpenChange={setCreating}
        onCreated={(key, teamId) => {
          setCreating(false);
          setRevealed({ key, teamId });
        }}
      />
      <KeyRevealDialog
        apiKey={revealed?.key ?? null}
        title="Team created"
        onClose={() => {
          const id = revealed?.teamId;
          setRevealed(null);
          if (id) navigate(`/teams/${id}${scopeSearch(id, scope.window)}`);
        }}
      />
    </>
  );
}

function CreateTeamDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (apiKey: string, teamId: string) => void;
}) {
  const create = useCreateTeam();
  const [name, setName] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    create.mutate(
      { name: name.trim() },
      {
        onSuccess: (r) => {
          setName('');
          create.reset();
          onCreated(r.api_key, r.team.id);
        },
      },
    );
  };
  const error =
    create.error instanceof ApiError && create.error.code === 'team_exists'
      ? 'A team with this name already exists.'
      : create.error
        ? errorMessage(create.error)
        : null;
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o) create.reset();
        onOpenChange(o);
      }}
    >
      <DialogContent
        title="New team"
        description="Creates the team and its first API key (60 requests per minute). Budgets and routing can be set next."
        size="sm"
      >
        <form onSubmit={submit} className="flex flex-col gap-4">
          <Field label="Team name" error={error} hint="Shown in the console and the audit log.">
            {(p) => (
              <Input
                {...p}
                autoFocus
                maxLength={100}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. checkout"
              />
            )}
          </Field>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button
              type="submit"
              variant="primary"
              loading={create.isPending}
              disabled={!name.trim()}
            >
              Create team
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
