import { CircleCheck, CircleX, ShieldAlert } from 'lucide-react';
import { TOOL_LABEL } from '@/constants/statuses';
import { cn } from '@/utils/cn';

export interface StepView {
  key: string;
  name: string;
  ok: boolean | null;
  decision: string;
  detail?: string;
}

/**
 * What the agent did, step by step: every tool call and whether the
 * application allowed it. A refused call (bad token, not your order, a
 * rule) shows here, so the customer can see the rules held.
 */
export function StepList({ steps }: { steps: StepView[] }) {
  if (steps.length === 0) return null;
  return (
    <ol className="mt-2 space-y-1 border-l border-zinc-200 pl-3">
      {steps.map((s) => {
        const refused = s.decision !== 'executed' && s.decision !== 'duplicate';
        const Icon = refused ? ShieldAlert : s.ok === false ? CircleX : CircleCheck;
        return (
          <li key={s.key} className="flex items-center gap-2 text-xs text-zinc-600">
            <Icon
              className={cn(
                'h-3.5 w-3.5 shrink-0',
                refused ? 'text-amber-600' : s.ok === false ? 'text-red-500' : 'text-emerald-600',
              )}
            />
            <span className="font-medium text-zinc-700">{TOOL_LABEL[s.name] ?? s.name}</span>
            {s.detail && (
              <span className="truncate text-zinc-500">{s.detail.replaceAll('_', ' ')}</span>
            )}
            {refused && (
              <span className="text-amber-700">refused ({s.decision.replaceAll('_', ' ')})</span>
            )}
          </li>
        );
      })}
    </ol>
  );
}
