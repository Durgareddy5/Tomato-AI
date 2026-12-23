import { Pencil, Plus, Trash2, Wallet } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { toast } from 'sonner';
import { errorMessage } from '@/api/client';
import type { Budget } from '@/api/types';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { EmptyState, ErrorState, SkeletonRows } from '@/components/ui/feedback';
import { Field, Input } from '@/components/ui/input';
import { formatCount, formatInr } from '@/utils/format';
import { useBudgets, useDeleteBudget, usePutBudget } from '../api';
import { BudgetMeter } from '../BudgetMeter';

const PERIODS = [
  { value: 'daily', label: 'Daily', window: 'the current IST day' },
  { value: 'monthly', label: 'Monthly', window: 'the current IST month' },
] as const;
type Period = (typeof PERIODS)[number]['value'];

export function BudgetsTab({ teamId, canEdit }: { teamId: string; canEdit: boolean }) {
  const budgets = useBudgets(teamId);
  const remove = useDeleteBudget(teamId);
  const [editing, setEditing] = useState<Period | null>(null);
  const [removing, setRemoving] = useState<Period | null>(null);

  if (budgets.isPending) return <SkeletonRows rows={4} />;
  if (budgets.error) {
    return <ErrorState error={budgets.error} onRetry={() => void budgets.refetch()} />;
  }
  const byPeriod = new Map(budgets.data.data.map((b) => [b.period, b]));

  return (
    <div className="flex flex-col gap-4">
      <p className="text-[13px] text-muted">
        Before calling a provider, the gateway reserves each request’s worst-case cost; when no
        model’s reservation fits within a limit, it answers 429 budget_exceeded, so spend never
        passes the limit.
        {!canEdit && ' Only platform admins can change budgets.'}
      </p>
      <div className="grid gap-4 lg:grid-cols-2">
        {PERIODS.map((p) => {
          const b = byPeriod.get(p.value);
          const used = budgets.data.usage[p.value];
          return (
            <Card key={p.value}>
              <CardHeader
                title={`${p.label} budget`}
                description={`Resets with ${p.window}`}
                actions={
                  canEdit &&
                  (b ? (
                    <>
                      <Button size="xs" onClick={() => setEditing(p.value)}>
                        <Pencil /> Edit
                      </Button>
                      <Button
                        size="icon-sm"
                        variant="danger-ghost"
                        aria-label={`Remove the ${p.label.toLowerCase()} budget`}
                        onClick={() => setRemoving(p.value)}
                      >
                        <Trash2 />
                      </Button>
                    </>
                  ) : (
                    <Button size="xs" onClick={() => setEditing(p.value)}>
                      <Plus /> Set budget
                    </Button>
                  ))
                }
              />
              <CardBody>
                {!b ? (
                  <EmptyState
                    className="py-6"
                    icon={<Wallet />}
                    title="No limit"
                    description={`Spent ${formatInr(used.spent_inr)} and ${formatCount(used.spent_tokens)} tokens so far.`}
                  />
                ) : (
                  <div className="flex flex-col gap-4">
                    {b.limit_inr !== null && (
                      <BudgetMeter
                        kind="inr"
                        spent={used.spent_inr}
                        limit={b.limit_inr}
                        warnPct={b.warn_pct}
                      />
                    )}
                    {b.limit_tokens !== null && (
                      <BudgetMeter
                        kind="tokens"
                        spent={used.spent_tokens}
                        limit={b.limit_tokens}
                        warnPct={b.warn_pct}
                      />
                    )}
                    <p className="text-xs text-muted">Warning at {b.warn_pct}% of a limit.</p>
                  </div>
                )}
              </CardBody>
            </Card>
          );
        })}
      </div>

      {editing && (
        <BudgetForm
          teamId={teamId}
          period={editing}
          current={byPeriod.get(editing)}
          onClose={() => setEditing(null)}
        />
      )}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={`Remove the ${removing ?? ''} budget?`}
        description="The team can then spend without that limit. The change applies on every gateway at once."
        confirmLabel="Remove budget"
        onConfirm={() =>
          remove.mutateAsync(removing!).then(
            () => toast.success('Budget removed'),
            (e: unknown) => {
              toast.error(errorMessage(e));
              throw e;
            },
          )
        }
      />
    </div>
  );
}

const INR = /^\d{1,10}(\.\d{1,4})?$/;
const TOKENS = /^\d{1,15}$/;

function BudgetForm({
  teamId,
  period,
  current,
  onClose,
}: {
  teamId: string;
  period: Period;
  current: Budget | undefined;
  onClose: () => void;
}) {
  const put = usePutBudget(teamId);
  // Shown without trailing zeros: "100.0000" → "100".
  const [inr, setInr] = useState(current?.limit_inr ? String(Number(current.limit_inr)) : '');
  const [tokens, setTokens] = useState(current?.limit_tokens ?? '');
  const [warn, setWarn] = useState(String(current?.warn_pct ?? 80));

  const inrError =
    inr && !INR.test(inr) ? 'Rupees with at most 4 decimals, e.g. 250 or 99.5.' : null;
  const tokensError = tokens && !TOKENS.test(tokens) ? 'A whole number of tokens.' : null;
  const warnNumber = Number(warn);
  const warnError =
    !Number.isInteger(warnNumber) || warnNumber < 1 || warnNumber > 100 ? 'From 1 to 100.' : null;
  const noLimit = !inr && !tokens;
  const invalid = Boolean(inrError || tokensError || warnError || noLimit);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (invalid) return;
    put.mutate(
      { period, limit_inr: inr || null, limit_tokens: tokens || null, warn_pct: warnNumber },
      {
        onSuccess: () => {
          toast.success(`${period === 'daily' ? 'Daily' : 'Monthly'} budget saved`);
          onClose();
        },
      },
    );
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        size="sm"
        title={`${current ? 'Edit' : 'Set'} ${period} budget`}
        description="Give a rupee limit, a token limit, or both."
      >
        <form onSubmit={submit} className="flex flex-col gap-4">
          {put.error && (
            <p className="text-[13px] text-danger-foreground">{errorMessage(put.error)}</p>
          )}
          <Field label="Limit (₹)" optional error={inrError}>
            {(p) => (
              <Input
                {...p}
                inputMode="decimal"
                value={inr}
                onChange={(e) => setInr(e.target.value.trim())}
                placeholder="e.g. 500"
                autoFocus
              />
            )}
          </Field>
          <Field label="Limit (tokens)" optional error={tokensError}>
            {(p) => (
              <Input
                {...p}
                inputMode="numeric"
                value={tokens}
                onChange={(e) => setTokens(e.target.value.trim())}
                placeholder="e.g. 2000000"
              />
            )}
          </Field>
          <Field
            label="Warn at (%)"
            error={warnError}
            hint="Past this share of a limit, responses carry X-Tomato-Budget-Warning."
          >
            {(p) => (
              <Input
                {...p}
                inputMode="numeric"
                value={warn}
                onChange={(e) => setWarn(e.target.value.replace(/[^\d]/g, ''))}
              />
            )}
          </Field>
          {noLimit && (
            <p className="text-xs text-muted">
              Set at least one limit, or remove the budget instead.
            </p>
          )}
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button onClick={onClose}>Cancel</Button>
            <Button type="submit" variant="primary" loading={put.isPending} disabled={invalid}>
              Save budget
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
