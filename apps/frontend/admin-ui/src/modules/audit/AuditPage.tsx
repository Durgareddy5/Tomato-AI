import { useSearchParams } from 'react-router';
import { useScope } from '@/app/scope';
import { PageHeader } from '@/components/layout/page-header';
import { Select } from '@/components/ui/select';
import { AuditList, describeAction, KNOWN_ACTIONS } from './AuditList';

/** Prefix filters (the API matches an action prefix ending in "."). */
const GROUPS = [
  { value: 'team.', label: 'Teams' },
  { value: 'api_key.', label: 'API keys' },
  { value: 'budget.', label: 'Budgets' },
  { value: 'routing.', label: 'Routing' },
  { value: 'guardrails.', label: 'Guardrails' },
  { value: 'cache.', label: 'Cache' },
  { value: 'prompt.', label: 'Prompts' },
  { value: 'dataset.', label: 'Datasets' },
  { value: 'eval.', label: 'Evaluations' },
];

export function AuditPage() {
  const scope = useScope();
  const [params, setParams] = useSearchParams();
  const action = params.get('action') ?? '';
  const valid =
    action === '' || KNOWN_ACTIONS.includes(action) || GROUPS.some((g) => g.value === action);

  return (
    <>
      <PageHeader
        title="Audit log"
        description={
          scope.teamId
            ? `Every change to ${scope.teamName ?? 'this team'}, newest first.`
            : 'Every change on the platform, newest first.'
        }
        actions={
          <Select
            aria-label="Filter by action"
            className="w-64"
            value={valid && action ? action : 'all'}
            onValueChange={(v) =>
              setParams(
                (prev) => {
                  const next = new URLSearchParams(prev);
                  if (v === 'all') next.delete('action');
                  else next.set('action', v);
                  return next;
                },
                { replace: true },
              )
            }
            options={[
              { value: 'all', label: 'All actions' },
              ...GROUPS.map((g) => ({
                value: g.value,
                label: `${g.label}: any change`,
                hint: g.value + '*',
              })),
              ...KNOWN_ACTIONS.map((a) => ({ value: a, label: describeAction(a), hint: a })),
            ]}
          />
        }
      />
      <AuditList
        key={`${scope.teamId}-${action}`}
        teamId={scope.teamId}
        action={valid ? action : undefined}
        showTeam={!scope.teamId}
      />
    </>
  );
}
