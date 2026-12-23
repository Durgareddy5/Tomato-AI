import { Users } from 'lucide-react';
import { Card } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/feedback';
import { TeamSwitcher } from '@/components/layout/team-switcher';

/** Prompts and evals belong to one team: with "All teams" chosen, ask for one. */
export function TeamRequired({ what }: { what: string }) {
  return (
    <Card>
      <EmptyState
        icon={<Users />}
        title="Choose a team"
        description={`${what} belong to a team. Pick one to see them.`}
        action={<TeamSwitcher />}
      />
    </Card>
  );
}
